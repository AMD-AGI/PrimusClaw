// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A message that the running turn reads (sessions/steer.ts), and a message of a read-only service that waits in the queue, against
 * Postgres and through the consumer that ends a turn.
 *
 *   S1 the running turn is given what waits for it, in order, and the same again until it ends
 *   S2 a completion takes what its turn has read off the queue and into the conversation, and sends the next message on
 *   S3 what the turn has not named becomes the next turn, which reads steer messages itself
 *   S4 only the messages of the same user and the same kind of credential reach a turn, and only a turn that a steer message started
 *   S5 a message on a read-only token waits, and its turn has its own token and servers and the limits of a read-only turn
 *   S6 one whose token is over is not started: its turn fails with the reason, and the next message is sent on
 *   S7 messages are read in their order: one with files waits for a turn of its own, and so do those after it
 *   S8 a stop that drops what waits drops the steer messages of its sender, also one that a drain is about to start
 *   S9 a completion that comes after the sweeper's has what its turn read in the user's side of the conversation
 */
import test, { after, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const SESSION = "s-steer";
const USER = "u-steer";
const TURN = "m-running";
const SERVERS = { safe: { type: "http", url: "https://safe.example/mcp", token: "<SAFE_API_KEY>" } };

/** A token of the shape that a read-only service's turn runs on. */
function readOnlyToken(secondsLeft: number): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "ES256" })}.${part({ sub: USER, exp: Math.floor(Date.now() / 1000) + secondsLeft })}.c2ln`;
}

describe("messages to a running session", { skip: postgresSkipReason() }, () => {
  let h: AdmissionCluster;
  let consumer: typeof import("../src/events/consumer.js");
  let dispatch: typeof import("../src/tasks/pending-dispatch.js");
  let submit: typeof import("../src/sessions/submit-message.js");
  let steer: typeof import("../src/sessions/steer.js");
  let nats: typeof import("../src/infra/nats.js");
  let published: Array<Record<string, any>>;
  let events: Array<Record<string, any>>;
  let seq = 5_000;

  const rows = async (text: string, params: unknown[] = []) => (await h.app.db.db.query(text, params)).rows as Array<Record<string, any>>;
  const queued = async () => (await rows("SELECT content FROM claw_pending_messages ORDER BY id")).map((r) => r.content as string);
  const waiting = async (run = "run-1") => (await steer.steerMessagesFor(run)).map((m) => m.content);

  before(async () => {
    h = await startAdmissionCluster({ RUN_DOORBELL_DISPATCH: "false" });
    consumer = await import("../src/events/consumer.js");
    dispatch = await import("../src/tasks/pending-dispatch.js");
    submit = await import("../src/sessions/submit-message.js");
    steer = await import("../src/sessions/steer.js");
    nats = await import("../src/infra/nats.js");
    consumer.tombstoneReader.has = async () => false;
    consumer.completionPorts.maybeSummarize = async () => {};
    await rows(`INSERT INTO resources (name, type, image, resource) VALUES ('default', 'default', 'img:1', '{"cpu":"1"}'::jsonb)`);
    Object.assign(dispatch.pendingDispatchPorts, {
      doorbellDispatch: () => null,
      publish: async (_subject: string, payload: string) => published.push(JSON.parse(payload)),
      publishSessionEvent: async (_session: string, event: Record<string, unknown>) => { events.push(event); },
    });
  });

  beforeEach(() => running("person"));
  after(async () => { await h?.stop(); });

  /** A session whose turn runs, started by a steer message on this kind of credential, or by another message. */
  async function running(steerable: "person" | "read_only" | null): Promise<void> {
    [published, events] = [[], []];
    for (const table of ["claw_pending_messages", "claw_tasks", "claw_session_events", "claw_conversation_turns", "claw_sessions"]) await rows(`DELETE FROM ${table}`);
    await rows("INSERT INTO claw_sessions (session_id, user_id, agent_status, agent_gate_message_id) VALUES ($1, $2, 'running', $3)", [SESSION, USER, TURN]);
    await rows(
      `INSERT INTO claw_tasks (task_id, session_id, name, status, origin, executor, metadata, input, prompt, queued_at, started_at)
       VALUES ('run-1', $1, 'chat', 'running', 'chat', 'brain', $2::jsonb, $3::jsonb, 'first', NOW(), NOW())`,
      [SESSION, JSON.stringify({ message_id: TURN, user_id: USER, dispatch: "fat" }), JSON.stringify(steerable ? { steerable } : {})],
    );
  }

  async function send(content: string, over: Record<string, unknown> = {}): Promise<number> {
    const { platformKey = "ak-person", expiresAt, ...rest } = over;
    const sent = await submit.submitSessionMessage({
      sessionId: SESSION, userId: USER, user: { userId: USER, platformKey, virtualKey: "vk", platformKeyExpiresAt: expiresAt } as any, content, messageType: "steer",
      toolIds: [], sessionEnv: {}, steer: true, ...rest,
    } as any);
    assert.equal(sent.kind, "queued", JSON.stringify(sent));
    return (sent as { pendingId: number }).pendingId;
  }

  /** The completion of the running turn, through the consumer. */
  async function complete(over: Record<string, unknown> = {}): Promise<void> {
    await deliver({
      type: "exec_complete", session_id: SESSION, task_id: "run-1", user_id: USER, message_id: TURN, prompt: "first", final_text: "done",
      failed: false, error_count: 0, skills_used: {}, ...over,
    });
  }

  async function deliver(event: Record<string, unknown>): Promise<void> {
    let acked = false;
    seq += 1;
    await consumer.consumeEventDelivery({
      subject: `events.${SESSION}`, data: nats.sc.encode(JSON.stringify(event)), seq, ack: () => { acked = true; }, nak: () => {},
    });
    assert.ok(acked, "the event was handled");
  }

  test("S1 the running turn is given what waits, in order, until it ends", async () => {
    await send("and train-b?");
    await send("it needs 8 GPUs");
    for (let i = 0; i < 2; i++) assert.deepEqual(await waiting(), ["and train-b?", "it needs 8 GPUs"]);
    await complete();
    assert.deepEqual(await waiting(), []);
  });

  test("S2 what the turn has read leaves the queue and is part of the conversation", async () => {
    const id = await send("and train-b?");
    await send("later", { steer: false });
    assert.deepEqual(await waiting(), ["and train-b?"]);
    await complete({ steered: [{ id, content: "and train-b?" }] });
    assert.deepEqual([await queued(), published.map((t) => t.prompt)], [[], ["later"]]);
    const turns = await rows("SELECT role, content FROM claw_conversation_turns ORDER BY turn_index");
    assert.deepEqual(turns.map((t) => [t.role, t.content]), [["user", "first\n\nand train-b?"], ["assistant", "done"]]);
    assert.equal(published[0]!.steerable, undefined);
  });

  test("S2 a completion cannot take a message off the queue that is not a steer message of its session", async () => {
    const id = await send("later", { steer: false });
    await complete({ steered: [{ id, content: "later" }, { id: "1 OR TRUE", content: "x" }, null] });
    assert.deepEqual(published.map((t) => t.prompt), ["later"]);
  });

  test("S3 what the turn has not read becomes the next turn, however the turn ends", async () => {
    for (const end of [{}, { failed: true, failure_reason: "worker_lost" }, { interrupted: true }]) {
      await running("person");
      await send("and train-b?");
      await complete(end);
      assert.deepEqual([await queued(), published.map((t) => [t.prompt, t.steerable])], [[], [["and train-b?", "person"]]], JSON.stringify(end));
    }
  });

  test("S4 a turn reads only the messages of its own user and kind of credential", async () => {
    await send("of the person");
    await send("of the service", { platformKey: readOnlyToken(900), mcpServers: SERVERS });
    assert.deepEqual(await waiting(), ["of the person"]);
    await rows("UPDATE claw_tasks SET input = '{\"steerable\": \"read_only\"}'::jsonb");
    assert.deepEqual(await waiting(), ["of the service"]);
    await rows("UPDATE claw_tasks SET metadata = metadata || '{\"user_id\": \"u-other\"}'::jsonb");
    assert.deepEqual(await waiting(), []);
  });

  test("S4 the turn that a queued message started is found by the row that the dispatch wrote", async () => {
    await send("and train-b?");
    await complete();
    const [turn] = published;
    await send("and train-c?");
    assert.deepEqual(await waiting(turn!.task_id), ["and train-c?"]);
  });

  test("S4 a turn that no steer message started reads none", async () => {
    await running(null);
    await send("and train-b?");
    assert.deepEqual(await waiting(), []);
  });

  test("S5 a message on a read-only token waits, and its turn has the limits of a read-only turn", async () => {
    const token = readOnlyToken(900);
    await send("and train-b?", { platformKey: token, mcpServers: SERVERS, toolsAllowlist: ["mcp__safe__*"] });
    await complete();
    const [turn] = published;
    assert.deepEqual([turn!.platform_key, turn!.mcp_servers, turn!.tools_allowlist], [token, SERVERS, ["mcp__safe__*"]]);
    assert.deepEqual([turn!.sandbox_spec, turn!.skip_platform_defaults, turn!.decision_wait_ms, turn!.steerable], ["none", true, 0, "read_only"]);
    for (const field of ["sandbox_image", "resources", "user_env"]) assert.equal(turn![field], undefined, field);
  });

  test("S5 the servers of another message are not stored, since they may carry a credential", async () => {
    await send("and train-b?", { mcpServers: { own: { type: "http", url: "https://own.example/mcp", token: "secret" } } });
    assert.equal((await rows("SELECT mcp_servers FROM claw_pending_messages"))[0]!.mcp_servers, null);
  });

  test("S4 a turn does not read the message that started it", async () => {
    const own = await send("why is train-a pending?");
    await rows("UPDATE claw_pending_messages SET dispatch_task_id = 'run-1' WHERE id = $1", [own]);
    await send("and train-b?");
    assert.deepEqual(await waiting(), ["and train-b?"]);
  });

  test("S7 a message with files waits, and so do those after it, whatever its type", async () => {
    const files = [{ name: "a.png", path: "uploads/a.png", type: "image/png", size: 10 }];
    for (const [over, kind] of [[{ files }, "steer"], [{ files, steer: false }, "text"], [{ files: [{ ...files[0], name: "a.log", path: "uploads/a.log", type: "text/plain" }] }, "a log"]] as const) {
      await running("person");
      await send("before");
      await send("with a file", over);
      await send("after");
      assert.deepEqual(await waiting(), ["before"], kind);
    }
  });

  test("S8 a stop drops the steer messages of its sender, and nothing the server has queued", async () => {
    await send("and train-b?");
    await send("later", { steer: false });
    await steer.dropQueued(SESSION, "u-other");
    assert.deepEqual(await queued(), ["and train-b?", "later"]);
    await steer.dropQueued(SESSION, USER);
    assert.deepEqual(await queued(), ["later"]);
  });

  test("S8 a message that is dropped while a drain prepares it starts no run", async () => {
    await send("and train-b?");
    const { db } = h.app.db;
    const query = db.query;
    db.query = (async (text: string, params?: unknown[]) => {
      const result = await query.call(db, text, params);
      // The drain has the message and its run id from here on, and has opened no run.
      if (text.includes("SET dispatch_task_id = COALESCE")) await query.call(db, "DELETE FROM claw_pending_messages WHERE steer");
      return result;
    }) as typeof query;
    try { await complete({ interrupted: true }); } finally { db.query = query; }
    assert.deepEqual([published, (await rows("SELECT count(*)::int AS n FROM claw_tasks"))[0]!.n], [[], 1]);
  });

  test("S9 a completion after the sweeper's repairs the user's side of the turn", async () => {
    const id = await send("and train-b?");
    await rows("UPDATE claw_pending_messages SET created_at = NOW() + INTERVAL '1 hour'");
    await complete({ failed: true, failure_reason: "worker_lost", final_text: "", completion_source: "sweeper" });
    await complete({ steered: [{ id, content: "and train-b?" }] });
    const turns = await rows("SELECT role, content FROM claw_conversation_turns WHERE message_id = $1 ORDER BY turn_index", [TURN]);
    assert.deepEqual(turns.map((t) => [t.role, t.content]), [["user", "first\n\nand train-b?"], ["assistant", "done"]]);
  });

  test("S9 a completion after the sweeper's takes what its turn read off the queue as well", async () => {
    await send("later", { steer: false });
    const id = await send("and train-b?");
    await complete({ failed: true, failure_reason: "worker_lost", final_text: "", completion_source: "sweeper" });
    assert.deepEqual([published.map((t) => t.prompt), await queued()], [["later"], ["and train-b?"]]);
    await complete({ steered: [{ id, content: "and train-b?" }] });
    assert.deepEqual([published.length, await queued()], [1, []]);
  });

  test("S5 a read-only turn that would wait for a free slot fails, when the queue sends it on without a doorbell", async () => {
    const { pendingDispatchPorts: ports } = dispatch;
    const admit = ports.admit;
    ports.admit = (async (ask: { cannotWait?: boolean }) => ask.cannotWait ? { kind: "reject", reason: "runs_soft_limit" } : { kind: "queue", position: 1 }) as unknown as typeof admit;
    try {
      await send("and train-b?", { platformKey: readOnlyToken(900), mcpServers: SERVERS });
      await complete();
    } finally { ports.admit = admit; }
    assert.deepEqual([published, events.find((e) => e.type === "exec_complete")?.failure_reason], [[], "runs_soft_limit"]);
  });

  test("S6 the recorded end of a token counts when the token does not say it", async () => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const silent = `${part({ alg: "ES256" })}.${part({ sub: USER })}.c2ln`;
    await send("too late", { platformKey: silent, mcpServers: SERVERS, expiresAt: Date.now() + 30_000 });
    await complete();
    assert.deepEqual([published, events.find((e) => e.type === "exec_complete")?.failure_reason], [[], "read_only_credential_expired"]);
  });

  test("S6 a message whose token is over is not started, and the next one is sent on", async () => {
    await send("too late", { platformKey: readOnlyToken(30), mcpServers: SERVERS });
    await send("in time", { platformKey: readOnlyToken(900), mcpServers: SERVERS });
    await complete();
    assert.deepEqual([published, await queued()], [[], ["in time"]]);
    const end = events.find((e) => e.type === "exec_complete")!;
    assert.deepEqual([end.failed, end.failure_reason, end.prompt], [true, "read_only_credential_expired", "too late"]);
    await deliver(end);
    assert.deepEqual([published.map((t) => t.prompt), await queued()], [["in time"], []]);
  });
});
