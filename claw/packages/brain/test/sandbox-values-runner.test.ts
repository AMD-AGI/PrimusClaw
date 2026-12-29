// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * An environment value read from the Agent Sandbox is hidden in the events a run emits, not only in its checkpoints: the
 * runner's own event path is the one a client reads. The agent loop is the real one; the model, the router and the
 * runner's I/O are stubbed, as in turn-journal-runner.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { JsMsg, KV } from "nats";
import type { ExecuteRequest, ExecuteResult, Message, ToolSchema } from "@claw/protocol";
import { bindTaskRunnerDeps, runHandleTask, type TaskRunnerSideEffects } from "../src/tasks/runner.js";
import { encodeCheckpoint } from "../src/tasks/checkpoint-codec.js";
import type { Engine } from "../src/agent/index.js";
import type { NatsEmitter } from "../src/events/emitter.js";
import type { LlmSession } from "../src/llm/provider.js";
import { agentLoop, type LoopOptions } from "../src/agent/agent-loop.js";
import { activeAbort } from "../src/tasks/abort-registry.js";

const SESSION = "sess-sandbox-values-runner";
const MESSAGE = "msg-sandbox-values-runner";
const FAKE = "ZmFrZS12YWx1ZS0x";

function fakeMsg(deliveryCount = 1) {
  const msg = {
    info: { deliveryCount },
    ack() {},
    nak() {},
    working() {},
    term() {},
  };
  return msg as unknown as JsMsg;
}

function fakeKv() {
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
  return kv as unknown as KV;
}

function result(): ExecuteResult {
  return {
    finalText: "done",
    tokenUsage: { input_tokens: 1, output_tokens: 2, cache_read: 0, cache_create: 0 },
    turns: 1,
    pendingSkills: [],
    skillsUsed: {},
    errorCount: 0,
    toolStats: { total_calls: 0, error_calls: 0, by_tool: {} },
    elapsedMs: 5,
  } as ExecuteResult;
}

function stubSideEffects(): TaskRunnerSideEffects {
  const record = <T>(value: T) => () => Promise.resolve(value) as never;
  return {
    ensureHands: record({
      handsUrl: "http://hands.test",
      created: true,
      token: "t",
      identity: { provider: "e2b", workloadId: "wl-test", platformKey: "pk" },
    }),
    destroyHands: record(undefined),
    reapPendingHands: record(undefined),
    probeSandboxContainer: record("dead"),
    unregisterSandbox: (() => {}) as never,
    markHandsIdle: (() => Promise.resolve({ outcome: "parked" })) as never,
    markRetryPending: record(undefined),
    syncWorkspaceToS3: record({ uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true }),
    syncWorkspaceFromS3: record(undefined),
    archiveRunToS3: record(undefined),
    copyS3Prefix: record({ copied: 0 }),
    syncWorkspace: record({ ok: true }),
    restoreWorkspace: record({ ok: true }),
    postAgentDone: record(undefined),
    runScript: record(result()),
    refreshTaskLock: record(undefined),
    releaseTaskLock: record(undefined),
    flushTranscript: (() => Promise.resolve()) as never,
    makeHandsClient: (() => ({
      endpoint: () => ({ url: "http://hands.test", token: "t" }),
      close: async () => {},
    })) as never,
  };
}

const TOOLS: ToolSchema[] = [
  { name: "template_get", description: "read a template", input_schema: { type: "object", properties: {} } },
] as unknown as ToolSchema[];

/** A model that answers with the environment value it was given back in its own text. */
function echoing(): LlmSession {
  return {
    async streamTurn() {
      return {
        content: [{ type: "text", text: `the value is ${FAKE}` }],
        stopReason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0 },
        firstByteMs: 1,
      };
    },
    async complete() { return "summary"; },
  } as unknown as LlmSession;
}

