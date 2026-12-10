// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The runtime around the client: the off switch, what a call reports, and the shadow, which must never make the path it
 * shadows wait. The metrics and the logger here are recorders, so every field that leaves the runtime is asserted.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readDecisionConfig } from "../src/decision/config.js";
import { DECISION_TIMEOUT_MS } from "../src/decision/client.js";
import { DecisionRuntime, type DecisionCallRecord } from "../src/decision/runtime.js";
import { DecisionError, type DecisionRequest } from "../src/decision/types.js";
import { REQUEST, TARGET, goodBody, hangsUntilAborted, json, scripted, until } from "./decision-fake.js";

const SHADOW = { DECISION_MODEL: "decision-model" };
const LIVE = { DECISION_MODEL: "decision-model", DECISION_LIVE: "cite_check" };

function harness(env: Record<string, string>, fetch: typeof globalThis.fetch) {
  const calls: DecisionCallRecord[] = [];
  const compared: Array<[string, string, boolean]> = [];
  const logs: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
  const runtime = new DecisionRuntime({
    config: readDecisionConfig(env),
    metrics: { onCall: (c) => calls.push(c), onShadowCompared: (s, m, agreed) => compared.push([s, m, agreed]) },
    logger: {
      info: (fields, message) => logs.push({ level: "info", fields, message }),
      warn: (fields, message) => logs.push({ level: "warn", fields, message }),
    },
    fetch,
  });
  return { runtime, calls, compared, logs };
}

/** Whether the decision is yes, and the existing path said yes: the shape of a verdict both sides can reach. */
const agrees = (decision: { answers: Record<string, { type: string; yes?: number }> }, legacy: boolean): boolean =>
  ((decision.answers.merge?.yes ?? 0) > 0.5) === legacy;

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
}

for (const env of [{}, { DECISION_LIVE: "cite_check,finding_check" }, { DECISION_MODEL: " " }]) {
  test(`with no model (${JSON.stringify(env)}) nothing is ever sent, reported or logged`, async () => {
    const fake = scripted(() => json(200, goodBody()));
    const { runtime, calls, compared, logs } = harness(env, fake.fetch);
    assert.equal(runtime.mode("cite_check"), "off");
    await assert.rejects(runtime.ask("cite_check", TARGET, REQUEST), (e: unknown) => e instanceof Error && !(e instanceof DecisionError));
    runtime.shadow("cite_check", TARGET, REQUEST, Promise.resolve(true), agrees);
    runtime.recordLegacy("cite_check", "legacy-model", { ms: 500, inputTokens: 10, outputTokens: 1 });
    await settle();
    assert.deepEqual([fake.calls.length, calls, compared, logs], [0, [], [], []]);
  });
}

test("a call reports its model, time, tokens and outcome to the metrics and the log", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const fake = scripted(() => { t.mock.timers.tick(250); return json(200, goodBody()); });
  const { runtime, calls, logs } = harness(LIVE, fake.fetch);
  const result = await runtime.ask("cite_check", TARGET, REQUEST);
  assert.equal(result.inputTokens, 120);
  assert.deepEqual(calls, [{
    scenario: "cite_check", model: "decision-model", path: "decision", outcome: "ok", seconds: 0.25, inputTokens: 120, outputTokens: 3,
  }]);
  assert.deepEqual(logs, [{
    level: "info", message: "decision.call",
    fields: { scenario: "cite_check", model: "decision-model", ms: 250, outcome: "ok", input_tokens: 120, output_tokens: 3, questions: 3 },
  }]);
});

