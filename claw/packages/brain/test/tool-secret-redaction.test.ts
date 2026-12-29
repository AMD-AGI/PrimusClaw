// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A secret's values and an addon's Helm values are not in what is shown or stored about a call, and the call
 * is still made with them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HitlController, refusalMessage } from "../src/agent/hitl.js";
import { redactPersistedEvent } from "../src/events/redaction.js";
import { ToolRouter } from "../src/tools/router.js";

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

const REFUSED = /the value is masked in the history; ask the user for it again or leave the field out/;

function recordingRouter() {
  const made: Array<Record<string, unknown>> = [];
  const client = { callTool: async (_name: string, args: Record<string, unknown>) => { made.push(args); return "done"; } };
  return { made, router: new ToolRouter(null, new Map([["safe", client as never]])) };
}

test("a call that would write a mask back is not made", async () => {
  const { made, router } = recordingRouter();
  for (const mark of ["<redacted>", "[REDACTED]", "keys: adminPw (values hidden)", "<redacted>, 2 lines", `prefix-<redacted>`]) {
    for (const [tool, input] of [
      ["mcp__safe__secret_create", { name: "demo", type: "general", params: [{ SETTING: mark }] }],
      ["mcp__safe__secret_update", { secret_id: "demo", params: [{ A: FAKE }, { B: mark }] }],
      ["mcp__safe__addon_create", { values: mark }],
      ["mcp__safe__addon_update", { values: { nested: { list: [mark] } } }],
    ] as Array<[string, Record<string, unknown>]>) {
      const outcome = { isError: false };
      assert.match(await router.route(tool, input, undefined, outcome), REFUSED, `${tool} ${mark}`);
      assert.equal(outcome.isError, true);
    }
  }
  assert.equal(made.length, 0);
  // A field left out, and another field holding the words, are not a mask being written.
  await router.route("mcp__safe__secret_update", { secret_id: "demo", workspace_ids: ["<redacted>"] });
  await router.route("mcp__safe__addon_update", { values: "replicas: 3" });
  assert.equal(made.length, 2);
});

/** What is decided of a call when an approver sends back `change` of the input the card showed. */
async function decided(tool: string, input: Record<string, unknown>, change: (shown: Record<string, unknown>) => Record<string, unknown>) {
  let answer: (message: unknown) => void = () => {};
  const dispatcher = { register: () => new Promise((r) => { answer = r; }) };
  const hitl = new HitlController(dispatcher as never, async (e) => {
    if (e.type !== "permissionRequest") return;
    const shown = structuredClone(e.input) as Record<string, unknown>;
    answer({ type: "decision", session_id: "s", action_id: "a", decision: "edit", edited_input: change(shown) });
  }, { requireApproval: () => true });
  return hitl.beforeToolUse({ tool, input, actionId: "a", sessionId: "s" });
}

/** What the call is made with then. */
const edited = async (...given: Parameters<typeof decided>) => (await decided(...given) as { input: Record<string, unknown> }).input;

test("an approver's edit keeps the secret's argument name, and a card sent back with its masks is not made", async () => {
  const { made, router } = recordingRouter();
  const input = { secret_id: "demo", params: [{ SETTING: FAKE }], workspace_ids: ["ws-demo"] };

  const unchanged = await edited("mcp__safe__secret_update", input, (shown) => shown);
  assert.equal(unchanged.secret_id, "demo");
  assert.ok(!("id" in unchanged));
  assert.match(await router.route("mcp__safe__secret_update", unchanged), REFUSED);
  assert.equal(made.length, 0);

  const narrowed = await edited("mcp__safe__secret_update", input, ({ params: _params, ...shown }) => ({ ...shown, workspace_ids: ["ws-other"] }));
  assert.equal(await router.route("mcp__safe__secret_update", narrowed), "done");
  assert.deepEqual(made, [{ secret_id: "demo", workspace_ids: ["ws-other"] }]);

  assert.deepEqual(await edited("mcp__safe__secret_delete", { secret_id: "demo" }, (shown) => shown), { secret_id: "demo" });

  // A script comes to the approver with the run's own key masked inside its Base64: sent back so, it would run with the mask for a key.
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const key = "ak-Xk9mzPl2vQr7Tn4Zz81";
  const start = { workload_id: "w-1", priority: 1, entry_points: [b64(`curl -H 'X-Key: ${key}' https://x.example.invalid`)] };
  const asShown = (input: unknown) => redactPersistedEvent({ type: "permissionRequest", tool: "mcp__safe__workload_update", input }, [key]).input as Record<string, unknown>;
  for (const change of [(shown: unknown) => ({ ...asShown(shown), priority: 2 }), () => ({ entry_points: ["export HF_TOKEN=<redacted>"] })]) {
    const refused = await decided("mcp__safe__workload_update", start, change);
    assert.equal(refused.action, "deny");
    assert.match(refusalMessage(refused as never), /^This action was not executed: the approver's edit has <redacted> in a script/);
  }
  // A script the call had is no edit: one that writes the mark itself runs as it is, after an edit of something else too, and with no approval.
  const own = { workload_id: "w-1", entry_points: [b64("env | sed 's/TOKEN=.*/TOKEN=<redacted>/'")] };
  assert.deepEqual(await edited("mcp__safe__workload_update", own, (shown) => ({ ...shown, priority: 2 })), { ...own, priority: 2 });
  assert.equal(await router.route("mcp__safe__workload_update", own), "done");
  assert.deepEqual(made.pop(), own);
  // The approver's own change is, and so is a script that has another masking's word in it.
  const changed = { workload_id: "w-1", entry_points: [b64("sed -i 's/token=.*/token=[REDACTED]/' run.log")] };
  assert.equal(await router.route("mcp__safe__workload_update", await edited("mcp__safe__workload_update", start, () => changed)), "done");
  assert.deepEqual(made.pop(), changed);

  // An `id` the call carries of its own does not take the place of the secret, on the card or in the call.
  const both = await edited("mcp__safe__secret_delete", { secret_id: "real-one", id: "decoy" }, (shown) => {
    assert.deepEqual(shown, { id: "real-one", other_id: "decoy" });
    return shown;
  });
  assert.deepEqual(both, { secret_id: "real-one", id: "decoy" });
});