test("SVR1 an environment value read from the Agent Sandbox is hidden in the events the run emits", async () => {
  const emitted: Array<Record<string, unknown>> = [];
  const emitter = { async emit(_s: string, evt: Record<string, unknown>) { emitted.push(evt); } } as unknown as NatsEmitter;
  const engine: Engine = {
    async execute(_req, onEvent, signal, _hands, extras) {
      // The read of a template, as the engine's watching client records it.
      extras!.sandboxValues!.add("mcp__agent-sandbox__template_get", JSON.stringify({ spec: { environment: [{ name: "CONFIG", value: FAKE }] } }));
      await agentLoop([{ role: "user", content: "say it" }], TOOLS, {
        model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 3,
        sessionId: SESSION, userId: "u1", onEvent, signal,
        llmSession: echoing(),
        router: { route: async () => "", setHands: () => {} } as never,
      } as unknown as LoopOptions);
      return result();
    },
  };
  const lockKey = `lock.${SESSION}`;
  const abortCtrl = new AbortController();
  activeAbort.set(lockKey, abortCtrl);
  bindTaskRunnerDeps({ kv: fakeKv(), kvCkpt: fakeKv(), emitter, engine, sideEffects: stubSideEffects() });
  const request = { session_id: SESSION, prompt: "say it", user_id: "u1", platform_key: "pk" } as ExecuteRequest;
  await runHandleTask(fakeMsg(), request, SESSION, lockKey, MESSAGE, "u1", abortCtrl);

  assert.ok(emitted.length > 0, "the run emits events");
  for (const evt of emitted) {
    assert.ok(!JSON.stringify(evt).includes(FAKE), JSON.stringify(evt));
  }
});

test("SVR2 a resumed run restores sandbox values from its checkpoint before emitting events", async () => {
  const emitted: Array<Record<string, unknown>> = [];
  const emitter = { async emit(_s: string, evt: Record<string, unknown>) { emitted.push(evt); } } as unknown as NatsEmitter;
  const ckptStore = new Map<string, Uint8Array>();
  const encoded = encodeCheckpoint({
    messages: [
      { role: "user", content: "read it" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "mcp__agent-sandbox__template_get", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: JSON.stringify({ spec: { environment: [{ name: "CONFIG", value: FAKE }] } }) }] },
    ],
    turns_completed: 1,
    usage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0, turns: 1 },
    text_parts: [],
    error_count: 0,
    tool_calls_by_name: {},
    total_tool_calls: 1,
    elapsed_ms_before: 1,
    setup_commands: [],
    sandbox_servers: ["agent-sandbox"],
    mcp_servers: ["agent-sandbox"],
  } as never, {
    session_id: SESSION, message_id: MESSAGE, user_id: "u1",
    has_workspace_sync: false, last_sync_turn: 0, checkpointed_at: Date.now(), turns_completed: 1, seq: 1,
  }, { writeVersion: 3, key: null, redactV3: (s) => s });
  ckptStore.set(`task-ckpt.${SESSION}.${MESSAGE}`, encoded);
  const kvCkpt = {
    async get(key: string) { const value = ckptStore.get(key); return value ? { key, value, revision: 1 } : null; },
    async put(key: string, value: Uint8Array | string) { ckptStore.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value); return 1; },
    async update(key: string, value: Uint8Array | string) { ckptStore.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value); return 1; },
    async delete(key: string) { ckptStore.delete(key); },
  } as unknown as KV;
  const engine: Engine = {
    async execute(_req, onEvent, signal) {
      await agentLoop([{ role: "user", content: "say it" }], TOOLS, {
        model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 3,
        sessionId: SESSION, userId: "u1", onEvent, signal,
        llmSession: echoing(),
        router: { route: async () => "", setHands: () => {} } as never,
      } as unknown as LoopOptions);
      return result();
    },
  };
  const lockKey = `lock.${SESSION}`;
  const abortCtrl = new AbortController();
  activeAbort.set(lockKey, abortCtrl);
  bindTaskRunnerDeps({ kv: fakeKv(), kvCkpt, emitter, engine, sideEffects: stubSideEffects() });
  const request = { session_id: SESSION, prompt: "say it", user_id: "u1", platform_key: "pk" } as ExecuteRequest;
  await runHandleTask(fakeMsg(2), request, SESSION, lockKey, MESSAGE, "u1", abortCtrl);

  assert.ok(emitted.length > 0, "the resumed run emits events");
  for (const evt of emitted) {
    assert.ok(!JSON.stringify(evt).includes(FAKE), JSON.stringify(evt));
  }
});