test("every failure is reported with its reason, and the same error reaches the caller", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const steps: Array<[string, () => Response | Promise<Response>, number | undefined]> = [
    ["auth", () => json(401, {}), 401],
    ["rate_limit", () => json(429, {}), 429],
    ["upstream", () => json(500, {}), 500],
    ["format", () => json(200, { answers: {} }), undefined],
  ];
  for (const [reason, step, status] of steps) {
    const { runtime, calls, logs } = harness(LIVE, scripted(step).fetch);
    const err = await runtime.ask("cite_check", TARGET, REQUEST).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof DecisionError && err.reason === reason, reason);
    assert.deepEqual(calls.map((c) => [c.path, c.outcome, c.inputTokens, c.outputTokens]), [["decision", reason, 0, 0]]);
    assert.deepEqual([logs[0]?.level, logs[0]?.message, logs[0]?.fields.outcome, logs[0]?.fields.status], ["warn", "decision.call_failed", reason, status]);
  }
  const { runtime, calls } = harness(LIVE, scripted(hangsUntilAborted).fetch);
  const pending = runtime.ask("cite_check", TARGET, REQUEST).then(() => null, (e: unknown) => e);
  t.mock.timers.tick(DECISION_TIMEOUT_MS);
  assert.ok((await pending) instanceof DecisionError);
  assert.deepEqual(calls.map((c) => c.outcome), ["timeout"]);
});

test("the log carries no state, no question text, no answer and no key", async () => {
  const state = "STATE-TEXT-FROM-A-STRANGER";
  const request: DecisionRequest = { state, questions: { q1: { type: "noul", instructions: "QUESTION-TEXT-FROM-A-STRANGER" } } };
  const ok = { answers: { q1: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 7, output_tokens: 0 } };
  for (const step of [() => json(200, ok), () => json(422, { detail: [{ input: state }] }), () => json(200, `{"answers": "${state}"`)]) {
    const { runtime, logs } = harness(LIVE, scripted(step).fetch);
    await runtime.ask("cite_check", TARGET, request).catch(() => undefined);
    assert.equal(logs.length, 1);
    const text = JSON.stringify(logs);
    for (const secret of [state, "QUESTION-TEXT-FROM-A-STRANGER", TARGET.apiKey, "0.5"]) assert.ok(!text.includes(secret), secret);
    assert.deepEqual(
      Object.keys(logs[0]?.fields ?? {}).filter((k) => k !== "status").sort(),
      ["input_tokens", "model", "ms", "outcome", "output_tokens", "questions", "scenario"],
    );
  }
});

test("a scenario that is live is not shadowed", async () => {
  const fake = scripted(() => json(200, goodBody()));
  const { runtime, calls } = harness(LIVE, fake.fetch);
  runtime.shadow("cite_check", TARGET, REQUEST, Promise.resolve(true), agrees);
  await settle();
  assert.deepEqual([fake.calls.length, calls], [0, []]);
});

test("a shadow counts agreement and disagreement once both paths have answered", async () => {
  for (const [legacy, expected] of [[true, true], [false, false]] as const) {
    const fake = scripted(() => json(200, goodBody()));
    const { runtime, calls, compared } = harness(SHADOW, fake.fetch);
    runtime.shadow("finding_check", TARGET, REQUEST, Promise.resolve(legacy), agrees);
    await until(() => compared.length === 1);
    assert.deepEqual(compared, [["finding_check", "decision-model", expected]]);
    assert.deepEqual(calls.map((c) => [c.scenario, c.path, c.outcome]), [["finding_check", "decision", "ok"]]);
  }
});

test("a shadow that fails, or whose existing path fails, counts no agreement and rejects nothing", async () => {
  const failed = harness(SHADOW, scripted(() => json(401, {})).fetch);
  failed.runtime.shadow("cite_check", TARGET, REQUEST, Promise.resolve(true), agrees);
  await until(() => failed.calls.length === 1);
  await settle();
  assert.deepEqual([failed.calls[0]?.outcome, failed.compared], ["auth", []]);

  const existing = Promise.reject(new Error("the existing path failed"));
  const rejected = harness(SHADOW, scripted(() => json(200, goodBody())).fetch);
  rejected.runtime.shadow("cite_check", TARGET, REQUEST, existing, agrees);
  await assert.rejects(existing, /the existing path failed/);
  await until(() => rejected.calls.length === 1);
  await settle();
  assert.deepEqual([rejected.calls[0]?.outcome, rejected.compared], ["ok", []]);
});

