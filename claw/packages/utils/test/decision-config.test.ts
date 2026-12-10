// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * DECISION_MODEL and DECISION_LIVE decide, per scenario, whether anything is asked at all (`off`), asked and only compared
 * (`shadow`) or acted on (`live`). Blank means off, whatever else is set: that is what keeps a deployment that never
 * configured this exactly as it was.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { decisionMode, readDecisionConfig } from "../src/decision/config.js";
import { DECISION_SCENARIOS } from "../src/decision/types.js";

const modes = (env: Record<string, string | undefined>) =>
  Object.fromEntries(DECISION_SCENARIOS.map((s) => [s, decisionMode(readDecisionConfig(env), s)]));

test("with no model every scenario is off, whatever DECISION_LIVE says", () => {
  const off = { cite_check: "off", finding_check: "off" };
  assert.deepEqual(modes({}), off);
  assert.deepEqual(modes({ DECISION_MODEL: "", DECISION_LIVE: "cite_check,finding_check" }), off);
  assert.deepEqual(modes({ DECISION_MODEL: "   ", DECISION_LIVE: "cite_check" }), off);
});

test("with a model every scenario shadows until it is named live", () => {
  assert.deepEqual(modes({ DECISION_MODEL: "decision-model" }), { cite_check: "shadow", finding_check: "shadow" });
  assert.deepEqual(modes({ DECISION_MODEL: "decision-model", DECISION_LIVE: "" }), { cite_check: "shadow", finding_check: "shadow" });
  assert.deepEqual(
    modes({ DECISION_MODEL: "decision-model", DECISION_LIVE: " finding_check , " }),
    { cite_check: "shadow", finding_check: "live" },
  );
  assert.deepEqual(
    modes({ DECISION_MODEL: "decision-model", DECISION_LIVE: "cite_check,finding_check" }),
    { cite_check: "live", finding_check: "live" },
  );
});

test("the model name is the trimmed setting", () => {
  assert.equal(readDecisionConfig({ DECISION_MODEL: "  decision-model " }).model, "decision-model");
});

test("an entry that names no scenario is left out and reported without being echoed, and never makes another scenario live", () => {
  const config = readDecisionConfig({ DECISION_MODEL: "decision-model", DECISION_LIVE: "cite_chek,Finding_Check,finding_check" });
  assert.deepEqual([...config.live], ["finding_check"]);
  assert.deepEqual(config.problems, [
    "DECISION_LIVE entry 1 is not a decision scenario (cite_check, finding_check); left out",
    "DECISION_LIVE entry 2 is not a decision scenario (cite_check, finding_check); left out",
  ]);
  const secret = readDecisionConfig({ DECISION_LIVE: "EXAMPLE-KEY-NOT-A-SCENARIO" });
  assert.ok(!JSON.stringify(secret.problems).includes("EXAMPLE-KEY"));
  assert.deepEqual(readDecisionConfig({ DECISION_MODEL: "decision-model" }).problems, []);
});