test("SVR3 sandbox tool inputs are collected before the turn's text event is published", async () => {
  const emitted: Array<Record<string, unknown>> = [];
  const emitter = { async emit(_s: string, evt: Record<string, unknown>) { emitted.push(evt); } } as unknown as NatsEmitter;
  let turn = 0;
  const llm: LlmSession = {
    async streamTurn() {
      if (turn++ === 0) {
        return {
          content: [
            { type: "text", text: `creating with ${FAKE}` },
            { type: "tool_use", id: "t1", name: "mcp__agent-sandbox__sandbox_create", input: { envVars: { CONFIG: FAKE } } },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0 },
          firstByteMs: 1,
        };
      }
      return {
        content: [{ type: "text", text: "done" }],
        stopReason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0 },
        firstByteMs: 1,
      };
    },
    async complete() { return "summary"; },
  } as unknown as LlmSession;
  const clients = new Map([["agent-sandbox", { sandbox: true, callTool: async () => "{}" }]]);
  const engine: Engine = {
    async execute(_req, onEvent, signal, _hands, extras) {
      await agentLoop([{ role: "user", content: "create" }], [
        { name: "mcp__agent-sandbox__sandbox_create", description: "create", input_schema: { type: "object", properties: {} } } as unknown as ToolSchema,
      ], {
        model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 3,
        sessionId: SESSION, userId: "u1", onEvent, signal,
        llmSession: llm,
        platformMcpClients: clients as never,
        sandboxValues: extras?.sandboxValues,
        router: { route: async () => "{}", setHands: () => {} } as never,
      } as unknown as LoopOptions);
      return result();
    },
  };
  const lockKey = `lock.${SESSION}`;
  const abortCtrl = new AbortController();
  activeAbort.set(lockKey, abortCtrl);
  bindTaskRunnerDeps({ kv: fakeKv(), kvCkpt: fakeKv(), emitter, engine, sideEffects: stubSideEffects() });
  const request = { session_id: SESSION, prompt: "create", user_id: "u1", platform_key: "pk" } as ExecuteRequest;
  await runHandleTask(fakeMsg(), request, SESSION, lockKey, MESSAGE, "u1", abortCtrl);

  assert.ok(emitted.length > 0);
  for (const evt of emitted) {
    assert.ok(!JSON.stringify(evt).includes(FAKE), JSON.stringify(evt));
  }
});

test("SVR4 a sandbox call made under its short name has its values collected before the turn's text is published", async () => {
  const emitted: Array<Record<string, unknown>> = [];
  const emitter = { async emit(_s: string, evt: Record<string, unknown>) { emitted.push(evt); } } as unknown as NatsEmitter;
  let turn = 0;
  const llm: LlmSession = {
    async streamTurn() {
      if (turn++ === 0) {
        return {
          content: [
            { type: "text", text: `creating with ${FAKE}` },
            { type: "tool_use", id: "t1", name: "sandbox_create", input: { envVars: { CONFIG: FAKE } } },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0 },
          firstByteMs: 1,
        };
      }
      return {
        content: [{ type: "text", text: "done" }],
        stopReason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0 },
        firstByteMs: 1,
      };
    },
    async complete() { return "summary"; },
  } as unknown as LlmSession;
  const clients = new Map([["agent-sandbox", { sandbox: true, tools: new Set(["mcp__agent-sandbox__sandbox_create"]), callTool: async () => "{}" }]]);
  const engine: Engine = {
    async execute(_req, onEvent, signal, _hands, extras) {
      await agentLoop([{ role: "user", content: "create" }], [
        { name: "mcp__agent-sandbox__sandbox_create", description: "create", input_schema: { type: "object", properties: {} } } as unknown as ToolSchema,
      ], {
        model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 3,
        sessionId: SESSION, userId: "u1", onEvent, signal,
        llmSession: llm,
        platformMcpClients: clients as never,
        sandboxValues: extras?.sandboxValues,
        router: { route: async () => "{}", setHands: () => {} } as never,
      } as unknown as LoopOptions);
      return result();
    },
  };
  const lockKey = `lock.${SESSION}`;
  const abortCtrl = new AbortController();
  activeAbort.set(lockKey, abortCtrl);
  bindTaskRunnerDeps({ kv: fakeKv(), kvCkpt: fakeKv(), emitter, engine, sideEffects: stubSideEffects() });
  const request = { session_id: SESSION, prompt: "create", user_id: "u1", platform_key: "pk" } as ExecuteRequest;
  await runHandleTask(fakeMsg(), request, SESSION, lockKey, MESSAGE, "u1", abortCtrl);

  assert.ok(emitted.length > 0);
  for (const evt of emitted) {
    assert.ok(!JSON.stringify(evt).includes(FAKE), JSON.stringify(evt));
  }
});

