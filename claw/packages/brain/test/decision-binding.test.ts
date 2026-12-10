// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The decision runtime as Brain builds it: configured by DECISION_MODEL and DECISION_LIVE, sent with the run's own key and
 * base URL (the ones `ctx.anthropic` is built from, which may or may not end in `/v1`), and reporting to the registry
 * /metrics serves.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.DECISION_MODEL = "decision-model";
process.env.DECISION_LIVE = "cite_check,cite_chek";

const { envSettingProblems } = await import("../src/config.js");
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

test("DECISION_LIVE names the live scenarios, the rest shadow, and a misspelt entry is reported at start-up", () => {
  assert.equal(decisions.mode("cite_check"), "live");
  assert.equal(decisions.mode("finding_check"), "shadow");
  assert.deepEqual(envSettingProblems().filter((p) => p.startsWith("DECISION_LIVE")), [
    "DECISION_LIVE entry 2 is not a decision scenario (cite_check, finding_check); left out",
  ]);
});

test("a call goes out with the run's key, whether its base URL ends in /v1 or not", async () => {
  for (const apiUrl of ["https://example.invalid/gateway", "https://example.invalid/gateway/v1", "https://example.invalid/gateway/v1/"]) {
    await decisions.ask("cite_check", decisionTarget({ apiKey: "EXAMPLE-RUN-KEY", apiUrl }), REQUEST);
  }
  assert.deepEqual(sent, Array(3).fill({ url: "https://example.invalid/gateway/v1/systemone", authorization: "Bearer EXAMPLE-RUN-KEY" }));
});

test("a call and the existing path's judgement reach the registry /metrics serves", async () => {
  decisions.recordLegacy("cite_check", "legacy-model", { ms: 1500, inputTokens: 300, outputTokens: 20 });
  const text = await registry.metrics();
  assert.match(text, /^claw_decision_calls_total\{[^}]*scenario="cite_check"[^}]*model="decision-model"[^}]*path="decision"[^}]*outcome="ok"[^}]*\} 3$/m);
  assert.match(text, /^claw_decision_calls_total\{[^}]*model="legacy-model"[^}]*path="legacy"[^}]*\} 1$/m);
  assert.match(text, /^claw_decision_tokens_total\{[^}]*model="decision-model"[^}]*path="decision"[^}]*kind="input"[^}]*\} 15$/m);
});
