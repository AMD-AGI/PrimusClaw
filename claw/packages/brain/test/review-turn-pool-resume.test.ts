// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A requested review's turn pool survives retries and SIGTERM hand-offs (issue #286 gap 2).
 *
 * Each execution used to construct a fresh `TurnPool` from the full `max_turns`: a retryable error
 * NAKed without `exec_complete`, and a SIGTERM hand-off did not persist the pool's used turns, so a
 * 2-turn review interrupted by a fault could run 3+ model turns.
 *
 * Driven through the real `AgentEngine`, `agentLoop`, and `runHandleTask` against an in-memory KV
 * bucket and scripted local HTTP LLM server.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { JsMsg, KV } from "nats";
import type { ExecuteRequest, ExecuteResult } from "@claw/protocol";
import { startWorld, fakeHands, baseRequest, type Turn } from "./support/platform-defaults-world.js";
import { uniqueSession } from "./support/plugin-world.js";

const world = await startWorld();
const { AgentEngine } = await import("../src/agent/engine.js");
const {
  bindTaskRunnerDeps,
  runHandleTask,
} = await import("../src/tasks/runner.js");
const { SIGTERM_ABORT_REASON, activeAbort } = await import("../src/tasks/abort-registry.js");
import type { TaskRunnerSideEffects } from "../src/tasks/runner.js";
import type { CheckpointState, Engine, ExecuteExtras } from "../src/agent/index.js";
import type { NatsEmitter } from "../src/events/emitter.js";

test.after(() => world.close());

function fakeMsg(deliveryCount = 1) {
  const verdicts: string[] = [];
  const msg = {
    info: { deliveryCount },
    ack() { verdicts.push("ack"); },
    nak(ms?: number) { verdicts.push(`nak:${ms ?? "none"}`); },
    working() {},
    term() { verdicts.push("term"); },
  };
  return { msg: msg as unknown as JsMsg, verdicts };
}

function memoryKv() {
  const store = new Map<string, Uint8Array>();
  const enc = new TextEncoder();
  const kv = {
    async get(key: string) {
      const value = store.get(key);
      return value ? { key, value, revision: 1 } : null;
    },
    async put(key: string, value: Uint8Array | string) {
      store.set(key, typeof value === "string" ? enc.encode(value) : value);
      return 1;
    },
    async update(key: string, value: Uint8Array | string) {
      store.set(key, typeof value === "string" ? enc.encode(value) : value);
      return 1;
    },
    async delete(key: string) { store.delete(key); },
  };
  return { kv: kv as unknown as KV, store };
}

function runnerSideEffects(): TaskRunnerSideEffects {
  return {
    ensureHands: (async () => ({
      handsUrl: "http://hands.test",
      created: false,
      token: "t",
      identity: { provider: "e2b", workloadId: "wl-1", platformKey: "pk" },
    })) as never,
    destroyHands: (async () => {}) as never,
    reapPendingHands: (async () => {}) as never,
    probeSandboxContainer: (async () => "dead") as never,
    unregisterSandbox: (() => {}) as never,
    markHandsIdle: (async () => ({ outcome: "parked" })) as never,
    markRetryPending: (async () => {}) as never,
    syncWorkspaceToS3: (async () => ({ uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true })) as never,
    syncWorkspaceFromS3: (async () => {}) as never,
    archiveRunToS3: (async () => {}) as never,
    copyS3Prefix: (async () => ({ copied: 0 })) as never,
    syncWorkspace: (async () => ({ ok: true })) as never,
    restoreWorkspace: (async () => ({ ok: true })) as never,
    postAgentDone: (async () => {}) as never,
    runScript: (async () => ({
      finalText: "done",
      tokenUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0 },
      turns: 0,
      pendingSkills: [],
      skillsUsed: {},
      errorCount: 0,
      toolStats: { total_calls: 0, error_calls: 0, by_tool: {} },
      elapsedMs: 1,
    })) as never,
    refreshTaskLock: (async () => {}) as never,
    releaseTaskLock: (async () => {}) as never,
    flushTranscript: (async () => {}) as never,
    makeHandsClient: (() => ({
      ...fakeHands(),
      endpoint: () => ({ url: "http://hands.test", token: "t" }),
      close: async () => {},
    })) as never,
  };
}

