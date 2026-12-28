// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The Agent Sandbox masks follow the connected server, not the tool's name, in events, approval cards, calls and v3 checkpoints. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentLoop, type LoopOptions } from "../src/agent/agent-loop.js";
import type { CheckpointState } from "../src/agent/index.js";
import { HitlController } from "../src/agent/hitl.js";
import { maskSandboxState, redactPersistedEvent } from "../src/events/redaction.js";
import { ToolRouter } from "../src/tools/router.js";

const FAKE = "ZmFrZS12YWx1ZS0x";
const SPEC = { environment: [{ name: "CONFIG", value: FAKE }] };
const ANSWER = JSON.stringify({ name: "t", spec: SPEC });

/** Runs one turn that calls template_create on `server`, and returns what was sent, stored and called. */
async function run(server: string, sandbox: boolean) {
  const events: Array<Record<string, unknown>> = [];
  const made: Array<Record<string, unknown>> = [];
  const seen: string[] = [];
  const states: CheckpointState[] = [];
  const clients = new Map([[server, { sandbox, callTool: async (_n: string, args: Record<string, unknown>) => { made.push(args); return ANSWER; } }]]);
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
    router: new ToolRouter(null, clients as never), platformMcpClients: clients, llmSession: llm,
    onEvent: async (e: Record<string, unknown>) => { events.push(redactPersistedEvent(e)); },
    onCheckpoint: async (s: CheckpointState) => { states.push(s); },
    onTurnJournal: async (s: CheckpointState) => { states.push(s); },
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
  }
});
