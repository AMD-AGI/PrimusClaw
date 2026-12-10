// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a review request, a 1:1 message about the confirmation setting and an answer to what waits are, read by classifying
 * them with a decision model (`system-one.ts`: yes and choice questions, a probability for each answer) instead of asking
 * a model to write JSON. The reading it gives is the one the model's JSON would be (`intent-check.ts` holds it to the
 * message just the same). What the message spells out is found by the code: the pull requests by its patterns, the people
 * it mentions or writes (`RequestFacts.people`), the model (`RequestFacts.model`); the decision model only says which pull
 * request the request is about, who of the one person found reviews, and whether a review and a merge are asked for.
 *
 * Each reading is in one of two states (PA_DECISION_LIVE): live, where the decision model's reading is used and the
 * model that writes JSON is asked only when it gives none (a failure, or a probability too near the middle to trust); or
 * shadow, where that model reads as before and the decision model is asked beside it, off the person's path, for a count of
 * how often the two agree. The decision model sees a message that can be a stranger's and resists nothing it says, so
 * every threshold falls on the side that does less: a merge needs a higher probability than a review, and a reading it
 * cannot trust is left to the other model.
 */

import {
  MARK_CLOSE,
  MARK_OPEN,
  displayName,
  errorName,
  flat,
  own,
  personOf,
  pullKey,
  pullsIn,
  pullsWritten,
  pyStrip,
  unique,
  type Clock,
  type DecisionScenario,
  type GithubReviewSettings,
  type IntentReader,
  type ListedMention,
  type ListedPerson,
  type Logger,
  type PullKey,
  type RequestFacts,
} from "@primusclaw/personal-agent";

import type { FetchLike } from "./api.js";
import { GatewayIntentReader } from "./intent-reader.js";
import {
  logCall,
  SystemOneClient,
  type CallStats,
  type ChoiceQuestion,
  type Decided,
  type NoulQuestion,
  type Questions,
} from "./system-one.js";

/*
 * The thresholds are placeholders, chosen to be conservative: the models' probabilities have a scale of their own, so none
 * is taken from elsewhere. They are calibrated in T5, the evaluation step of the decision-model rollout, on labelled
 * messages of our own, before any reading is made live.
 */
/** At or above this probability a message asks for a review; at or below `REVIEW_NO` it does not; between, the other model reads it. */
const REVIEW_YES = 0.9;
const REVIEW_NO = 0.1;
/** At or above this a message explicitly asks to merge too. Below it, whatever it is, the request is a review only. */
const MERGE_YES = 0.97;
/** The least probability the reviewer chosen may have. */
const REVIEWER_MIN = 0.8;
/** A pull request the message names is one the request is about at or above this probability, and is not at or below `PULL_NO`. */
const PULL_YES = 0.9;
const PULL_NO = 0.1;
/** More pull requests than this are left to the other model, which reads them as it always has. */
const MAX_PULLS = 10;
/** The least probability the setting chosen may have. */
const MODE_MIN = 0.8;
/** An answer makes the rules read a message loosely, so it needs more than the other side does. */
const ANSWER_YES = 0.95;
const ANSWER_NO = 0.05;

type Reading = Record<string, unknown>;
type Decide = () => Promise<Reading | undefined>;

const NONE = "none";
const optionOf = (index: number): string => `person_${String(index + 1)}`;
const pullIdOf = (index: number): string => `pull_${String(index + 1)}`;

const ASKS_REVIEW: NoulQuestion = {
  type: "noul",
  instructions:
    "Does the sender ask someone, a colleague or the sender themself, to review one or more pull requests? Asking for a " +
    "review and a merge counts. A question about reviews, news about a pull request, or chat does not. A quoted earlier " +
    "message only says which pull requests are meant; the sender's own words are the request.",
};
const ASKS_MERGE: NoulQuestion = {
  type: "noul",
  instructions:
    "Does the sender explicitly ask for the pull requests to be merged once they are reviewed (review and merge, " +
    "review 合入, land these)? Asking only for a review, a look or comments does not, and neither does a remark about CI " +
    "or about merging in passing.",
};
const WHO =
  `Who does the sender ask to review the pull requests? A person who was @mentioned is written as ${MARK_OPEN}n${MARK_CLOSE} ` +
  "(n a number). Choose none when the message names nobody to do the review.";

