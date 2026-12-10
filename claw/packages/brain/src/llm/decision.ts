// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import pino from "pino";
import { DecisionRuntime, type DecisionTarget } from "@claw/utils";
import { DECISION_CONFIG } from "../config.js";
import { metrics } from "../infra/metrics.js";

/** This process's decision models: off while DECISION_MODEL is blank, shadow or live per scenario otherwise. */
export const decisions = new DecisionRuntime({
  config: DECISION_CONFIG,
  metrics: metrics.decision,
  logger: pino({ name: "decision" }),
});

/**
 * The key and base URL of this run's own model calls: what `ctx.anthropic` is built from, so a decision call needs no
 * credential of its own. The base may or may not end in `/v1`.
 */
export function decisionTarget(run: { apiKey: string; apiUrl: string }): DecisionTarget {
  return { apiKey: run.apiKey, baseUrl: run.apiUrl };
}
