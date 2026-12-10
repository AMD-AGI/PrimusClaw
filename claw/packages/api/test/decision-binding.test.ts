// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The decision runtime as this process builds it: configured by DECISION_MODEL and DECISION_LIVE, sent with the key and
 * base URL the other model calls use (`resolveKey`), and reporting to the registry /metrics serves.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.DECISION_MODEL = "decision-model";
process.env.DECISION_LIVE = "finding_check,finding_chek";
process.env.MEMORY_LLM_API_KEY = "EXAMPLE-DEPLOYMENT-KEY";
process.env.MEMORY_LLM_BASE_URL = "https://example.invalid/deployment";

const { envSettingProblems } = await import("../src/config.js");
const { cacheUserLlmKey } = await import("../src/llm/client.js");
const { decisions, decisionTarget } = await import("../src/llm/decision.js");
const { registry } = await import("../src/infra/metrics.js");

const realFetch = globalThis.fetch;
const sent: Array<{ url: string; authorization: string }> = [];
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  sent.push({ url: String(url), authorization: String((init?.headers as Record<string, string>).Authorization) });
  return new Response(JSON.stringify({ answers: { q: { type: "noul", noul: 0.7 } }, usage: { input_tokens: 5, output_tokens: 0 } }), { status: 200 });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const REQUEST = { state: "a state", questions: { q: { type: "noul", instructions: "Is it so?" } } } as const;

async function sample(metric: string, labels: Record<string, string>): Promise<number> {
  const values = (await registry.getSingleMetric(metric)?.get())?.values ?? [];
  const row = values.find((v) => Object.entries(labels).every(([k, want]) => v.labels[k] === want) && !("le" in v.labels));
  return row?.value ?? 0;
}

test("DECISION_LIVE names the live scenarios, the rest shadow, and a misspelt entry is reported at start-up", () => {
  assert.equal(decisions.mode("finding_check"), "live");
  assert.equal(decisions.mode("cite_check"), "shadow");
  assert.deepEqual(envSettingProblems().filter((p) => p.startsWith("DECISION_LIVE")), [
    "DECISION_LIVE entry 2 is not a decision scenario (cite_check, finding_check); left out",
  ]);
});

test("a call goes out with the user's cached key and base URL, or the deployment's for a system caller", async () => {
  cacheUserLlmKey("user-1", "EXAMPLE-USER-KEY", "https://example.invalid/user/v1");
  await decisions.ask("finding_check", decisionTarget("user-1"), REQUEST);
  await decisions.ask("finding_check", decisionTarget(null), REQUEST);
  await decisions.ask("finding_check", decisionTarget("a-user-with-no-cached-key"), REQUEST);
  assert.deepEqual(sent, [
    { url: "https://example.invalid/user/v1/systemone", authorization: "Bearer EXAMPLE-USER-KEY" },
    { url: "https://example.invalid/deployment/v1/systemone", authorization: "Bearer EXAMPLE-DEPLOYMENT-KEY" },
    { url: "https://example.invalid/deployment/v1/systemone", authorization: "Bearer EXAMPLE-DEPLOYMENT-KEY" },
  ]);
});

test("calls, time, tokens and shadow agreement reach the registry /metrics serves", async () => {
  const call = { scenario: "cite_check", model: "decision-model", path: "decision", outcome: "ok" };
  const before = await sample("claw_decision_calls_total", call);
  const tokensBefore = await sample("claw_decision_tokens_total", { scenario: "cite_check", path: "decision", kind: "input" });
  const agreeBefore = await sample("claw_decision_shadow_total", { scenario: "cite_check", agreement: "agree" });

  decisions.shadow("cite_check", decisionTarget(null), REQUEST, Promise.resolve(true), (decision) => decision.answers.q?.type === "noul");
  for (let turn = 0; turn < 100 && (await sample("claw_decision_shadow_total", { scenario: "cite_check", agreement: "agree" })) === agreeBefore; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  decisions.recordLegacy("cite_check", "legacy-model", { ms: 2000, inputTokens: 300, outputTokens: 20 });

  assert.equal(await sample("claw_decision_calls_total", call), before + 1);
  assert.equal(await sample("claw_decision_tokens_total", { scenario: "cite_check", path: "decision", kind: "input" }), tokensBefore + 5);
  assert.equal(await sample("claw_decision_shadow_total", { scenario: "cite_check", agreement: "agree" }), agreeBefore + 1);
  assert.equal(await sample("claw_decision_calls_total", { scenario: "cite_check", model: "legacy-model", path: "legacy", outcome: "ok" }), 1);
  assert.equal(await sample("claw_decision_tokens_total", { scenario: "cite_check", model: "legacy-model", path: "legacy", kind: "output" }), 20);
  assert.match(await registry.metrics(), /^claw_decision_duration_seconds_sum\{[^}]*path="legacy"[^}]*\} 2$/m);
});
