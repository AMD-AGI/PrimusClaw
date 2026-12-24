// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A secret's values and an addon's Helm values are not in what is shown or stored about a call, and the call
 * is still made with them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HitlController } from "../src/agent/hitl.js";
import { redactPersistedEvent } from "../src/events/redaction.js";

const FAKE = "ZmFrZS12YWx1ZS0x";
const CALLS: Array<[string, Record<string, unknown>, string[]]> = [
  ["mcp__safe__secret_create", { name: "demo-general", type: "general", params: [{ SETTING: FAKE }], workspace_ids: ["ws-demo"] },
    ["demo-general", "general", "ws-demo", "SETTING"]],
  ["mcp__safe__secret_create", { name: "demo-image", type: "image", params: [{ server: "registry.example", username: "fake-user", password: FAKE }] },
    ["demo-image", "image", "registry.example", "username", "password"]],
  ["mcp__safe__secret_update", { secret_id: "demo-general", params: [{ SETTING: FAKE }] }, ["demo-general", "SETTING"]],
  ["mcp__safe__addon_create", { cluster_id: "cluster-demo", release_name: "demo-addon", template: "demo-template", values: `adminPw: ${FAKE}` },
    ["cluster-demo", "demo-addon", "demo-template"]],
  ["mcp__safe__addon_update", { cluster_id: "cluster-demo", addon_id: "demo-addon", values: `adminPw: ${FAKE}` }, ["cluster-demo", "demo-addon"]],
];

test("the approval request shows no value, and the approved call keeps every argument", async () => {
  for (const [tool, input, kept] of CALLS) {
    const before = structuredClone(input);
    const events: Array<Record<string, unknown>> = [];
    const dispatcher = { register: async () => ({ type: "decision", session_id: "s", action_id: "a", decision: "allow" }) };
    const hitl = new HitlController(dispatcher as never, async (e) => { events.push(e); }, { requireApproval: () => true });
    const result = await hitl.beforeToolUse({
      tool, input, actionId: "a", sessionId: "s",
      explain: { intent: `storing ${FAKE}`, userText: `use ${FAKE}`, complete: async () => `stores ${FAKE}` },
    });
    assert.equal(result.action, "allow", tool);
    assert.deepEqual((result as { input: unknown }).input, before, `${tool}: the call's arguments are unchanged`);
    assert.deepEqual(input, before, `${tool}: the input is not changed in place`);

    const request = events.find((e) => e.type === "permissionRequest")!;
    const stored = JSON.stringify(redactPersistedEvent(request));
    assert.ok(!stored.includes(FAKE) && !stored.includes("fake-user"), stored);
    for (const word of kept) assert.ok(stored.includes(word), `${tool} keeps ${word}: ${stored}`);
  }
});

test("a tool call's progress event shows no value either", () => {
  for (const [tool, input] of CALLS) {
    const stored = JSON.stringify(redactPersistedEvent({ type: "toolUsed", tool, argumentsDetail: { [tool]: input } }));
    assert.ok(!stored.includes(FAKE), stored);
  }
});
