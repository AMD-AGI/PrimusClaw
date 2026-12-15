// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Decision models: a request is a state and a few typed questions, an answer is a probability per option and no text.
 * The wire format is System One's (`/v1/systemone`); the endpoint's own documentation is the reference for it.
 *
 * Never a security gate. A decision model does not resist prompt injection, and the state is often text a stranger wrote
 * (a pull request, a web page, a chat message). Use it only where a wrong answer makes the result more cautious or the
 * caller has a fallback it takes on any failure.
 */

/**
 * The places that can ask a decision model. A closed set, so that a metric label cannot grow with the callers and a
 * misspelt `DECISION_LIVE` entry is found rather than silently ignored.
 */
export const DECISION_SCENARIOS = ["cite_check", "finding_check"] as const;
export type DecisionScenario = (typeof DECISION_SCENARIOS)[number];

/** `off`: nothing is asked. `shadow`: asked beside the existing path, only compared. `live`: the answer is used. */
export type DecisionMode = "off" | "shadow" | "live";

/**
 * The gateway refuses a choice whose option has no description, so a description is required, and refuses `criteria` on a
 * yes/no question, so what yes and no mean goes in its instructions.
 */
export type DecisionQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions?: string; criteria: Readonly<Record<string, string>> }
  | { type: "score"; instructions?: string; criteria: readonly string[] };

export interface DecisionRequest {
  /** What the questions are about: text, or JSON the model reads as text. */
  state: string | Readonly<Record<string, unknown>> | readonly unknown[];
  /** Keyed by an id the caller chooses; the id names the answer. */
  questions: Readonly<Record<string, DecisionQuestion>>;
}

/**
 * One answer, by the type of its question. `yes` is the probability of yes. A choice's probabilities are keyed by option,
 * a score's by level index (`"0"` is the lowest); `score` is their weighted mean level.
 */
export type DecisionAnswer =
  | { type: "noul"; yes: number }
  | { type: "choice"; choice: string; probabilities: Readonly<Record<string, number>> }
  | { type: "score"; score: number; probabilities: Readonly<Record<string, number>> };

export interface DecisionResult {
  /** One answer for every question asked, checked against it. */
  answers: Readonly<Record<string, DecisionAnswer>>;
  inputTokens: number;
  outputTokens: number;
}

/** Where a call failed. `auth` includes having no credentials to send. */
export type DecisionFailureReason = "timeout" | "auth" | "rate_limit" | "upstream" | "format";

/** A call that gave no usable answer. The message never carries the state, a question or anything the upstream said. */
export class DecisionError extends Error {
  readonly reason: DecisionFailureReason;
  readonly status?: number;

  constructor(reason: DecisionFailureReason, message: string, status?: number) {
    super(message);
    this.name = "DecisionError";
    Object.setPrototypeOf(this, new.target.prototype);
    this.reason = reason;
    this.status = status;
  }
}

/** The endpoint and the key one call is made with: the caller's own, as its other model calls use. */
export interface DecisionTarget {
  baseUrl: string;
  apiKey: string;
}