test("engine seeds a requested review's turn pool from a resumed checkpoint (no extra turns beyond max_turns)", async () => {
  const checkpoints: CheckpointState[] = [];
  const sid = uniqueSession();
  const req = baseRequest({ session_id: sid, sandbox_profile: "review", max_turns: 2 });

  // Attempt 1: runs turn 0 (bash), writes a boundary checkpoint, then aborts before turn 1.
  const abort1 = new AbortController();
  world.script([
    { tool: "bash", input: { command: "echo 1" } },
    { text: "should not run on attempt 1" },
  ]);
  world.llmBodies.length = 0;
  await new AgentEngine().execute(
    req,
    (async () => {}) as never,
    abort1.signal,
    null as never,
    {
      attachHands: async () => fakeHands() as never,
      onCheckpoint: async (state: CheckpointState) => {
        checkpoints.push(state);
        abort1.abort(new Error("simulated pause after turn 0"));
      },
    } as never,
  );
  assert.equal(world.llmBodies.length, 1, "attempt 1 made 1 model call");
  assert.equal(checkpoints.length, 1, "attempt 1 wrote 1 checkpoint");
  assert.equal(checkpoints[0].turn_pool_used, 1, "checkpoint persists pool turns used");

  // Attempt 2: resumes from Attempt 1's checkpoint with the SAME 2-turn request.
  // Script tries to take 3 more turns; the pool must allow only 1 more turn (2 total).
  world.script([
    { tool: "bash", input: { command: "echo 2" } },
    { tool: "bash", input: { command: "echo 3" } },
    { text: "final" },
  ]);
  world.llmBodies.length = 0;
  const out = await new AgentEngine().execute(
    req,
    (async () => {}) as never,
    undefined,
    null as never,
    {
      attachHands: async () => fakeHands() as never,
      resumeCheckpoint: checkpoints[0],
    } as never,
  ) as { turns: number };
  assert.equal(world.llmBodies.length, 1, "attempt 2 may take only the 1 turn left in the 2-turn budget");
  assert.equal(out.turns, 2, "reported turns include both attempts");
});

test("replaying a journaled pending_turn does not double-charge the review turn pool", async () => {
  const journals: CheckpointState[] = [];
  const sid = uniqueSession();
  const req = baseRequest({ session_id: sid, sandbox_profile: "review", max_turns: 2 });

  // Attempt 1: turn 0 emits a bash call (journalled), aborts while running it.
  const abort1 = new AbortController();
  world.script([{ tool: "bash", input: { command: "echo step0" } }]);
  world.llmBodies.length = 0;
  await new AgentEngine().execute(
    req,
    (async () => {}) as never,
    abort1.signal,
    null as never,
    {
      attachHands: async () => fakeHands() as never,
      onTurnJournal: async (state: CheckpointState) => {
        journals.push(state);
        if (journals.length === 1) abort1.abort(new Error("mid-turn abort"));
      },
    } as never,
  );
  assert.equal(world.llmBodies.length, 1);
  assert.ok(journals.length >= 1);
  const lastJournal = journals.at(-1)!;
  assert.equal(lastJournal.turns_completed, 0);
  assert.equal(lastJournal.turn_pool_used, 1);

  // Attempt 2: replays turn 0 without an LLM call, then gets 1 turn for turn 1 (total 2 across both attempts).
  world.script([
    { tool: "bash", input: { command: "echo step1" } },
    { text: "should not run — budget exhausted" },
  ]);
  world.llmBodies.length = 0;
  const out = await new AgentEngine().execute(
    req,
    (async () => {}) as never,
    undefined,
    null as never,
    {
      attachHands: async () => fakeHands() as never,
      resumeCheckpoint: lastJournal,
    } as never,
  ) as { turns: number };
  assert.equal(world.llmBodies.length, 1, "replayed turn 0 costs 0 new calls; turn 1 takes the remaining 1 call");
  assert.equal(out.turns, 2);
});

