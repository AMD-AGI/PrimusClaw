// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { isPlainObject } from "../tool-input.js";
import { DecisionError, type DecisionAnswer, type DecisionQuestion, type DecisionRequest, type DecisionResult } from "./types.js";

/**
 * How far from 1 the probabilities of one answer may sum. The gateway's two models returned 1.000000 on every answer
 * measured, so this only absorbs rounding; a larger gap means the answer is not about the question that was asked.
 */
const PROBABILITY_SUM_TOLERANCE = 0.01;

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

/** One probability per option or level, each in [0, 1], summing to 1. A key that is not a name asked about is refused. */
function probabilities(value: unknown, names: ReadonlySet<string>, what: string): Record<string, number> {
  const given = objectOf(value, `${what} probabilities`);
  const out: Record<string, number> = {};
  let sum = 0;
  for (const [name, p] of Object.entries(given)) {
    if (!names.has(name)) throw bad(`${what} has a probability for something that was not asked`);
    out[name] = numberUpTo(p, `${what} probability`, 1);
    sum += out[name];
  }
  if (Math.abs(sum - 1) > PROBABILITY_SUM_TOLERANCE) throw bad(`${what} probabilities do not sum to 1`);
  return out;
}

function answerTo(question: DecisionQuestion, given: Record<string, unknown>, what: string): DecisionAnswer {
  if (question.type === "noul") return { type: "noul", yes: numberUpTo(given.noul, what, 1) };
  if (question.type === "choice") {
    const options = new Set(Object.keys(question.criteria));
    const { choice } = given;
    if (typeof choice !== "string" || !options.has(choice)) throw bad(`${what} chose something that was not offered`);
    return { type: "choice", choice, probabilities: probabilities(given.probabilities, options, what) };
  }
  const levels = new Set(question.criteria.map((_, level) => String(level)));
  return {
    type: "score",
    score: numberUpTo(given.score, what, question.criteria.length - 1),
    probabilities: probabilities(given.probabilities, levels, what),
  };
}

function tokens(usage: unknown, key: string): number {
  const n = isPlainObject(usage) ? usage[key] : undefined;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * The answers of a decision response, each checked against its question: present, of the question's type, a choice among
 * the options offered, every probability in [0, 1] and summing to 1. Anything else is a `format` failure, because an answer
 * that cannot be trusted is no answer. Token counts are only reported, so a missing count is 0 rather than a failure.
 */
export function readDecisionResult(questions: DecisionRequest["questions"], body: unknown): DecisionResult {
  const root = objectOf(body, "the response");
  const given = objectOf(root.answers, "answers");
  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    const what = `answer ${id}`;
    if (!Object.hasOwn(given, id)) throw bad(`${what} is missing`);
    answers[id] = answerTo(question, objectOf(given[id], what), what);
  }
  return { answers, inputTokens: tokens(root.usage, "input_tokens"), outputTokens: tokens(root.usage, "output_tokens") };
}