test("a comparison that throws is logged and goes no further", async () => {
  const { runtime, compared, logs } = harness(SHADOW, scripted(() => json(200, goodBody())).fetch);
  runtime.shadow("cite_check", TARGET, REQUEST, Promise.resolve(true), () => { throw new Error("boom"); });
  await until(() => logs.some((l) => l.message === "decision.shadow_compare_failed"));
  assert.deepEqual(compared, []);
});

/** How many turns of the event loop pass before `promise` settles. */
async function turnsToSettle(promise: Promise<unknown>): Promise<number> {
  let settled = false;
  void promise.then(() => { settled = true; });
  let turns = 0;
  while (!settled && turns < 50) { turns++; await new Promise((resolve) => setImmediate(resolve)); }
  return turns;
}

test("a shadow call that never answers leaves the main path's latency unchanged", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const neverAnswers = (() => new Promise<Response>(() => undefined)) as typeof fetch;
  const { runtime, calls } = harness(SHADOW, neverAnswers);
  const mainPath = (shadowed: boolean): Promise<string> => {
    const existing = Promise.resolve("verdict");
    if (shadowed) assert.equal(runtime.shadow("cite_check", TARGET, REQUEST, existing, () => true), undefined, "nothing for the caller to await");
    return existing;
  };
  const alone = await turnsToSettle(mainPath(false));
  const shadowed = await turnsToSettle(mainPath(true));
  assert.equal(shadowed, alone, "the main path settles in as many turns with a hung shadow as without one");
  assert.equal(await mainPath(true), "verdict");
  assert.deepEqual(calls, [], "and the shadow call really is still pending");
});

test("a shadow that hangs ends at its own deadline, in the metrics only", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = scripted(hangsUntilAborted);
  const { runtime, calls, compared } = harness(SHADOW, fake.fetch);
  runtime.shadow("cite_check", TARGET, REQUEST, Promise.resolve(true), agrees, { timeoutMs: 400 });
  t.mock.timers.tick(400);
  await until(() => calls.length === 1);
  assert.deepEqual([calls[0]?.outcome, calls[0]?.path, compared], ["timeout", "decision", []]);
});

test("the existing path's time and tokens are recorded on the decision calls' dimensions", () => {
  const { runtime, calls } = harness(SHADOW, scripted().fetch);
  runtime.recordLegacy("finding_check", "legacy-model", { ms: 1500, inputTokens: 900, outputTokens: 40 });
  runtime.recordLegacy("finding_check", "legacy-model", { ms: Number.NaN, inputTokens: -5, outputTokens: Number.POSITIVE_INFINITY });
  runtime.recordLegacy("finding_check", "legacy-model", { ms: 20 });
  assert.deepEqual(calls, [
    { scenario: "finding_check", model: "legacy-model", path: "legacy", outcome: "ok", seconds: 1.5, inputTokens: 900, outputTokens: 40 },
    { scenario: "finding_check", model: "legacy-model", path: "legacy", outcome: "ok", seconds: 0, inputTokens: 0, outputTokens: 0 },
    { scenario: "finding_check", model: "legacy-model", path: "legacy", outcome: "ok", seconds: 0.02, inputTokens: 0, outputTokens: 0 },
  ]);
});

test("the existing path's model name is a bounded label: shortened, and at most 8 different ones before `other`", () => {
  const { runtime, calls } = harness(SHADOW, scripted().fetch);
  for (let n = 1; n <= 9; n++) runtime.recordLegacy("cite_check", `legacy-model-${n}`, { ms: 10 });
  runtime.recordLegacy("cite_check", "legacy-model-3", { ms: 10 });
  runtime.recordLegacy("cite_check", "x".repeat(100), { ms: 10 });
  assert.deepEqual(
    calls.map((c) => c.model),
    [..."12345678".split("").map((n) => `legacy-model-${n}`), "other", "legacy-model-3", "other"],
    "a name already seen keeps its own series after the limit, a new one past it is other",
  );
  const { runtime: fresh, calls: freshCalls } = harness(SHADOW, scripted().fetch);
  fresh.recordLegacy("cite_check", "x".repeat(100), { ms: 10 });
  assert.equal(freshCalls[0]?.model, "x".repeat(64));
});
