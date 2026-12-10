// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The finding check (finding-check.ts) made by a decision model instead of a language model: one request for the whole pull request,
 * whose state is what the language model reads (the author's description, the diff, the findings) and whose questions are two
 * choices per finding, a verdict (keep, or the reason to withdraw it) and a grade (would the author change the code for it). The
 * answer is read into the same {@link FindingCheckOutcome}, by the same rules ({@link applyFindingCheck}).
 *
 * A decision model does not resist prompt injection, and what it reads here (the description, the diff, the findings) can be written by
 * the pull request's author. So the check is built to be wrong only in the cautious direction:
 *  - it never decides a blocking finding: those are posted as written whatever it says, as with the language model;
 *  - a note is withdrawn only when the probability of its reason is at least that reason's threshold, and a doubtful one is kept;
 *  - when it would withdraw more than half of a pull request's findings the whole check is made again by the language model, since a
 *    check that rejects most of what it is shown is either not calibrated for this change or being told what to say.
 * What remains is that text written to steer it can withdraw some of the non-blocking notes of its own pull request, which blocks
 * nothing and is said in the result (`withdrawn_notes`).
 *
 * A pull request whose request does not fit the budget below is not cut down: a finding such as "the callers were not changed" has its
 * evidence in the files that would be cut, and a cut check can reject what a whole one would keep. Those pull requests are checked by the
 * language model instead, and so is one the endpoint refuses for its size after all (the size is estimated: the text of a pull request
 * can be denser in tokens than any estimate). Any other call that fails leaves the findings as written, as a failed check of the
 * language model does (the result says the check did not run).
 */

import { DecisionError, type DecisionQuestion, type DecisionRequest, type DecisionResult } from "@claw/utils";
import {
  applyFindingCheck, buildFindingCheckPrompt, checkDiff, unchangedOutcome,
  type Finding, type FindingCheckInput, type FindingCheckOutcome, type FindingVerdict, type Grade, type RejectReason, type WithdrawnFinding,
} from "./finding-check.js";

/**
 * The tokens a request may use, its state and its questions together. The decision models take 32768 tokens at most and refuse more,
 * so this leaves room for the difference between the estimate below and the count of the model's own tokenizer.
 */
const BUDGET_TOKENS = 28_000;

/**
 * How many ASCII characters one token is taken to be when a request is sized. Measured on the decision model's own count: 3.2 to 3.3 on
 * this repository's diffs, 2.8 on a sample of Go source. Taken at the low end, so that an estimate is high.
 */
const CHARS_PER_TOKEN = 2.8;

/**
 * A run of this many letters and digits is a hash, a key, an encoded blob or a long number, which that model counts at 1.1 to 1.4
 * characters a token for hex and base64 and 1.0 for digits: such a run is counted a token a character.
 */
const DENSE_RUN = /[A-Za-z0-9]{16,}/g;

/**
 * How long a call may take. The decision models answered in about a second for a request of the size the budget allows, and the slowest
 * of them in about ten seconds; the review waits for the answer only while the scenario is live.
 */
export const DECISION_FINDING_TIMEOUT_MS = 15_000;

/**
 * The probability a reason needs to withdraw a note, one per reason. Placed high on purpose: the probabilities of a decision model are
 * on a scale of its own, and until each threshold is set from the review-quality evaluation a doubtful finding is kept.
 */
const WITHDRAW_MIN: Readonly<Record<RejectReason, number>> = { wrong: 0.9, not_introduced: 0.9, no_failure: 0.9, duplicate: 0.9 };

/** The probability that the author would leave a finding, from which it is graded `unlikely` and a note is withdrawn; same basis as above. */
const UNLIKELY_MIN = 0.9;

const REJECT_REASONS = Object.keys(WITHDRAW_MIN) as RejectReason[];

/**
 * The analysis of a verdict, by what the finding was withdrawn or doubted for. A decision model writes no analysis, and the result
 * shows this field to the reviewer as the reason (`why`): so it says which reason, and that a decision model gave it.
 */
const ANALYSIS: Readonly<Record<RejectReason | "not_worth_noting" | "secondary", string>> = {
  wrong: "A decision model judged that the change contradicts the central claim of this finding.",
  not_introduced: "A decision model judged that the problem was already there before this change.",
  no_failure: "A decision model judged that this finding names no wrong outcome.",
  duplicate: "A decision model judged that this finding repeats an earlier one.",
  not_worth_noting: "A decision model judged that the author is unlikely to change the code because of this finding.",
  secondary: "A decision model judged that the author would only probably change the code because of this finding.",
};

/** The question ids, built from the id of the finding drawn for this call, so that text written in advance cannot name one. */
const verdictKey = (id: string): string => `verdict_${id}`;
const gradeKey = (id: string): string => `grade_${id}`;

/** One finding's two questions. Every option has a description: the gateway refuses a choice without one. */
function questionsOf(id: string): Array<[string, DecisionQuestion]> {
  return [
    [verdictKey(id), {
      type: "choice",
      instructions: `Judge finding ${id} in <findings>. It comes from a code review of the change in <change>, whose author's description is in <intent>. `
        + "The reviewer could read the whole repository; only the change is shown here. Choose the one option that holds for this finding.",
      criteria: {
        keep: "It cannot be disproved from the change. It names a wrong outcome of code this change adds or alters, even if the case is rare or the cited line is slightly off.",
        wrong: "The change contradicts the finding's central claim: the guard it says is missing is there, the value is not what it says, or the path it describes cannot be reached.",
        not_introduced: "The problem is in code this change does not add or alter, and the change does not make it reachable or worse. It was already there.",
        no_failure: "The finding names no wrong outcome: it asks whether something was intended, or says to consider something without saying what goes wrong.",
        duplicate: "It says the same as an earlier finding in the list.",
      },
    }],
    [gradeKey(id), {
      type: "choice",
      instructions: `Would the author of this change, on reading finding ${id} in <findings>, change the code in this pull request because of it?`,
      criteria: {
        fix: "Yes: it is a defect in what the change sets out to do, or it breaks something that worked.",
        likely: "Probably: it is a real but secondary case.",
        unlikely: "Unlikely: it is true, but most authors would leave it. An edge case nothing produces today, a cost nobody pays yet, or a tidy-up.",
      },
    }],
  ];
}

/** The probabilities of a choice's options, or null when the answer is not that of a choice. */
function choiceOf(answers: DecisionResult["answers"], key: string): Readonly<Record<string, number>> | null {
  const answer = answers[key];
  return answer?.type === "choice" ? answer.probabilities : null;
}

/** The reason to withdraw that the answer gives, the most probable among those at or above their threshold. */
function reasonOf(verdict: Readonly<Record<string, number>>): RejectReason | undefined {
  const sure = REJECT_REASONS.filter((reason) => (verdict[reason] ?? 0) >= WITHDRAW_MIN[reason]);
  return sure.sort((a, b) => (verdict[b] ?? 0) - (verdict[a] ?? 0))[0];
}

/** `unlikely` only when the answer is sure of it; of the other two the likelier, so that a doubtful finding is graded as one to act on. */
function gradeOf(grade: Readonly<Record<string, number>>): Grade {
  if ((grade.unlikely ?? 0) >= UNLIKELY_MIN) return "unlikely";
  return (grade.fix ?? 0) >= (grade.likely ?? 0) ? "fix" : "likely";
}

/** What the answers say of one finding, in the terms the language model's answer is read in; null when they say nothing of it. */
function verdictOf(answers: DecisionResult["answers"], id: string): FindingVerdict | null {
  const verdict = choiceOf(answers, verdictKey(id));
  const grade = choiceOf(answers, gradeKey(id));
  if (!verdict || !grade) return null;
  const reason = reasonOf(verdict);
  if (reason) return { verdict: "reject", reason, analysis: ANALYSIS[reason] };
  const graded = gradeOf(grade);
  return { verdict: "keep", grade: graded, analysis: graded === "unlikely" ? ANALYSIS.not_worth_noting : graded === "likely" ? ANALYSIS.secondary : "" };
}

/** What a request to the decision model is, and what its answer means for the findings it was made for. */
export interface DecisionFindingCheck {
  request: DecisionRequest;
  /** The outcome the answers give. Never withdraws a blocking finding. */
  read(result: DecisionResult): FindingCheckOutcome;
}

/**
 * The tokens of a request, estimated from its text (see {@link CHARS_PER_TOKEN} and {@link DENSE_RUN}). A character outside ASCII is
 * counted as a whole token: Chinese text measured at about 0.6 of one, so a change in it is sized high too.
 */
function estimatedTokens(state: string, questions: Record<string, DecisionQuestion>): number {
  let ascii = 0;
  let wide = 0;
  let dense = 0;
  for (const text of [state, JSON.stringify(questions)]) {
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) < 0x80) ascii++;
      else wide++;
    }
    for (const run of text.matchAll(DENSE_RUN)) dense += run[0].length;
  }
  return Math.ceil((ascii - dense) / CHARS_PER_TOKEN) + dense + wide;
}

