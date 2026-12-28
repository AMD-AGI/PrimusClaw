// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `metadata.tools_allowlist` of an A2A message, driven through the real routes against a real Postgres, with NATS
 * and the history of a context replaced by this file's own exports (as in a2a-context-tasks.test.ts).
 *
 * Coverage:
 *   T1 the list of a message goes to Brain with its task, over SendMessage and SendStreamingMessage
 *   T2 it holds for the context: a later message that names none has it too, and one may only name fewer tools
 *   T3 a refused message starts nothing and leaves the context free
 *   T4 a value that is no list of tools is refused, an empty list among them
 *   T5 a message without the field is sent as it always was
 *   T6 the answer to a task that waits for input may not carry a list
 *   T7 a first list whose task was never delivered does not hold for the context; one whose delivery is unknown does
 *   T8 the row of a task holds the list the task runs with
 *   T10 a plugin whose hooks run shell commands is refused under a list without bash
 *   T9 a resent message is its task only if that task may use no tool outside the list the message carries
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { after, before, beforeEach, describe } from "node:test";

import Fastify, { type FastifyInstance } from "fastify";
import { ErrorCode, NatsError, StringCodec } from "nats";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const A2A_MODULE = new URL("../src/routes/a2a.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === A2A_MODULE && ["../infra/nats.js", "../sessions/context-builder.js"].includes(specifier)) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

export const sc = StringCodec();
const executes: Record<string, unknown>[] = [];
let onPublish: (() => Promise<void>) | null = null;
export const js = {
  async publish(subject: string, data: Uint8Array): Promise<void> {
    if (onPublish && subject === "tasks.execute") await onPublish();
    if (subject === "tasks.execute") executes.push(JSON.parse(sc.decode(data)));
  },
};
export const nc = {
  publish(): void { /* nothing here listens */ },
  subscribe() {
    return { unsubscribe(): void { /* ends at once */ }, async *[Symbol.asyncIterator]() { /* no events */ } };
  },
};

/** The history of a context, read before its task is sent. */
let historyFails = false;
let beforeHistory: (() => Promise<unknown>) | null = null;
export async function buildMessages(): Promise<unknown[]> {
  await beforeHistory?.();
  if (historyFails) throw new Error("history unavailable");
  return [];
}

const skip = postgresSkipReason();
const ALICE = { userId: "u-alice", userName: "alice", roles: ["default"], platformKey: "pk-a", virtualKey: "vk-a" };
const READS = ["mcp__safe__workload_get", "mcp__safe__workload_list", "mcp__docs__*"];

describe("metadata.tools_allowlist of an A2A message", { skip }, () => {
  let harness: AdmissionCluster;
  let app: FastifyInstance;
  let seq = 0;
  let pluginId: number | undefined;

  before(async () => {
    harness = await startAdmissionCluster({ ADMIT_HARD_RUNS: "50", CLAW_A2A_CONTEXT_TASKS: "1" });
    process.env.CLAW_A2A_CONTEXT_TASKS = "1";
    const a2a = await import("../src/routes/a2a.js");
    app = Fastify();
    app.addHook("onRequest", async (req) => {
      (req as unknown as { user: unknown }).user = ALICE;
      (req as unknown as { authMethod: unknown }).authMethod = "api_key";
    });
    await a2a.registerA2ARoutes(app);
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await harness?.stop();
  });
  beforeEach(() => { executes.length = 0; onPublish = null; historyFails = false; beforeHistory = null; pluginId = undefined; });

  const query = (sql: string, params: unknown[] = []) => harness.app.db.db.query(sql, params);

  /** Sends a message and answers what came back: the task it opened, or the error. */
  async function send(tools: unknown, contextId?: string, method = "SendMessage", taskId?: string, messageId = `m-${++seq}`) {
    const res = await app.inject({
      method: "POST", url: "/a2a", headers: { "a2a-version": "1.0" },
      payload: {
        jsonrpc: "2.0", id: ++seq, method,
        params: {
          message: { messageId, role: "ROLE_USER", parts: [{ text: "look" }], ...(contextId ? { contextId } : {}), ...(taskId ? { taskId } : {}) },
          configuration: { returnImmediately: true },
          metadata: { ...(tools === undefined ? {} : { tools_allowlist: tools }), ...(pluginId ? { plugin_id: pluginId } : {}) },
        },
      },
    });
    const json = res.body.startsWith("{") ? JSON.parse(res.body) : null;
    return { body: res.body, task: json?.result?.task as { id: string; contextId: string } | undefined, error: json?.error as { message: string } | undefined };
  }
  /** Resolves when a resend has read that the send it repeats is on its way; rejects after ten seconds. */
  function resendWaits(): Promise<void> {
    const { db } = harness.app.db;
    const real = db.query;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no resend waited")), 10_000);
      db.query = (async (sql: string, params?: unknown[]) => {
        const result = await real.call(db, sql, params);
        if (/^SELECT 1 FROM claw_tasks t WHERE t\.task_id/.test(sql) && result.rowCount) { clearTimeout(timer); resolve(); }
        return result;
      }) as typeof real;
    }).finally(() => { db.query = real; });
  }
  const finish = (taskId: string) =>
    query("UPDATE claw_tasks SET status = 'completed', completed_at = NOW() WHERE task_id = $1", [taskId]);
  const lastTools = () => executes.at(-1)?.tools_allowlist;

  test("T1 the list goes to Brain with the task", async () => {
    const r = await send(READS);
    assert.ok(r.task, r.body);
    assert.deepEqual(lastTools(), READS);
    await send(READS, undefined, "SendStreamingMessage");
    assert.equal(executes.length, 2);
    assert.deepEqual(lastTools(), READS);
  });

  test("T2 it holds for the context, and a message may only name fewer tools", async () => {
    const { task } = await send(READS);
    assert.ok(task);
    await finish(task.id);
    for (const [tools, want] of [
      [undefined, READS],
      [["mcp__safe__workload_get"], ["mcp__safe__workload_get"]],
      [["mcp__docs__search", "mcp__docs__read_*"], ["mcp__docs__search", "mcp__docs__read_*"]],
      [undefined, READS],
    ] as const) {
      const next = await send(tools, task.contextId);
      assert.ok(next.task, next.body);
      assert.deepEqual(lastTools(), want);
      await finish(next.task.id);
    }
  });

  test("T3 a message that names another tool is refused, starts nothing and leaves the context free", async () => {
    const { task } = await send(READS);
    assert.ok(task);
    await finish(task.id);
    const sent = executes.length;
    for (const tools of [["bash"], [...READS, "bash"], ["mcp__safe__*"], ["mcp__*"], ["*"], ["mcp__docs_"]]) {
      const r = await send(tools, task.contextId);
      assert.match(r.error?.message ?? r.body, /tools_allowlist/, JSON.stringify(tools));
    }
    assert.equal(executes.length, sent);
    const runs = (await query(
      "SELECT count(*)::int AS n FROM claw_tasks t JOIN claw_sessions s USING (session_id) WHERE s.context_id = $1", [task.contextId],
    )).rows[0] as { n: number };
    assert.equal(runs.n, 1);
    const next = await send(undefined, task.contextId);
    assert.ok(next.task, next.body);
    assert.deepEqual(lastTools(), READS);
  });

  test("T3 entries are compared as Brain reads them: trimmed, and only a final * is a wildcard", async () => {
    for (const [held, tools] of [
      [["bash *"], ["bash "]],
      [["mcp__docs__**"], ["mcp__docs__*"]],
      [["mcp__docs__**"], ["mcp__docs__search"]],
      [["read"], ["read*"]],
    ]) {
      const { task } = await send(held);
      assert.ok(task);
      await finish(task.id);
      const r = await send(tools, task.contextId);
      assert.match(r.error?.message ?? r.body, /tools_allowlist/, JSON.stringify([held, tools]));
    }
    const { task } = await send([" read ", "mcp__docs__* "]);
    assert.ok(task);
    assert.deepEqual(lastTools(), ["read", "mcp__docs__*"]);
    await finish(task.id);
    const next = await send(["read", " mcp__docs__read_*"], task.contextId);
    assert.ok(next.task, next.body);
    assert.deepEqual(lastTools(), ["read", "mcp__docs__read_*"]);
  });

  test("T6 an answer that carries a list is refused", async () => {
    const { task } = await send(undefined);
    assert.ok(task);
    for (const method of ["SendMessage", "SendStreamingMessage"]) {
      const r = await send(["read"], task.contextId, method, task.id);
      assert.match(r.error?.message ?? r.body, /tools_allowlist/, method);
    }
    assert.equal(executes.length, 1);
  });

  test("T7 a first list holds for the context only if its task may have been delivered", async () => {
    const noResponders = () => new NatsError("no responders", ErrorCode.NoResponders);
    const cancelled = () => query("UPDATE claw_tasks SET status = 'cancelling' WHERE status = 'preparing'");
    for (const [name, fail, holds, settles] of [
      ["nobody took it", async () => { throw noResponders(); }, false, false],
      ["failed before it was sent", "history", false, false],
      ["too large to send", async () => { throw new NatsError("too large", ErrorCode.MaxPayloadExceeded); }, false, false],
      ["refused by JetStream", async () => {
        throw Object.assign(new NatsError("maximum messages exceeded", "400"), { api_error: { code: 400, err_code: 10077, description: "" } });
      }, false, false],
      ["closed at its deadline before it was sent", "history-late", false, false],
      ["cancelled while it was sent, and nobody took it", async () => { await cancelled(); throw noResponders(); }, false, false],
      ["no answer in time", async () => { throw new NatsError("timeout", ErrorCode.Timeout); }, true, true],
    ] as const) {
      const { task } = await send(undefined);
      assert.ok(task);
      await finish(task.id);
      if (typeof fail === "string") historyFails = true;
      if (fail === "history-late") beforeHistory = () => query("UPDATE claw_tasks SET status = 'failed', completed_at = NOW() WHERE status = 'preparing'");
      else onPublish = fail;
      assert.ok((await send(["read"], task.contextId)).error, name);
      onPublish = null;
      historyFails = false;
      beforeHistory = null;
      // What was certainly not sent leaves the context free. A run that may have been ends by itself.
      if (settles) await query("UPDATE claw_tasks SET status = 'cancelled', completed_at = NOW() WHERE status = 'cancelling'");
      const next = await send(["bash"], task.contextId);
      if (holds) assert.match(next.error?.message ?? next.body, /tools_allowlist/, name);
      else assert.ok(next.task, `${name}: ${next.body}`);
      if (next.task) await finish(next.task.id);
    }
  });

  test("T7 a send that did not go out takes nothing from one that follows it", async () => {
    const reachable = async (taskId: string) => (await query(
      "SELECT 1 FROM claw_tasks t JOIN claw_sessions s USING (session_id) WHERE t.task_id = $1", [taskId],
    )).rowCount;
    // One that comes while the failed send is undone, and is told to wait until its context is free.
    let following: Promise<Awaited<ReturnType<typeof send>>> | undefined;
    onPublish = async () => {
      onPublish = null;
      following = (async () => {
        for (const deadline = Date.now() + 10_000; ;) {
          const r = await send(["grep"], "ctx-follows");
          if (!/busy/.test(r.error?.message ?? "") || Date.now() > deadline) return r;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      })();
      throw new NatsError("no responders", ErrorCode.NoResponders);
    };
    assert.ok((await send(["read"], "ctx-follows")).error);
    const next = await following!;
    assert.ok(next.task, next.body);
    assert.equal(await reachable(next.task.id), 1);

    // One that began when the first run was closed at its deadline, before the first send failed.
    let successor: Awaited<ReturnType<typeof send>> | undefined;
    beforeHistory = async () => {
      beforeHistory = null;
      await query("UPDATE claw_tasks SET status = 'failed', completed_at = NOW() WHERE status = 'preparing'");
      successor = await send(["read"], "ctx-successor");
      historyFails = true;
    };
    assert.ok((await send(["read"], "ctx-successor")).error);
    historyFails = false;
    assert.ok(successor?.task, successor?.body);
    assert.equal(await reachable(successor.task.id), 1);
    assert.match((await send(undefined, "ctx-successor")).error?.message ?? "", /busy/, "the successor still holds the context");
  });

  test("T7 a message that certainly did not go out may be sent again under its id, unless its task ended", async () => {
    for (const closed of [false, true]) {
      const { task } = await send(undefined);
      assert.ok(task);
      await finish(task.id);
      const messageId = `m-again-${++seq}`;
      const resend = () => send(undefined, task.contextId, "SendMessage", undefined, messageId);
      beforeHistory = async () => {
        if (closed) await query("UPDATE claw_tasks SET status = 'failed', completed_at = NOW() WHERE status = 'preparing'");
      };
      historyFails = true;
      assert.ok((await resend()).error);
      const events = async () => (await query("SELECT 1 FROM claw_session_events WHERE event_id = $1", [messageId])).rowCount;
      assert.equal(await events(), closed ? 1 : 0, "the event stays with its task");
      beforeHistory = null;
      historyFails = false;
      const sent = executes.length;
      const again = await resend();
      assert.ok(again.task, again.body);
      assert.equal(executes.length, closed ? sent : sent + 1);
      assert.equal((again.task as { status?: { state?: string } }).status?.state, closed ? "TASK_STATE_FAILED" : "TASK_STATE_SUBMITTED");
      assert.equal(await events(), 1);
      await finish(again.task.id);
    }
  });

  test("T7 a retry that comes while its message is still being sent waits for the outcome", async () => {
    for (const inContext of [true, false]) {
      for (const fails of [true, false]) {
        const messageId = `m-early-${++seq}`;
        const contextId = inContext ? `ctx-${messageId}` : undefined;
        const again = () => send(undefined, contextId, "SendMessage", undefined, messageId);
        const sent = executes.length;
        let early: ReturnType<typeof send> | undefined;
        beforeHistory = async () => {
          beforeHistory = null;
          const waits = resendWaits();
          early = again();
          await waits;
          historyFails = fails;
        };
        const first = again();
        const settled = await first;
        historyFails = false;
        const second = await early!;
        assert.equal(Boolean(settled.error), fails, settled.body);
        assert.ok(second.task, second.body);
        if (!fails) assert.equal(second.task.id, settled.task?.id);
        assert.equal(executes.length, sent + 1);
      }
    }
  });

  test("T7 a task that a retry was answered with stays as failed when its send fails", async () => {
    for (const meanwhile of [
      "UPDATE claw_tasks SET status = 'failed', completed_at = NOW() WHERE status = 'preparing'",
      "UPDATE claw_tasks SET run_time_epoch_at = run_time_epoch_at - INTERVAL '3 minutes' WHERE status = 'preparing'",
    ]) {
      const { task } = await send(undefined);
      assert.ok(task);
      await finish(task.id);
      const messageId = `m-answered-${++seq}`;
      const again = () => send(undefined, task.contextId, "SendMessage", undefined, messageId);
      let answered: Awaited<ReturnType<typeof send>> | undefined;
      beforeHistory = async () => {
        beforeHistory = null;
        await query(meanwhile);
        answered = await again();
        historyFails = true;
      };
      assert.ok((await again()).error);
      historyFails = false;
      assert.ok(answered?.task, answered?.body);
      const later = await again();
      assert.equal(later.task?.id, answered.task.id, later.body);
      assert.equal((later.task as { status?: { state?: string } }).status?.state, "TASK_STATE_FAILED", meanwhile);
      const next = await send(undefined, task.contextId);
      assert.ok(next.task, next.body);
      await finish(next.task.id);
    }
  });

  test("T7 a resend that waits reads the run, and is admitted once before and once after", async () => {
    const messageId = `m-wait-${++seq}`;
    const { pool } = harness.app.db.db;
    const connect = pool.connect;
    let admissions = 0;
    let early: ReturnType<typeof send> | undefined;
    // `pool.query` connects with a callback; only a transaction awaits its client.
    pool.connect = (async (callback?: unknown) => {
      if (callback) return (connect as (c: unknown) => unknown).call(pool, callback);
      const client = await connect.call(pool);
      const query_ = client.query;
      client.query = ((...args: unknown[]) => {
        if (JSON.stringify(args[1] ?? "").includes("a2a-message")) admissions += 1;
        return (query_ as (...a: unknown[]) => unknown).apply(client, args);
      }) as typeof client.query;
      const release = client.release;
      client.release = ((err?: Error) => { client.query = query_; client.release = release; release.call(client, err); }) as typeof client.release;
      return client;
    }) as typeof pool.connect;
    try {
      beforeHistory = async () => {
        beforeHistory = null;
        for (let read = 0; read < 3; read += 1) {
          const waits = resendWaits();
          early ??= send(undefined, undefined, "SendMessage", undefined, messageId);
          await waits;
        }
      };
      const first = await send(undefined, undefined, "SendMessage", undefined, messageId);
      assert.equal((await early!).task?.id, first.task?.id);
      assert.equal(admissions, 3, "one of the first send, two of the resend");
    } finally {
      pool.connect = connect;
    }
  });

  test("T7 a mark of a send that is long over does not keep a retry from its task", async () => {
    const messageId = `m-mark-${++seq}`;
    const { task } = await send(undefined, undefined, "SendMessage", undefined, messageId);
    assert.ok(task);
    await query("UPDATE claw_tasks SET metadata = metadata || '{\"a2a_sending\": true}' WHERE task_id = $1", [task.id]);
    const again = () => send(undefined, undefined, "SendMessage", undefined, messageId);
    assert.match((await again()).error?.message ?? "", /busy/);
    await query("UPDATE claw_tasks SET run_time_epoch_at = run_time_epoch_at - INTERVAL '3 minutes' WHERE task_id = $1", [task.id]);
    assert.equal((await again()).task?.id, task.id);
  });

  test("T7 a message whose task its caller cancelled stays cancelled when it is sent again", async () => {
    const { task } = await send(undefined);
    assert.ok(task);
    await finish(task.id);
    const messageId = `m-cancelled-${++seq}`;
    onPublish = async () => {
      await query("UPDATE claw_tasks SET status = 'cancelling' WHERE status = 'preparing'");
      throw new NatsError("no responders", ErrorCode.NoResponders);
    };
    assert.ok((await send(undefined, task.contextId, "SendMessage", undefined, messageId)).error);
    onPublish = null;
    const sent = executes.length;
    const again = await send(undefined, task.contextId, "SendMessage", undefined, messageId);
    assert.equal((again.task as { status?: { state?: string } } | undefined)?.status?.state, "TASK_STATE_CANCELED", again.body);
    assert.equal(executes.length, sent);
  });

  test("T7 a first message whose task its caller cancelled keeps its context, which is free for the next", async () => {
    const contextId = `ctx-first-${++seq}`;
    const messageId = `m-first-${++seq}`;
    onPublish = async () => {
      await query("UPDATE claw_tasks SET status = 'cancelling' WHERE status = 'preparing'");
      throw new NatsError("no responders", ErrorCode.NoResponders);
    };
    assert.ok((await send(undefined, contextId, "SendMessage", undefined, messageId)).error);
    onPublish = null;
    const sent = executes.length;
    const again = await send(undefined, contextId, "SendMessage", undefined, messageId);
    assert.equal((again.task as { status?: { state?: string } } | undefined)?.status?.state, "TASK_STATE_CANCELED", again.body);
    assert.equal(executes.length, sent);
    const gate = await query("SELECT agent_status, agent_gate_message_id FROM claw_sessions WHERE context_id = $1", [contextId]);
    assert.deepEqual(gate.rows, [{ agent_status: "idle", agent_gate_message_id: null }]);
    assert.ok((await send(undefined, contextId)).task);
  });

  test("T7 a failed send removes only an event that it wrote", async () => {
    for (const contexts of ["1", ""]) {
      const { task } = await send(undefined);
      assert.ok(task);
      await finish(task.id);
      const { session_id } = (await query("SELECT session_id FROM claw_sessions WHERE context_id = $1", [task.contextId])).rows[0] as { session_id: string };
      const messageId = `m-web-${++seq}`;
      await query(
        "INSERT INTO claw_session_events (event_id, session_id, event, data) VALUES ($1, $2, 'UserMessage', '{\"from\": \"web\"}')",
        [messageId, session_id],
      );
      process.env.CLAW_A2A_CONTEXT_TASKS = contexts;
      onPublish = async () => { throw new NatsError("no responders", ErrorCode.NoResponders); };
      try {
        const r = contexts ? await send(undefined, task.contextId, "SendMessage", undefined, messageId)
          : await send(undefined, undefined, "SendMessage", session_id, messageId);
        assert.ok(r.error, r.body);
      } finally {
        process.env.CLAW_A2A_CONTEXT_TASKS = "1";
        onPublish = null;
      }
      const kept = await query("SELECT data->>'from' AS source FROM claw_session_events WHERE event_id = $1", [messageId]);
      assert.deepEqual(kept.rows, [{ source: "web" }], `contexts: ${contexts || "off"}`);
    }
  });

  test("T7 what a run says after its send timed out is not the answer of the task before it", async () => {
    const { loadRun, loadRunEvents } = await import("../src/routes/a2a-store.js");
    const { task } = await send(undefined);
    assert.ok(task);
    await finish(task.id);
    onPublish = async () => { throw new NatsError("timeout", ErrorCode.Timeout); };
    assert.ok((await send(undefined, task.contextId)).error);
    onPublish = null;
    await query(
      `INSERT INTO claw_session_events (event_id, session_id, event, data)
       SELECT 'late', session_id, 'exec_complete', '{"type": "exec_complete", "final_text": "late"}'::jsonb
         FROM claw_sessions WHERE context_id = $1`,
      [task.contextId],
    );
    const before = await loadRun(task.id);
    assert.ok(before);
    assert.deepEqual((await loadRunEvents(before)).filter((event) => event.data.final_text === "late"), []);
  });

  test("T7 a list that failed to go out leaves the one the context has", async () => {
    const { task } = await send(READS);
    assert.ok(task);
    await finish(task.id);
    onPublish = async () => { throw new NatsError("no responders", ErrorCode.NoResponders); };
    assert.ok((await send(["mcp__docs__search"], task.contextId)).error);
    onPublish = null;
    const next = await send(undefined, task.contextId);
    assert.ok(next.task, next.body);
    assert.deepEqual(lastTools(), READS);
  });

  test("T8 the row of a task holds the list the task runs with", async () => {
    const stored = async (taskId: string) =>
      ((await query("SELECT tools_allowlist FROM claw_tasks WHERE task_id = $1", [taskId])).rows[0] as { tools_allowlist: unknown }).tools_allowlist;
    const { task } = await send(READS);
    assert.ok(task);
    assert.deepEqual(await stored(task.id), READS);
    await finish(task.id);
    for (const [tools, want] of [[["mcp__docs__search"], ["mcp__docs__search"]], [undefined, READS]] as const) {
      const next = await send(tools, task.contextId);
      assert.ok(next.task, next.body);
      assert.deepEqual(await stored(next.task.id), want);
      await finish(next.task.id);
    }
    const free = await send(undefined);
    assert.ok(free.task, free.body);
    assert.deepEqual(await stored(free.task.id), []);
  });

  test("T9 a resend with a list is answered with its task only if that task is held to the list", async () => {
    for (const inContext of [true, false]) {
      const resend = async (first: unknown, again: unknown) => {
        const messageId = `m-again-${++seq}`;
        const contextId = inContext ? `ctx-${messageId}` : undefined;
        const { task } = await send(first, contextId, "SendMessage", undefined, messageId);
        assert.ok(task);
        return { task, again: await send(again, contextId, "SendMessage", undefined, messageId) };
      };
      for (const [first, again] of [[undefined, ["read"]], [READS, ["mcp__docs__*"]]]) {
        const r = await resend(first, again);
        assert.match(r.again.error?.message ?? r.again.body, /tools_allowlist/, JSON.stringify([first, again]));
      }
      for (const [first, again] of [[READS, READS], [READS, undefined], [["read"], ["read", "grep"]], [undefined, undefined], [undefined, ["*"]]]) {
        const r = await resend(first, again);
        assert.equal(r.again.task?.id, r.task.id, r.again.body);
      }
    }
  });

  test("T9 so is a resend with the context model off", async () => {
    process.env.CLAW_A2A_CONTEXT_TASKS = "";
    try {
      for (const method of ["SendMessage", "SendStreamingMessage"]) {
        const { task } = await send(undefined);
        assert.ok(task);
        const messageId = `m-again-${++seq}`;
        assert.ok((await send(undefined, undefined, "SendMessage", task.id, messageId)).task);
        const r = await send(["read"], undefined, method, task.id, messageId);
        assert.match(r.error?.message ?? r.body, /tools_allowlist/, method);
        assert.equal((await send(undefined, undefined, "SendMessage", task.id, messageId)).task?.id, task.id);
      }
    } finally {
      process.env.CLAW_A2A_CONTEXT_TASKS = "1";
    }
  });

  test("T2 a context that began without a list is held to the first one it is given", async () => {
    const { task } = await send(undefined);
    assert.ok(task);
    assert.equal(lastTools(), undefined);
    await finish(task.id);
    const second = await send(READS, task.contextId);
    assert.ok(second.task, second.body);
    await finish(second.task.id);
    const third = await send(undefined, task.contextId);
    assert.ok(third.task, third.body);
    assert.deepEqual(lastTools(), READS);
  });

  test("T2 the first list is that of the first task to take the context, not of the first transaction to begin", async () => {
    const { task } = await send(READS);
    assert.ok(task);
    await finish(task.id);
    const narrower = await send(["mcp__docs__search"], task.contextId);
    assert.ok(narrower.task, narrower.body);
    await finish(narrower.task.id);
    await query("UPDATE claw_tasks SET created_at = created_at - INTERVAL '1 minute' WHERE task_id = $1", [narrower.task.id]);
    const next = await send(undefined, task.contextId);
    assert.ok(next.task, next.body);
    assert.deepEqual(lastTools(), READS);
  });

  test("T10 a plugin with hooks runs only under a list that has bash", async () => {
    const { MarketplaceDb } = harness.app.db;
    let type = "hooks";
    MarketplaceDb.pluginGetById = (async (id: number) => ({
      id, name: "plugin", version: "1", images: [], resource: {}, tools: [{ id: 11 }], owner_user_id: ALICE.userId, is_public: false,
    })) as typeof MarketplaceDb.pluginGetById;
    MarketplaceDb.toolsGetByIds = (async () => [
      { id: 11, type, name: "tool", description: "", config: {} },
    ]) as typeof MarketplaceDb.toolsGetByIds;

    const { task } = await send(READS);
    assert.ok(task);
    await finish(task.id);
    const sent = executes.length;
    pluginId = 7;
    for (const [tools, contextId] of [[READS, undefined], [undefined, task.contextId], [READS, task.contextId]] as const) {
      const r = await send(tools, contextId);
      assert.match(r.error?.message ?? r.body, /hooks/, JSON.stringify([tools, contextId]));
    }
    assert.equal(executes.length, sent);
    for (const tools of [undefined, ["bash", "read"], ["*"]]) {
      const r = await send(tools);
      assert.ok(r.task, r.body);
    }
    // Brain compares the lower-cased type, which turns a Kelvin sign into a k.
    for (type of ["Hook", "HOOKS", "hoo\u212As"]) {
      const r = await send(READS);
      assert.match(r.error?.message ?? r.body, /hooks/, type);
    }
    type = "mcp";
    const r = await send(undefined, task.contextId);
    assert.ok(r.task, r.body);
    assert.deepEqual(lastTools(), READS);
  });

  test("T4 a value that is no list of tools is refused", async () => {
    const many = Array.from({ length: 501 }, (_, i) => `tool_${i}`);
    for (const tools of ["bash", { bash: true }, [1], [""], ["bash", " "], [], many, ["x".repeat(257)]]) {
      const r = await send(tools);
      assert.match(r.error?.message ?? r.body, /tools_allowlist/, JSON.stringify(tools).slice(0, 80));
    }
    assert.equal(executes.length, 0);
    assert.ok((await send(many.slice(0, 500))).task);
  });

  test("T5 a message without the field carries none", async () => {
    const r = await send(undefined);
    assert.ok(r.task, r.body);
    assert.equal("tools_allowlist" in executes[0]!, false);
  });
});
