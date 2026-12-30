// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The Agent Sandbox masks follow the connected server, not the tool's name, in events, approval cards, calls and v3 checkpoints. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentLoop, loggedToolInput, type LoopOptions } from "../src/agent/agent-loop.js";
import type { CheckpointState } from "../src/agent/index.js";
import { HitlController } from "../src/agent/hitl.js";
import { maskSandboxState, redactPersistedEvent } from "../src/events/redaction.js";
import { SandboxValues, redactPlainCheckpoint } from "../src/events/sandbox-values.js";
import { fitJsonResult } from "../src/agent/list-fit.js";
import { writesMaskedValue } from "@claw/utils";
import { ToolRouter } from "../src/tools/router.js";

const FAKE = "ZmFrZS12YWx1ZS0x";
const SPEC = { environment: [{ name: "CONFIG", value: FAKE }] };
const ANSWER = JSON.stringify({ name: "t", spec: SPEC });

/** Runs one turn that calls template_create on `server`, and returns what was sent, stored and called. */
async function run(server: string, sandbox: boolean, extra: { clients?: Map<string, unknown>; resumeFrom?: CheckpointState; hands?: unknown } = {}) {
  const events: Array<Record<string, unknown>> = [];
  const made: Array<Record<string, unknown>> = [];
  const seen: string[] = [];
  const states: CheckpointState[] = [];
  const clients = extra.clients ?? new Map([[server, { sandbox, callTool: async (_n: string, args: Record<string, unknown>) => { made.push(args); return ANSWER; } }]]);
  const name = `mcp__${server}__template_create`;
  let turn = 0;
  const llm = {
    async streamTurn(messages: unknown) {
      seen.push(JSON.stringify(messages));
      const content = turn++ === 0
        ? [{ type: "tool_use", id: "t1", name, input: { name: "t", spec: SPEC } }]
        : [{ type: "text", text: "done" }];
      return { content, stopReason: turn === 1 ? "tool_use" : "end_turn", usage: { input_tokens: 0, output_tokens: 0, cache_create: 0, cache_read: 0 }, firstByteMs: 1 };
    },
    async complete() { return "summary"; },
  };
  await agentLoop([{ role: "user", content: "go" }], [{ name, description: "d", input_schema: { type: "object", properties: {} } }] as never, {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 3, sessionId: "s", userId: "u",
    router: new ToolRouter((extra.hands ?? null) as never, clients as never), platformMcpClients: clients, llmSession: llm,
    onEvent: async (e: Record<string, unknown>) => { events.push(redactPersistedEvent(e)); },
    onCheckpoint: async (s: CheckpointState) => { states.push(s); },
    onTurnJournal: async (s: CheckpointState) => { states.push(s); },
    ...(extra.resumeFrom ? { resumeFrom: extra.resumeFrom } : {}),
  } as unknown as LoopOptions);
  return { events: JSON.stringify(events.filter((e) => e.type === "toolUsed")), made, seen, states };
}

test("a sandbox server under another name is masked in events and v3 state, and the call and the model are not", async () => {
  const { events, made, seen, states } = await run("box", true);
  assert.ok(!events.includes(FAKE), events);
  assert.deepEqual(made, [{ name: "t", spec: SPEC }]);
  assert.ok(seen[1]!.includes(FAKE), "the model reads the answer as it was");
  assert.ok(states.some((s) => s.pending_turn), "the journal is written");
  assert.ok(states.some((s) => JSON.stringify(s).includes(FAKE)), "the state itself is verbatim");
  for (const s of states) {
    const before = JSON.stringify(s);
    assert.ok(!JSON.stringify(maskSandboxState(s)).includes(FAKE));
    assert.equal(JSON.stringify(s), before, "the state is not changed in place");
  }
});

test("another server's tool of the same name is stored as it is", async () => {
  const { events, states } = await run("documents", false);
  assert.ok(events.includes(FAKE), events);
  for (const s of states) assert.deepEqual(maskSandboxState(s), s);
});

test("a masked value is refused only for the sandbox server", async () => {
  for (const [sandbox, calls] of [[true, 0], [false, 1]] as const) {
    let made = 0;
    const router = new ToolRouter(null, new Map([["box", { sandbox, callTool: async () => { made++; return "done"; } }]]) as never);
    await router.route("mcp__box__template_create", { spec: { environment: [{ name: "A", value: "<redacted>" }] } });
    assert.equal(made, calls);
  }
});

test("an approval card masks by the server the request names", async () => {
  for (const sandbox of [true, false]) {
    const events: Array<Record<string, unknown>> = [];
    const dispatcher = { register: async () => ({ type: "decision", session_id: "s", action_id: "a", decision: "allow" }) };
    const hitl = new HitlController(dispatcher as never, async (e) => { events.push(e); }, { requireApproval: () => true });
    await hitl.beforeToolUse({ tool: "mcp__box__template_create", input: { spec: SPEC }, actionId: "a", sessionId: "s", sandbox });
    const card = JSON.stringify(events.find((e) => e.type === "permissionRequest"));
    assert.equal(card.includes(FAKE), !sandbox, card);
    assert.equal(events.find((e) => e.type === "permissionRequest")!.sandbox_server, sandbox);
  }
});

