// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { DECISION_SCENARIOS, type DecisionMode, type DecisionScenario } from "./types.js";

/**
 * The two settings of the decision models, read the same way by the API and Brain.
 *
 *   DECISION_MODEL  the decision model's name at the LLM gateway. Blank (the default): every scenario is off: no request
 *                   is made and nothing is recorded.
 *   DECISION_LIVE   comma-separated scenarios whose decision is used (`cite_check`, `finding_check`). Every other scenario
 *                   is a shadow while DECISION_MODEL is set: asked beside the existing path, compared, never acted on.
 *                   Taking a scenario out of the list, or blanking DECISION_MODEL, is the rollback.
 *
 * Timeouts and thresholds are constants beside the code that uses them, set from measurements, not settings.
 */
export interface DecisionConfig {
  model: string;
  live: ReadonlySet<DecisionScenario>;
  /** What was left out, in the operator's terms: the process runs without it rather than refuse to start. */
  problems: string[];
}

const SCENARIOS: readonly string[] = DECISION_SCENARIOS;

function isScenario(name: string): name is DecisionScenario {
  return SCENARIOS.includes(name);
}

export function readDecisionConfig(env: Readonly<Record<string, string | undefined>> = process.env): DecisionConfig {
  const live = new Set<DecisionScenario>();
  const problems: string[] = [];
  for (const name of (env.DECISION_LIVE ?? "").split(",").map((n) => n.trim()).filter(Boolean)) {
    if (isScenario(name)) live.add(name);
    else problems.push(`DECISION_LIVE entry ${JSON.stringify(name.slice(0, 64))} is not a decision scenario; left out`);
  }
  return { model: (env.DECISION_MODEL ?? "").trim(), live, problems };
}

export function decisionMode(config: DecisionConfig, scenario: DecisionScenario): DecisionMode {
  if (!config.model) return "off";
  return config.live.has(scenario) ? "live" : "shadow";
}
