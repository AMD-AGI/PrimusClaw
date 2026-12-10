// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import pino from "pino";
import { DecisionRuntime, type DecisionTarget } from "@claw/utils";
import { DECISION_CONFIG } from "../config.js";
import { metrics } from "../infra/metrics.js";
import { resolveKey } from "./client.js";

/** This process's decision models: off while DECISION_MODEL is blank, shadow or live per scenario otherwise. */
export const decisions = new DecisionRuntime({
  config: DECISION_CONFIG,
  metrics: metrics.decision,
  logger: pino({ name: "decision" }),
});

/**
 * The key and base URL a decision call goes out with: the user's cached key, or the deployment's, as every other model
 * call of this package takes them (`resolveKey`). `null` is a system-level caller.
 */
export function decisionTarget(userId: string | null): DecisionTarget {
  const { apiKey, baseUrl } = resolveKey(userId);
  return { apiKey, baseUrl };
}
