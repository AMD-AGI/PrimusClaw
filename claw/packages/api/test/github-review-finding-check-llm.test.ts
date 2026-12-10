// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The language model's finding check as the process wires it (finding-check-llm.ts): the review's model, called for the person who asked
 * for the review, and what an answered call took recorded beside the decision model's calls for the same scenario.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.DECISION_MODEL = "decision-model";
process.env.CLAW_ASSISTANT_REVIEW_MODEL = "review-model";
process.env.MEMORY_LLM_API_KEY = "EXAMPLE-DEPLOYMENT-KEY";
process.env.MEMORY_LLM_BASE_URL = "https://example.invalid/deployment";

const { cacheUserLlmKey } = await import("../src/llm/client.js");
const { completeFindingCheck } = await import("../src/github-review/finding-check-llm.js");
const { registry } = await import("../src/infra/metrics.js");

const realFetch = globalThis.fetch;
const sent: Array<{ url: string; key: string; body: Record<string, unknown> }> = [];
let reply: () => Response = () => new Response("{}", { status: 500 });
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  sent.push({ url: String(url), key: String((init?.headers as Record<string, string>)["x-api-key"]), body: JSON.parse(String(init?.body)) });
  return reply();
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

async function sample(metric: string, labels: Record<string, string>): Promise<number> {
  const values = (await registry.getSingleMetric(metric)?.get())?.values ?? [];
  const row = values.find((v) => Object.entries(labels).every(([k, want]) => v.labels[k] === want) && !("le" in v.labels));
  return row?.value ?? 0;
}

const CALL = { system: "Check the findings.", prompt: "The change and its findings." };
const LEGACY = { scenario: "finding_check", model: "review-model", path: "legacy" };

test("an answered call goes out as the review's own model with the requester's key, and its time and tokens are recorded as the existing path's", async () => {
  cacheUserLlmKey("u-alice", "EXAMPLE-USER-KEY", "https://example.invalid/user");
  reply = () => new Response(JSON.stringify({ content: [{ type: "text", text: "the answer" }], usage: { input_tokens: 1200, output_tokens: 340 } }), { status: 200 });
  const calls = await sample("claw_decision_calls_total", { ...LEGACY, outcome: "ok" });
  const input = await sample("claw_decision_tokens_total", { ...LEGACY, kind: "input" });
  const output = await sample("claw_decision_tokens_total", { ...LEGACY, kind: "output" });

  assert.equal(await completeFindingCheck(CALL, new AbortController().signal, "u-alice"), "the answer");
  assert.equal(sent[0]?.url, "https://example.invalid/user/v1/messages");
  assert.equal(sent[0]?.key, "EXAMPLE-USER-KEY");
  assert.deepEqual([sent[0]?.body.model, sent[0]?.body.system], ["review-model", "Check the findings."]);
  assert.equal(await sample("claw_decision_calls_total", { ...LEGACY, outcome: "ok" }), calls + 1);
  assert.equal(await sample("claw_decision_tokens_total", { ...LEGACY, kind: "input" }), input + 1200);
  assert.equal(await sample("claw_decision_tokens_total", { ...LEGACY, kind: "output" }), output + 340);
  assert.match(await registry.metrics(), /^claw_decision_duration_seconds_count\{[^}]*model="review-model"[^}]*path="legacy"[^}]*\} 1$/m);
});

test("a call that failed is not recorded, and still fails", async () => {
  const before = await sample("claw_decision_calls_total", { ...LEGACY, outcome: "ok" });
  reply = () => new Response("overloaded", { status: 529 });
  await assert.rejects(completeFindingCheck(CALL, new AbortController().signal, "u-alice"), /LLM 529/);
  assert.equal(await sample("claw_decision_calls_total", { ...LEGACY, outcome: "ok" }), before);
});