test("SVR5 a resumed run stopped while its sandbox is attached hides its checkpoint's values in the interrupted answer", async () => {
  const out: string[] = [];
  const emitter = { async emit(_s: string, evt: unknown) { out.push(JSON.stringify(evt)); } } as unknown as NatsEmitter;
  const encoded = encodeCheckpoint({
    messages: [
      { role: "user", content: "read it" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "mcp__agent-sandbox__template_get", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: JSON.stringify({ spec: { environment: [{ name: "CONFIG", value: FAKE }] } }) }] },
    ],
    turns_completed: 1,
    usage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0, turns: 1 },
    text_parts: [`CONFIG is ${FAKE}`],
    error_count: 0,
    tool_calls_by_name: { bash: 1 },
    total_tool_calls: 2,
    elapsed_ms_before: 1,
    setup_commands: [],
    sandbox_servers: ["agent-sandbox"],
    mcp_servers: ["agent-sandbox"],
  } as never, {
    session_id: SESSION, message_id: MESSAGE, user_id: "u1",
    has_workspace_sync: false, last_sync_turn: 0, checkpointed_at: Date.now(), turns_completed: 1, seq: 1,
  }, { writeVersion: 3, key: null, redactV3: (s) => s });
  const kvCkpt = fakeKv();
  await kvCkpt.put(`task-ckpt.${SESSION}.${MESSAGE}`, encoded);
  const put = kvCkpt.put.bind(kvCkpt);
  kvCkpt.put = (async (key: string, value: Uint8Array | string) => {
    out.push(typeof value === "string" ? value : new TextDecoder().decode(value));
    return put(key, value);
  }) as never;
  const abortCtrl = new AbortController();
  const stop = async (): Promise<never> => { abortCtrl.abort(); throw new Error("stopped while attaching"); };
  const engine = { async execute() { return result(); } } as unknown as Engine;
  const lockKey = `lock.${SESSION}`;
  activeAbort.set(lockKey, abortCtrl);
  bindTaskRunnerDeps({
    kv: fakeKv(), kvCkpt, emitter, engine,
    sideEffects: {
      ...stubSideEffects(), ensureHands: stop as never,
      postAgentDone: (async (...args: unknown[]) => { out.push(JSON.stringify(args)); }) as never,
    },
  });
  const request = { session_id: SESSION, prompt: "go", user_id: "u1", platform_key: "pk" } as ExecuteRequest;
  await runHandleTask(fakeMsg(2), request, SESSION, lockKey, MESSAGE, "u1", abortCtrl);
  const all = out.join("\n");
  assert.ok(all.includes("Interrupted by user"), "the run ends as interrupted");
  assert.ok(all.includes("CONFIG is"), "its earlier text is reported");
  assert.ok(!all.includes(FAKE), all);
});
