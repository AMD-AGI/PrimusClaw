// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { isPlainObject } from "../tool-input.js";
import { DecisionError, type DecisionAnswer, type DecisionQuestion, type DecisionRequest, type DecisionResult } from "./types.js";

/**
 * How far an answer's own numbers may disagree: the probabilities from summing to 1, a score from the mean level they give.
 * The gateway's two models agreed to 1e-15 on every answer measured, so this only absorbs rounding; a larger gap means the
 * answer is not about the question that was asked.
 */
const TOLERANCE = 0.01;

function bad(what: string): DecisionError {
  return new DecisionError("format", `the answer is malformed: ${what}`);
}

function objectOf(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw bad(`${what} is not an object`);
  return value;
}

function numberUpTo(value: unknown, what: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) throw bad(`${what} is not in [0, ${max}]`);
  return value;
}

/**
 * One probability for every option or level asked about and for nothing else, each in [0, 1], summing to 1. Built from
 * entries, since an option can be named `__proto__` and assigning to that key would replace the object's prototype.
 */
function probabilities(value: unknown, names: ReadonlySet<string>, what: string): Record<string, number> {
  const given = objectOf(value, `${what} probabilities`);
  const keys = Object.keys(given);
  if (keys.length !== names.size || !keys.every((key) => names.has(key))) throw bad(`${what} probabilities are not for the options asked`);
  const entries = keys.map((name) => [name, numberUpTo(given[name], `${what} probability`, 1)] as const);
  if (Math.abs(entries.reduce((sum, [, p]) => sum + p, 0) - 1) > TOLERANCE) throw bad(`${what} probabilities do not sum to 1`);
  return Object.fromEntries(entries);
}

function answerTo(question: DecisionQuestion, given: Record<string, unknown>, what: string): DecisionAnswer {
  if (given.type !== question.type) throw bad(`${what} is not of its question's type`);
  if (question.type === "noul") return { type: "noul", yes: numberUpTo(given.noul, what, 1) };
  if (question.type === "choice") {
    const options = new Set(Object.keys(question.criteria));
    const { choice } = given;
    if (typeof choice !== "string" || !options.has(choice)) throw bad(`${what} chose something that was not offered`);
    const p = probabilities(given.probabilities, options, what);
    if (Object.values(p).some((other) => other > p[choice])) throw bad(`${what} chose an option that is not the most probable`);
    return { type: "choice", choice, probabilities: p };
  }
  const levels = new Set(question.criteria.map((_, level) => String(level)));
  const p = probabilities(given.probabilities, levels, what);
  const score = numberUpTo(given.score, what, question.criteria.length - 1);
  const mean = Object.entries(p).reduce((sum, [level, probability]) => sum + Number(level) * probability, 0);
  if (Math.abs(score - mean) > TOLERANCE) throw bad(`${what} score is not the mean level of its probabilities`);
  return { type: "score", score, probabilities: p };
}

function tokens(usage: unknown, key: string): number {
  const n = isPlainObject(usage) ? usage[key] : undefined;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * The answers of a decision response, each checked against its question: present, of the question's type, a choice among
 * the options offered and the most probable of them, every option or level given a probability in [0, 1] and the
 * probabilities summing to 1, a score matching them. Anything else is a `format` failure, because an answer that cannot
 * be trusted is no answer. Questions are named by their position in the request, never by their id, which the caller
 * chose. Token counts are only reported, so a missing count is 0 rather than a failure.
 */
export function readDecisionResult(questions: DecisionRequest["questions"], body: unknown): DecisionResult {
  const root = objectOf(body, "the response");
  const given = objectOf(root.answers, "answers");
  const answers = Object.fromEntries(Object.entries(questions).map(([id, question], position) => {
    const what = `answer ${position + 1}`;
    if (!Object.hasOwn(given, id)) throw bad(`${what} is missing`);
    return [id, answerTo(question, objectOf(given[id], what), what)] as const;
  }));
  return { answers, inputTokens: tokens(root.usage, "input_tokens"), outputTokens: tokens(root.usage, "output_tokens") };
}