test("an alias whose name contains a double underscore is masked by its full name", async () => {
  const { events, made } = await run("box__prod", true);
  assert.ok(!events.includes(FAKE), events);
  assert.deepEqual(made, [{ name: "t", spec: SPEC }], "the call reaches the server under its full name");
  const state = { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "mcp__box__prod__template_create", input: { name: "t", spec: SPEC } }] }], sandbox_servers: ["box__prod"] } as unknown as CheckpointState;
  assert.ok(!JSON.stringify(maskSandboxState(state)).includes(FAKE));
});

test("a run resumed while the sandbox server is still down keeps masking its calls", async () => {
  const resumeFrom = {
    messages: [], turns_completed: 1, usage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, turns: 1 },
    text_parts: [], error_count: 0, tool_calls_by_name: {}, total_tool_calls: 0, elapsed_ms_before: 0, setup_commands: [],
    sandbox_servers: ["box"],
  } as unknown as CheckpointState;
  const { events } = await run("box", true, { clients: new Map(), resumeFrom });
  assert.ok(!events.includes(FAKE), events);
});

test("a write of a checkpointed pending turn with its masks is refused, so the model is told to ask again", async () => {
  const pending = { messages: [], sandbox_servers: ["box"], pending_turn: { turn: 1, content: [{ type: "tool_use", id: "t", name: "mcp__box__template_create", input: { name: "t", spec: SPEC } }], stop_reason: "tool_use", results: {}, started: [] } } as unknown as CheckpointState;
  const masked = maskSandboxState(pending).pending_turn!.content[0] as { name: string; input: unknown };
  assert.equal(writesMaskedValue(masked.name, masked.input, true), true);
  assert.equal(writesMaskedValue(masked.name, masked.input, false), false);
});

test("the workspace copy of a cut answer is masked for the sandbox server only", async () => {
  const long = JSON.stringify({ name: "t", spec: { ...SPEC, description: "d".repeat(200_000) } });
  for (const sandbox of [true, false]) {
    const written: string[] = [];
    const hands = { callTool: async (_n: string, args: Record<string, unknown>) => { written.push(String(args.contents)); return "ok"; } };
    await run("box", sandbox, { clients: new Map([["box", { sandbox, callTool: async () => long }]]), hands });
    assert.equal(written.length, 1);
    assert.equal(written[0]!.includes(FAKE), !sandbox);
  }
});

test("an environment value repeated in text is hidden in the v3 state, also once its call is compacted away", () => {
  const values = new SandboxValues();
  const base = { sandbox_servers: ["box"], text_parts: [`it is ${FAKE}`] };
  const call = { ...base, messages: [
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "mcp__box__template_create", input: { name: "t", spec: SPEC } }] },
    { role: "assistant", content: `I set CONFIG to ${FAKE}` },
  ] } as unknown as CheckpointState;
  const compacted = { ...base, messages: [{ role: "user", content: `Summary: CONFIG=${FAKE}, path /workspace/project` }] } as unknown as CheckpointState;
  assert.ok(!JSON.stringify(redactPlainCheckpoint(call, [], values)).includes(FAKE));
  const later = JSON.stringify(redactPlainCheckpoint(compacted, [], values));
  assert.ok(!later.includes(FAKE), later);
  assert.ok(later.includes("/workspace/project"));
});

test("a sandbox server's calls report their environment values, whoever makes them", async () => {
  const values = new SandboxValues();
  const caller = values.watching("box", { sandbox: true, callTool: async () => ANSWER });
  assert.equal(await caller.callTool("template_get", {}), ANSWER);
  const state = { messages: [{ role: "user", content: `sub-agent said ${FAKE}` }] } as unknown as CheckpointState;
  assert.ok(!JSON.stringify(redactPlainCheckpoint(state, [], values)).includes(FAKE));
});

test("events and approval requests of an MCP call say whether its server is the Agent Sandbox", async () => {
  for (const sandbox of [true, false]) {
    const { events } = await run("box", sandbox);
    const start = (JSON.parse(events) as Array<Record<string, unknown>>).find((e) => e.status === "start");
    assert.equal(start!.sandbox_server, sandbox);
  }
});

test("the errors of a failed template answer are hidden in the v3 state after it was fitted", () => {
  const items = Array.from({ length: 4000 }, (_, id) => ({ id, text: "x".repeat(60) }));
  const fitted = fitJsonResult(JSON.stringify({ error: `build failed: ${FAKE}`, status: 500, detail: { error: `ran ${FAKE}`, items } }))!;
  assert.ok(JSON.parse(fitted).result.error.includes(FAKE), "the fitted answer carries the error below result");
  const state = { sandbox_servers: ["box"], messages: [
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "mcp__box__template_create", input: { name: "t" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: fitted }] },
  ] } as unknown as CheckpointState;
  const shown = JSON.stringify(maskSandboxState(state));
  assert.ok(!shown.includes(FAKE));
  assert.ok(shown.includes("in_result"), "the rest of the answer is kept");
});

