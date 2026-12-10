// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A thin client of the System One request format (`POST <base>/systemone`) on the platform's LLM gateway, with the asker's
 * own key: one text (`state`) and typed questions, and an answer for each that is a probability, never text. What it
 * answers is for classifying a message; it is no gate, since the text can be a stranger's and nothing here resists what it
 * says. undefined for anything but a whole, well-formed answer in time: the caller reads the request another way.
 */

import { errorName, own, pyRstrip, type Clock, type Logger } from "@primusclaw/personal-agent";
import { z } from "zod";

import { systemClock } from "../system-clock.js";
import type { FetchLike } from "./api.js";

/**
 * Past this a decision model's answer is no answer. A placeholder, chosen to leave room above the sub-second answers
 * measured for the models in use; it is calibrated with the thresholds in `decision-reader.ts` (T5).
 */
export const DECISION_MS = 3_000;
/** How far a question's probabilities may sum from 1 and still be one distribution (the service rounds them). */
const SUM_TOLERANCE = 0.05;

export interface NoulQuestion {
  readonly type: "noul";
  readonly instructions: string;
}

/** `criteria` names each option and says what it is. */
export interface ChoiceQuestion {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
}

/** The questions by id, in the order they are asked. */
export type Questions = ReadonlyMap<string, NoulQuestion | ChoiceQuestion>;

/** The option a choice took and how probable it is. */
export interface Picked {
  readonly option: string;
  readonly p: number;
}

/** What was answered. Both read the least that a question could mean for an id that was never asked: no, and nothing. */
export interface Decided {
  /** The probability of yes. */
  yes(id: string): number;
  pick(id: string): Picked;
}

export type Outcome =
  "ok" | "timeout" | "unreachable" | "refused" | "rate_limited" | "upstream" | "rejected" | "malformed";

/** One call of a model that reads a request, for the log: the decision model's and, to compare, the model it stands in for. */
export interface CallStats {
  readonly source: "decision" | "model";
  readonly scenario: string;
  readonly model: string;
  /** The decision model's outcomes; the model that writes an answer is only "ok" or "failed". */
  readonly outcome: Outcome | "failed";
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The decision model's questions; 0 for the model that writes an answer. */
  readonly questions: number;
}

/** What a call took and cost: no text, no question, no key. */
export function logCall(logger: Logger, call: CallStats): void {
  logger.info("a model read a request", {
    source: call.source,
    scenario: call.scenario,
    model: call.model,
    outcome: call.outcome,
    latency_ms: Math.round(call.latencyMs),
    input_tokens: call.inputTokens,
    output_tokens: call.outputTokens,
    questions: call.questions,
  });
}

const answerShape = z
  .object({
    type: z.string(),
    noul: z.number().optional(),
    choice: z.string().optional(),
    probabilities: z.record(z.string(), z.number()).optional(),
  })
  .loose();
const responseShape = z
  .object({
    answers: z.record(z.string(), answerShape),
    usage: z
      .object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() })
      .loose()
      .optional()
      .catch(undefined),
  })
  .loose();
type Answers = z.infer<typeof responseShape>["answers"];

class Unusable extends Error {
  constructor(readonly outcome: Exclude<Outcome, "ok">) {
    super(outcome);
  }
}

const isProbability = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;

/** Why a status is no answer. */
function refusal(status: number): Exclude<Outcome, "ok"> {
  if (status === 401 || status === 403) return "refused";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "upstream" : "rejected";
}

function failure(error: unknown): Exclude<Outcome, "ok"> {
  if (error instanceof Unusable) return error.outcome;
  const name = errorName(error);
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return name === "SyntaxError" ? "malformed" : "unreachable";
}

/**
 * The option a choice took, held to the options asked about and to one distribution over exactly them: a probability for
 * each, none for anything else, summing to 1, with the option taken the most probable.
 */
function picked(answer: Answers[string], options: readonly string[]): Picked {
  const probabilities = answer.probabilities ?? {};
  const option = answer.choice ?? "";
  const p = own(probabilities, option);
  const all = options.map((o) => own(probabilities, o));
  const sum = all.reduce<number>((total, x) => total + (x ?? 0), 0);
  const only = Object.keys(probabilities).every((key) => options.includes(key));
  if (p === undefined || !options.includes(option) || !only || !all.every(isProbability))
    throw new Unusable("malformed");
  if (Math.abs(sum - 1) > SUM_TOLERANCE || all.some((x) => x > p)) throw new Unusable("malformed");
  return { option, p };
}

/** Every question answered as it was asked: its type, a probability, an option that was offered. */
function decided(answers: Answers, questions: Questions): Decided {
  const yes = new Map<string, number>();
  const chosen = new Map<string, Picked>();
  for (const [id, question] of questions) {
    const answer = own(answers, id);
    if (answer?.type !== question.type) throw new Unusable("malformed");
    if (question.type === "noul") {
      if (!isProbability(answer.noul)) throw new Unusable("malformed");
      yes.set(id, answer.noul);
    } else {
      chosen.set(id, picked(answer, Object.keys(question.criteria)));
    }
  }
  return { yes: (id) => yes.get(id) ?? 0, pick: (id) => chosen.get(id) ?? { option: "", p: 0 } };
}

export interface SystemOneOptions {
  /** The gateway's base, which `/systemone` follows (`.../llm-proxy/v1`). */
  readonly baseUrl: string;
  /** The decision model's name on the gateway. */
  readonly model: string;
  readonly logger: Logger;
  readonly fetch?: FetchLike;
  readonly clock?: Clock;
  readonly timeoutMs?: number;
}

export class SystemOneClient {
  private readonly url: string;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;

  constructor(private readonly options: SystemOneOptions) {
    this.url = `${pyRstrip(options.baseUrl, "/")}/systemone`;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.clock = options.clock ?? systemClock;
  }

  /** The answers to `questions` about `state`, or undefined when there are none to use; the call is logged either way. */
  async ask(key: string, scenario: string, state: string, questions: Questions): Promise<Decided | undefined> {
    const started = this.clock.monotonicMs();
    let outcome: Outcome = "ok";
    let inputTokens = 0;
    let outputTokens = 0;
    let answered: Decided | undefined;
    try {
      const body = await this.post(key, state, questions);
      inputTokens = body.usage?.input_tokens ?? 0;
      outputTokens = body.usage?.output_tokens ?? 0;
      answered = decided(body.answers, questions);
    } catch (error) {
      outcome = failure(error);
    }
    logCall(this.options.logger, {
      source: "decision",
      scenario,
      model: this.options.model,
      outcome,
      latencyMs: this.clock.monotonicMs() - started,
      inputTokens,
      outputTokens,
      questions: questions.size,
    });
    return answered;
  }

  private async post(key: string, state: string, questions: Questions): Promise<z.infer<typeof responseShape>> {
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: this.options.model, state, questions: Object.fromEntries(questions) }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? DECISION_MS),
    });
    if (response.status !== 200) throw new Unusable(refusal(response.status));
    const parsed = responseShape.safeParse(await response.json());
    if (!parsed.success) throw new Unusable("malformed");
    return parsed.data;
  }
}
