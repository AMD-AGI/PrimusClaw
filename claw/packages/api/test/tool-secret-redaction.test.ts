// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A secret's values and an addon's Helm values are not in an approval's words or in an event a client reads. */
import test from "node:test";
import assert from "node:assert/strict";
import { redactPublicJson } from "../src/events/redaction.js";
import { approvalAction, approvalTarget } from "../src/notifications/approval-target.js";

const FAKE = "ZmFrZS12YWx1ZS0x";
const CALLS: Array<[string, Record<string, unknown>, string[]]> = [
  ["mcp__safe__secret_create", { name: "demo-general", type: "general", params: [{ SETTING: FAKE }], workspace_ids: ["ws-demo"] },
    ["demo-general", "general", "ws-demo", "SETTING"]],
  ["mcp__safe__secret_create", { name: "demo-image", type: "image", params: [{ server: "registry.example", username: "fake-user", password: FAKE }], workspace_ids: ["ws-demo"] },
    ["demo-image", "image", "ws-demo", "registry.example", "username", "password"]],
  ["mcp__safe__secret_update", { secret_id: "demo-general", params: [{ SETTING: FAKE }], workspace_ids: ["ws-demo"] },
    ["demo-general", "ws-demo", "SETTING"]],
  ["mcp__safe__addon_create", { cluster_id: "cluster-demo", release_name: "demo-addon", template: "demo-template", values: `adminPw: ${FAKE}` },
    ["cluster-demo", "demo-addon", "demo-template"]],
  ["mcp__safe__addon_update", { cluster_id: "cluster-demo", addon_id: "demo-addon", template: "demo-template", values: `adminPw: ${FAKE}` },
    ["cluster-demo", "demo-addon", "demo-template"]],
];

test("approval words name what is approved and hold no value", () => {
  for (const [tool, input, kept] of CALLS) {
    const before = structuredClone(input);
    for (const text of [approvalTarget(tool, input), approvalAction(tool, input, true).action, approvalAction(tool, input, false).action]) {
      assert.ok(!text.includes(FAKE) && !text.includes("fake-user"), text);
      for (const word of kept) assert.ok(text.includes(word), `keeps ${word}: ${text}`);
    }
    assert.deepEqual(input, before, "the input is not changed in place");
  }
});

test("an event a connector or a client sends through the API is masked the same way", () => {
  for (const [tool, input] of CALLS) {
    for (const event of [{ tool, input }, { tool, input: JSON.stringify(input) }, { argumentsDetail: { [tool]: input } }]) {
      const out = JSON.stringify(redactPublicJson(event));
      assert.ok(!out.includes(FAKE), out);
    }
  }
});

test("another tool's params and values are shown as before", () => {
  const input = { params: [{ replicas: "3" }], values: "replicas: 3" };
  assert.deepEqual(redactPublicJson({ tool: "mcp__ops__scale", input }), { tool: "mcp__ops__scale", input });
  assert.match(approvalTarget("mcp__ops__scale", input), /replicas/);
});