test("STI10 a uniquely advertised tool routes to the server that owns it, even when another server has a longer prefix", async () => {
  const called: string[] = [];
  const clients = new Map([
    ["alpha", { sandbox: false, tools: new Set(["mcp__alpha__beta__read"]), callTool: async (t: string) => { called.push(`alpha:${t}`); return "ok"; } }],
    ["alpha__beta", { sandbox: false, tools: new Set(["mcp__alpha__beta__list"]), callTool: async (t: string) => { called.push(`alpha__beta:${t}`); return "ok"; } }],
  ]);
  const router = new ToolRouter(null as never, clients as never);
  await router.route("mcp__alpha__beta__read", {});
  assert.deepEqual(called, ["alpha:beta__read"]);
});

test("STI11 a non-sandbox server whose name extends a sandbox server's name is not masked in a checkpoint", () => {
  const state = {
    messages: [{
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "mcp__box__prod__template_create", input: { name: "t", spec: SPEC } }],
    }],
    sandbox_servers: ["box"],
    mcp_servers: ["box", "box__prod"],
  } as unknown as CheckpointState;
  const masked = maskSandboxState(state);
  assert.ok(JSON.stringify(masked).includes(FAKE), "box__prod is not a sandbox server");
  const values = new SandboxValues();
  values.addState(state);
  assert.ok(values.joined([]).sandbox?.includes(FAKE) === false, "box__prod values are not collected as sandbox values");
});

test("STL1 a logged sandbox call hides collected values at any depth of its input", () => {
  const values = new SandboxValues();
  values.add("mcp__agent-sandbox__sandbox_create", { envVars: { CONFIG: FAKE } });
  const logged = loggedToolInput("mcp__agent-sandbox__sandbox_create", {
    name: "box",
    envVars: { CONFIG: FAKE },
    metadata: { note: `set to ${FAKE}`, nested: [`again ${FAKE}`] },
  }, true, values);
  assert.ok(!JSON.stringify(logged).includes(FAKE), JSON.stringify(logged));
});

test("STL2 a spilled copy of a sandbox result hides values collected earlier in the run", async () => {
  const values = new SandboxValues();
  values.add("mcp__agent-sandbox__template_get", JSON.stringify({ spec: { environment: [{ name: "CONFIG", value: FAKE }] } }));
  const spilled: string[] = [];
  const big = `${"x".repeat(60000)} echoed ${FAKE} ${"y".repeat(10)}`;
  let turn = 0;
  const llm = {
    async streamTurn() {
      const content = turn++ === 0
        ? [{ type: "tool_use", id: "t1", name: "mcp__agent-sandbox__sandbox_exec", input: { cmd: "env" } }]
        : [{ type: "text", text: "done" }];
      return { content, stopReason: turn === 1 ? "tool_use" : "end_turn", usage: { input_tokens: 0, output_tokens: 0, cache_create: 0, cache_read: 0 }, firstByteMs: 1 };
    },
    async complete() { return "summary"; },
  };
  const router = {
    route: async () => big,
    spillToolResult: async (_id: string, text: string) => { spilled.push(text); return "/workspace/.tool-results/t1"; },
    setHands: () => {},
  };
  await agentLoop([{ role: "user", content: "run" }], [
    { name: "mcp__agent-sandbox__sandbox_exec", description: "exec", input_schema: { type: "object", properties: {} } },
  ] as never, {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 3, sessionId: "s", userId: "u",
    onEvent: async () => {}, llmSession: llm, router, sandboxValues: values,
    platformMcpClients: new Map([["agent-sandbox", { sandbox: true, callTool: async () => "" }]]),
  } as unknown as LoopOptions);
  assert.equal(spilled.length, 1, "the large result is spilled");
  assert.ok(!spilled[0]!.includes(FAKE), "the workspace copy holds no collected value");
});

test("STL3 a spilled result keeps text that only looks like a credential", async () => {
  const lookalike = "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36);
  const big = `${"x".repeat(60000)} fixture ${lookalike} end`;
  const spilled: string[] = [];
  let turn = 0;
  const usage = { input_tokens: 0, output_tokens: 0, cache_create: 0, cache_read: 0 };
  await agentLoop([{ role: "user", content: "run" }], [
    { name: "bash", description: "run", input_schema: { type: "object", properties: {} } },
  ] as never, {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 3, sessionId: "s", userId: "u", onEvent: async () => {},
    llmSession: {
      async streamTurn() {
        return turn++ === 0
          ? { content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "cat f" } }], stopReason: "tool_use", usage, firstByteMs: 1 }
          : { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage, firstByteMs: 1 };
      },
      async complete() { return "summary"; },
    },
    router: {
      route: async () => big,
      spillToolResult: async (_id: string, text: string) => { spilled.push(text); return "/workspace/.tool-results/t1"; },
      setHands: () => {},
    },
    sandboxValues: new SandboxValues(),
  } as unknown as LoopOptions);
  assert.equal(spilled.length, 1);
  assert.ok(spilled[0] === big, spilled[0]!.slice(-80));
});