/**
 * The request for these findings, or null when the whole change with its findings does not fit the budget: it is never cut down.
 * `salt` fixes the finding ids for a test; a call draws its own.
 */
export function planDecisionFindingCheck(input: FindingCheckInput, salt?: string): DecisionFindingCheck | null {
  // A change past the cap on the diff the language model reads is past this budget too (the cap is the larger), and the prompt would
  // then be a cut one that looks small.
  if (checkDiff(input.files).left.size > 0) return null;
  const { prompt, ids } = buildFindingCheckPrompt(input, salt);
  const questions: Record<string, DecisionQuestion> = Object.fromEntries(ids.flatMap(questionsOf));
  if (estimatedTokens(prompt, questions) > BUDGET_TOKENS) return null;
  return {
    request: { state: prompt, questions },
    read(result) {
      const verdicts = new Map<string, FindingVerdict>();
      for (const id of ids) {
        const verdict = verdictOf(result.answers, id);
        if (verdict) verdicts.set(id, verdict);
      }
      return { ran: true, ...applyFindingCheck(input.findings, ids, verdicts) };
    },
  };
}

/** Why the decision model's check is left to the language model: it would withdraw most of the findings, or the endpoint refused its size. */
export type DecisionFallback = "mostly_withdrawn" | "too_large";