const SETTING: ChoiceQuestion = {
  type: "choice",
  instructions:
    "A person sent a bot a one-to-one message. There are two settings for how reviews and merges made with the person's own " +
    "GitHub account are confirmed: a person confirms high-risk changes (the default), or merging with no confirmation. " +
    "What does the message ask?",
  criteria: {
    fully_auto:
      "to switch to merging with no confirmation (改成全自动合入, 代审直接合，不用问我, make my merges fully automatic)",
    high_risk_confirm: "to be asked about high-risk changes again (高风险的还是问我, 合入前都先问我)",
    show: "which setting is in force (我的代审设置是什么, what is my review mode)",
    none: "anything else, including stopping reviews for colleagues altogether",
  },
};
const MODE_READINGS: ReadonlyMap<string, Reading> = new Map([
  ["fully_auto", { intent: "set_review_mode", mode: "fully_auto" }],
  ["high_risk_confirm", { intent: "set_review_mode", mode: "high_risk_confirm" }],
  ["show", { intent: "show_review_mode", mode: "" }],
  [NONE, { intent: NONE, mode: "" }],
]);

const IS_ANSWER: NoulQuestion = {
  type: "noul",
  instructions:
    "A bot waits for this person to confirm or refuse the pull requests listed. Is the message their answer: " +
    "it confirms (go ahead) or refuses (do not) one or more of them, or all, or picks one of the two settings for " +
    "confirming merges (确认 #243, 拒绝 #243, 都合吧, 243 可以合 234 先别合, 确认全自动)? A question about them, a new request, " +
    "chat, or a pull request that is not listed is not an answer.",
};

/** Whether a pull request the message names is one the request is about, or only named in passing. */
function pullQuestion(pull: string): NoulQuestion {
  return {
    type: "noul",
    instructions:
      `Is ${pull} a pull request the sender wants reviewed? It is when the sender asks for it, or, when the sender names ` +
      "none of their own, when it is the one the quoted message is about. It is not when it is only mentioned in passing, as " +
      "news, or as something that comes before or after.",
  };
}

/** A person as the choice offers them. */
function optionText(person: ListedPerson): string {
  const name = displayName(person.name) || "?";
  return person.marker
    ? `${person.marker}, ${name}`
    : `${name}, written in the message as "${displayName(person.reviewer)}"`;
}

/**
 * The questions a request raises: whether it asks for a review and a merge; which of the pull requests the code found are
 * what it is about (each is asked, up to `MAX_PULLS`); and, only when the code found exactly one person to choose, who.
 */
function intentQuestions(people: readonly ListedPerson[], pulls: readonly string[]): Questions {
  const questions = new Map<string, NoulQuestion | ChoiceQuestion>([
    ["asks_review", ASKS_REVIEW],
    ["asks_merge", ASKS_MERGE],
  ]);
  if (pulls.length <= MAX_PULLS) pulls.forEach((pull, i) => questions.set(pullIdOf(i), pullQuestion(pull)));
  if (people.length > 0) {
    const options = [
      ...people.map((p, i) => [optionOf(i), optionText(p)] as const),
      [NONE, "nobody is named to do it"] as const,
    ];
    questions.set("reviewer", { type: "choice", instructions: WHO, criteria: Object.fromEntries(options) });
  }
  return questions;
}

/** The pull requests the request is about, among those the message names; undefined when one is not clearly so or not. */
function pullsOf(decided: Decided, pulls: readonly string[]): string[] | undefined {
  const about = pulls.map((_, i) => decided.yes(pullIdOf(i)));
  if (about.some((p) => p > PULL_NO && p < PULL_YES)) return undefined;
  const chosen = pulls.filter((_, i) => (about[i] ?? 0) >= PULL_YES);
  return chosen.length > 0 ? chosen : undefined;
}

/** Who reviews: the one person the code found or "", as the reading says it; undefined when the choice is not clear. */
function reviewerOf(decided: Decided, person: ListedPerson | undefined): string | undefined {
  const reviewer = decided.pick("reviewer");
  if (reviewer.p < REVIEWER_MIN) return undefined;
  return reviewer.option === optionOf(0) ? person?.reviewer : "";
}

/**
 * The reading the answers make, in the shape of the JSON the other model writes; undefined when the other model must read
 * it. `people` is what the code found (one person is asked about, none or several are not), `pulls` the pull requests it
 * found, and `model` what it read ("" none; undefined: the text seems to name one in a way the code cannot read).
 */