test("runner persists used pool turns across retryable failure NAK and SIGTERM hand-off (even before turn 0 finishes)", async () => {
  const { kv, store } = memoryKv();
  const events: Array<Record<string, unknown>> = [];
  const emitter = {
    async emit(_sid: string, evt: Record<string, unknown>) { events.push(evt); },
    nc: undefined,
  } as unknown as NatsEmitter;

  // Scenario A: Retryable failure on attempt 1 after spending 1 turn (no boundary checkpoint yet),
  // followed by attempt 2 on the same KV bucket. A 2-turn request must run at most 2 turns total.
  {
    const sid = uniqueSession();
    const mid = `m-retry-${sid}`;
    const lockKey = `lock.${sid}`;
    const req = baseRequest({
      session_id: sid,
      message_id: mid,
      sandbox_profile: "review",
      max_turns: 2,
    }) as ExecuteRequest;
    let totalLlmCalls = 0;
    const realEngine = new AgentEngine();

    let attempt = 0;
    const faultEngine: Engine = {
      async execute(r, onEvent, signal, hands, extras?: ExecuteExtras): Promise<ExecuteResult> {
        attempt++;
        if (attempt === 1) {
          // Spend 1 turn from the review pool inside attempt 1 before hitting a retryable network fault,
          // without having written any turn-boundary checkpoint yet.
          const pool = { left: (r.max_turns ?? 2) - 1, used: 1 };
          extras?.onTurnPool?.(pool);
          totalLlmCalls += 1;
          const err = Object.assign(new Error("Connection error."), { name: "APIConnectionError" });
          throw err;
        }
        // Attempt 2 runs the real AgentEngine with the resumed checkpoint from KV.
        world.script([
          { tool: "bash", input: { command: "echo a2-t1" } },
          { tool: "bash", input: { command: "echo a2-t2" } },
          { text: "done" },
        ] as Turn[]);
        world.llmBodies.length = 0;
        const out = await realEngine.execute(r, onEvent, signal, hands, extras);
        totalLlmCalls += world.llmBodies.length;
        return out;
      },
    };

    bindTaskRunnerDeps({
      engine: faultEngine,
      emitter,
      kv,
      kvCkpt: kv,
      sideEffects: runnerSideEffects(),
    });

    const m1 = fakeMsg(1);
    const ac1 = new AbortController();
    activeAbort.set(lockKey, ac1);
    await runHandleTask(m1.msg, req, sid, lockKey, mid, "u", ac1);
    assert.ok(m1.verdicts.some((v) => v.startsWith("nak:")), `attempt 1 should NAK: ${m1.verdicts}`);
    assert.ok(store.has(`task-ckpt.${sid}.${mid}`), "retryable failure must persist pool turns to KV");

    events.length = 0;
    const m2 = fakeMsg(2);
    const ac2 = new AbortController();
    activeAbort.set(lockKey, ac2);
    await runHandleTask(m2.msg, req, sid, lockKey, mid, "u", ac2);
    assert.ok(m2.verdicts.includes("ack"), `attempt 2 should ack: ${m2.verdicts}`);
    assert.equal(totalLlmCalls, 2, "2-turn request must never exceed 2 total LLM calls across retry");
    const complete = events.find((e) => e.type === "exec_complete");
    assert.equal(complete?.turns, 2, "exec_complete reports cumulative turns across both attempts");
  }

  // Scenario B: SIGTERM hand-off on attempt 1 after spending 1 turn (even with turns_completed === 0),
  // followed by attempt 2 on the same KV bucket.
  {
    const sid = uniqueSession();
    const mid = `m-sigterm-${sid}`;
    const lockKey = `lock.${sid}`;
    const req = baseRequest({
      session_id: sid,
      message_id: mid,
      sandbox_profile: "review",
      max_turns: 2,
    }) as ExecuteRequest;
    let totalLlmCalls = 0;
    const realEngine = new AgentEngine();

    let attempt = 0;
    let currentAbort = new AbortController();
    const sigtermEngine: Engine = {
      async execute(r, onEvent, signal, hands, extras?: ExecuteExtras): Promise<ExecuteResult> {
        attempt++;
        if (attempt === 1) {
          const pool = { left: (r.max_turns ?? 2) - 1, used: 1 };
          extras?.onTurnPool?.(pool);
          totalLlmCalls += 1;
          currentAbort.abort(SIGTERM_ABORT_REASON);
          throw SIGTERM_ABORT_REASON;
        }
        world.script([
          { tool: "bash", input: { command: "echo a2-t1" } },
          { tool: "bash", input: { command: "echo a2-t2" } },
          { text: "done" },
        ] as Turn[]);
        world.llmBodies.length = 0;
        const out = await realEngine.execute(r, onEvent, signal, hands, extras);
        totalLlmCalls += world.llmBodies.length;
        return out;
      },
    };

    bindTaskRunnerDeps({
      engine: sigtermEngine,
      emitter,
      kv,
      kvCkpt: kv,
      sideEffects: runnerSideEffects(),
    });

    const m1 = fakeMsg(1);
    currentAbort = new AbortController();
    activeAbort.set(lockKey, currentAbort);
    await runHandleTask(m1.msg, req, sid, lockKey, mid, "u", currentAbort);
    assert.ok(m1.verdicts.includes("nak:0"), `sigterm should nak:0: ${m1.verdicts}`);
    assert.ok(store.has(`task-ckpt.${sid}.${mid}`), "SIGTERM hand-off must persist pool turns to KV");

    events.length = 0;
    const m2 = fakeMsg(2);
    currentAbort = new AbortController();
    activeAbort.set(lockKey, currentAbort);
    await runHandleTask(m2.msg, req, sid, lockKey, mid, "u", currentAbort);
    assert.ok(m2.verdicts.includes("ack"), `attempt 2 should ack: ${m2.verdicts}`);
    assert.equal(totalLlmCalls, 2, "2-turn request must never exceed 2 total LLM calls across SIGTERM hand-off");
    const complete = events.find((e) => e.type === "exec_complete");
    assert.equal(complete?.turns, 2, "exec_complete reports cumulative turns across SIGTERM hand-off");
  }
});