/**
 * The statuses of a request the endpoint refuses for its size: 413, and 422 from the decision models for one far past their limit. Whatever
 * else an endpoint could not process under a 422, the language model can.
 */
const TOO_LARGE_STATUSES: ReadonlySet<number | undefined> = new Set([413, 422]);

/**
 * Runs the check: the outcome; the findings as written when the call failed (the check did not run, and `error` names the failure); or the
 * reason the language model has to make the check instead (see {@link DecisionFallback}). Never throws.
 */
export async function runDecisionFindingCheck(
  plan: DecisionFindingCheck, findings: Finding[], ask: (request: DecisionRequest) => Promise<DecisionResult>,
): Promise<FindingCheckOutcome | DecisionFallback> {
  try {
    const outcome = plan.read(await ask(plan.request));
    return outcome.withdrawn.length * 2 > findings.length ? "mostly_withdrawn" : outcome;
  } catch (err) {
    if (err instanceof DecisionError && err.reason === "upstream" && TOO_LARGE_STATUSES.has(err.status)) return "too_large";
    return unchangedOutcome(findings, err instanceof DecisionError ? `decision_${err.reason}` : "decision_error");
  }
}

const place = (f: Pick<WithdrawnFinding, "path" | "line">): string => `${f.path}:${f.line ?? ""}`;

/** Whether two outcomes post the same review: the same notes kept and the same blocking findings doubted, whatever the reasons given. */
export function sameFindingOutcome(a: FindingCheckOutcome, b: FindingCheckOutcome): boolean {
  const doubted = (o: FindingCheckOutcome): string => o.doubted.map(place).sort().join("\n");
  return a.nonBlocking.length === b.nonBlocking.length && a.nonBlocking.every((f, i) => f === b.nonBlocking[i]) && doubted(a) === doubted(b);
}