function intentReading(
  decided: Decided,
  people: readonly ListedPerson[] | undefined,
  pulls: readonly string[],
  model: string | undefined,
): Reading | undefined {
  const review = decided.yes("asks_review");
  if (review <= REVIEW_NO) return { intent: "none" };
  if (review < REVIEW_YES || people?.length !== 1 || model === undefined) return undefined;
  const reviewer = reviewerOf(decided, people[0]);
  const prs = pullsOf(decided, pulls);
  if (reviewer === undefined || prs === undefined) return undefined;
  const merge = decided.yes("asks_merge") >= MERGE_YES;
  return { intent: merge ? "review_merge" : "review", reviewer, prs, model };
}

function modeReading(decided: Decided): Reading | undefined {
  const setting = decided.pick("setting");
  return setting.p >= MODE_MIN ? MODE_READINGS.get(setting.option) : undefined;
}

function answerReading(decided: Decided): Reading | undefined {
  const answer = decided.yes("is_answer");
  if (answer >= ANSWER_YES) return { intent: "answer" };
  return answer <= ANSWER_NO ? { intent: "none" } : undefined;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** The pull requests a reading names among those the message has (as `checkIntent` takes them), as keys, sorted. */
function pullKeys(reading: Reading, found: ReadonlySet<PullKey>): string[] {
  const items = Array.isArray(reading.prs) ? (reading.prs as unknown[]).map(textOf) : [];
  return unique(items.flatMap((item) => [...pullsWritten(pyStrip(item), found)])).sort();
}

/** What the message has that a reading's names are read against: the people it mentions and the pull requests it names. */
interface Seen {
  readonly mentions: readonly ListedMention[];
  readonly found: ReadonlySet<PullKey>;
}

/** For a reading that names no one and no pull request. */
const NOTHING: Seen = { mentions: [], found: new Set() };

/** A reviewer a reading writes as one person (a mention by its id or name, a name as written); "" for no one. */
function personIn(who: string, mentions: readonly ListedMention[]): string {
  const known = mentions.map((m) => ({ channelUserId: m.id, userId: "", name: m.name }));
  return flat(who) ? personOf(who, known) : "";
}

/** Everyone a reading asks to review, as people, sorted: its `reviewers` where it has them, else its `reviewer`. */
function reviewersOf(reading: Reading, mentions: readonly ListedMention[]): string[] {
  const named: unknown[] = Array.isArray(reading.reviewers) ? (reading.reviewers as unknown[]) : [reading.reviewer];
  return unique(named.map((who) => personIn(textOf(who), mentions)).filter(Boolean)).sort();
}

/**
 * What a reading comes to, to say whether two agree: its intent, the reviewer that acts and everyone it asks to review, the
 * pull requests and the model it names, and the setting.
 */
function signature(reading: Reading, seen: Seen): string {
  const { mentions, found } = seen;
  const model = textOf(reading.model).trim().toLowerCase();
  return JSON.stringify([
    textOf(reading.intent),
    personIn(textOf(reading.reviewer), mentions),
    reviewersOf(reading, mentions),
    pullKeys(reading, found),
    model,
    textOf(reading.mode),
  ]);
}

export interface DecisionReaderOptions {
  readonly client: SystemOneClient;
  /** The model that writes JSON: what reads a request when the decision model does not. */
  readonly current: IntentReader;
  /** The readings the decision model decides; the others are only compared. */
  readonly live: ReadonlySet<DecisionScenario>;
  readonly logger: Logger;
}

export class DecisionIntentReader implements IntentReader {
  /** How often the two readings agreed since the worker started, by reading. */
  private readonly counts = new Map<DecisionScenario, { agreed: number; disagreed: number }>();

  constructor(private readonly options: DecisionReaderOptions) {}

  read(
    key: string,
    text: string,
    mentions: readonly ListedMention[],
    channel: string,
    facts?: RequestFacts,
  ): Promise<Reading | undefined> {
    const found = new Set((facts?.pulls ?? []).flatMap((pull) => pullsIn(pull).map(pullKey)));
    return this.reading(
      "review_intent",
      { mentions, found },
      () => this.options.current.read(key, text, mentions, channel, facts),
      async () => {
        if (facts === undefined) return undefined;
        const people = await facts.people();
        const one = people?.length === 1 ? people : [];
        return this.classify(key, "review_intent", text, intentQuestions(one, facts.pulls), (decided) =>
          intentReading(decided, people, facts.pulls, facts.model),
        );
      },
    );
  }

  readMode(key: string, text: string, channel: string): Promise<Reading | undefined> {
    return this.reading(
      "review_mode",
      NOTHING,
      () => this.options.current.readMode(key, text, channel),
      () => this.classify(key, "review_mode", text, new Map([["setting", SETTING]]), modeReading),
    );
  }

  readAnswer(
    key: string,
    text: string,
    pending: readonly Readonly<Record<string, string>>[],
    channel: string,
  ): Promise<Reading | undefined> {
    const waiting = pending.map((p) => `- ${own(p, "pull_request") ?? ""}: ${own(p, "waits") ?? ""}`);
    const state = `Message: ${text}\nWaiting for this person:\n${waiting.join("\n")}`;
    return this.reading(
      "review_answer",
      NOTHING,
      () => this.options.current.readAnswer(key, text, pending, channel),
      () => this.classify(key, "review_answer", state, new Map([["is_answer", IS_ANSWER]]), answerReading),
    );
  }

  private async classify(
    key: string,
    scenario: DecisionScenario,
    state: string,
    questions: Questions,
    reading: (decided: Decided) => Reading | undefined,
  ): Promise<Reading | undefined> {
    const decided = await this.options.client.ask(key, scenario, state, questions);
    return decided === undefined ? undefined : reading(decided);
  }

  /** A decision that could not be made at all is no decision: whatever went wrong, the other model reads. */
  private async attempt(scenario: DecisionScenario, decide: Decide): Promise<Reading | undefined> {
    try {
      return await decide();
    } catch (error) {
      this.options.logger.warn("a decision model's reading could not be made", { scenario, error: errorName(error) });
      return undefined;
    }
  }

  /**
   * Live: the decision model's reading, else the other model's. Shadow: the other model's, at once; the decision model is
   * asked at the same time, and nothing waits for it.
   */
  private async reading(
    scenario: DecisionScenario,
    seen: Seen,
    current: Decide,
    decide: Decide,
  ): Promise<Reading | undefined> {
    if (this.options.live.has(scenario)) return (await this.attempt(scenario, decide)) ?? current();
    const written = current();
    void this.compare(scenario, seen, written, this.attempt(scenario, decide));
    return written;
  }

  /** Counts, once both have answered, whether the decision model read what the other model did (neither giving no reading). */
  private async compare(
    scenario: DecisionScenario,
    seen: Seen,
    written: Promise<Reading | undefined>,
    decided: Promise<Reading | undefined>,
  ): Promise<void> {
    try {
      const [current, other] = await Promise.all([written, decided]);
      // (a reading with no intent is no reading: the model gave no JSON, which says nothing of the decision model)
      if (current === undefined || other === undefined || typeof current.intent !== "string") return;
      const agree = signature(current, seen) === signature(other, seen);
      const before = this.counts.get(scenario) ?? { agreed: 0, disagreed: 0 };
      const counts = agree
        ? { agreed: before.agreed + 1, disagreed: before.disagreed }
        : { agreed: before.agreed, disagreed: before.disagreed + 1 };
      this.counts.set(scenario, counts);
      this.options.logger.info("a decision model's reading was compared with the model's", {
        scenario,
        agree,
        ...counts,
      });
    } catch (error) {
      this.options.logger.warn("a decision model's reading could not be compared", {
        scenario,
        error: errorName(error),
      });
    }
  }
}

export interface IntentReaderConfig {
  readonly review: Pick<GithubReviewSettings, "intentModel" | "decisionModel" | "decisionLive">;
  /** The gateway's base for chat completions and System One (`.../llm-proxy/v1`). */
  readonly baseUrl: string;
  readonly botName: string;
  readonly logger: Logger;
  readonly fetch: FetchLike;
  readonly clock?: Clock;
}

/**
 * The reader of requests the settings ask for: none (the rules read), the model that writes JSON, or that model with a
 * decision model beside it. Without PA_DECISION_MODEL no request is ever made to a decision model, and the other model's
 * calls are not logged any differently than before.
 */
export function intentReaderOf(config: IntentReaderConfig): IntentReader | undefined {
  const { review, baseUrl, botName, logger, fetch } = config;
  if (!review.intentModel) return undefined;
  const decisionModel = review.decisionModel ?? "";
  const options = { baseUrl, botName, logger, fetch, model: review.intentModel };
  const clock = config.clock === undefined ? {} : { clock: config.clock };
  const current = new GatewayIntentReader({
    ...options,
    ...clock,
    ...(decisionModel
      ? {
          observe: (call: CallStats) => {
            logCall(logger, call);
          },
        }
      : {}),
  });
  if (!decisionModel) return current;
  const client = new SystemOneClient({ baseUrl, logger, fetch, model: decisionModel, ...clock });
  return new DecisionIntentReader({ client, current, live: new Set(review.decisionLive ?? []), logger });
}
