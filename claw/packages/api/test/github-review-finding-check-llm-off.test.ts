// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The language model's finding check with no decision model set (finding-check-llm.ts): it is made as before and nothing is recorded. */
import assert from "node:assert/strict";
import test, { after } from "node:test";

delete process.env.DECISION_MODEL;
process.env.MEMORY_LLM_API_KEY = "EXAMPLE-DEPLOYMENT-KEY";
process.env.MEMORY_LLM_BASE_URL = "https://example.invalid/deployment";

const { completeFindingCheck } = await import("../src/github-review/finding-check-llm.js");
const { registry } = await import("../src/infra/metrics.js");

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => new Response(JSON.stringify({ content: [{ type: "text", text: "the answer" }], usage: { input_tokens: 5, output_tokens: 6 } }), { status: 200 })) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

test("with DECISION_MODEL blank the call is made and no decision metric is touched", async () => {
  assert.equal(await completeFindingCheck({ system: "s", prompt: "p" }, new AbortController().signal, "u-alice"), "the answer");
  const values = (await registry.getSingleMetric("claw_decision_calls_total")?.get())?.values ?? [];
  assert.deepEqual(values.filter((v) => v.value > 0), []);
});
