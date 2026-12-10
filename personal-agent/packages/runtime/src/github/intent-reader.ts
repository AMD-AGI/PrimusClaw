// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * One small model call that says what a message asks for, made with the asker's own key on the platform's LLM gateway
 * (OpenAI-compatible `chat/completions`). What it answers decides only what to do, and only after the domain holds it to
 * the message; it widens no permission. undefined for anything but an answer in time: the rules read the message instead.
 */

import {
  answerPrompt,
  intentPrompt,
  modePrompt,
  type Clock,
  type IntentReader,
  type ListedMention,
  type Logger,
  errorName,
  pyJsonDumps,
  pyRstrip,
} from "@primusclaw/personal-agent";
import { z } from "zod";

import { systemClock } from "../system-clock.js";
import type { FetchLike } from "./api.js";
import type { CallStats } from "./system-one.js";

/** Past this the rules read the request instead. */
export const INTENT_MS = 10_000;

const completion = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.unknown() }).loose() }).loose()).min(1),
  // (what a call cost, for the log only: an answer without it, or with it in another shape, is read all the same)
  usage: z
    .object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional() })
    .loose()
    .optional()
    .catch(undefined),
});

/** What a call to the model came to: whether it answered in time (and what), and what it cost. */
interface Call {
  readonly answered: boolean;
  readonly text: unknown;
  readonly input: number;
  readonly output: number;
}
const NO_ANSWER: Call = { answered: false, text: undefined, input: 0, output: 0 };

export interface IntentReaderOptions {
  readonly baseUrl: string;
  readonly model: string;
  /** The bot's name in this deployment (`Settings.botName`): the prompts say who the message was sent to. */
  readonly botName: string;
  readonly logger: Logger;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
  /** Told what each call took and cost, to set beside a decision model's (`logCall`); not told, nothing is measured. */
  readonly observe?: (call: CallStats) => void;
  readonly clock?: Clock;
}

/** The JSON object in what the model wrote; `{ intent: null }` when there is none. */
export function readingOf(content: unknown): Record<string, unknown> {
  const text = typeof content === "string" ? content : "";
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return { intent: null };
  try {
    const out: unknown = JSON.parse(text.slice(start, end + 1));
    return typeof out === "object" && out !== null && !Array.isArray(out)
      ? (out as Record<string, unknown>)
      : { intent: null };
  } catch {
    return { intent: null };
  }
}

export class GatewayIntentReader implements IntentReader {
  private readonly url: string;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;

  constructor(private readonly options: IntentReaderOptions) {
    this.url = `${pyRstrip(options.baseUrl, "/")}/chat/completions`;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.clock = options.clock ?? systemClock;
  }

  read(
    key: string,
    text: string,
    mentions: readonly ListedMention[],
    channel: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.complete("review_intent", key, intentPrompt(channel, this.options.botName), {
      message: text,
      mentions,
    });
  }

  readMode(key: string, text: string, channel: string): Promise<Record<string, unknown> | undefined> {
    return this.complete("review_mode", key, modePrompt(channel, this.options.botName), { message: text });
  }

  readAnswer(
    key: string,
    text: string,
    pending: readonly Readonly<Record<string, string>>[],
    channel: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.complete("review_answer", key, answerPrompt(channel, this.options.botName), {
      message: text,
      waiting_for_this_person: pending,
    });
  }

  private async complete(
    scenario: string,
    key: string,
    system: string,
    payload: unknown,
  ): Promise<Record<string, unknown> | undefined> {
    const started = this.clock.monotonicMs();
    const call = await this.call(key, system, payload);
    this.options.observe?.({
      source: "model",
      scenario,
      model: this.options.model,
      outcome: call.answered ? "ok" : "failed",
      latencyMs: this.clock.monotonicMs() - started,
      inputTokens: call.input,
      outputTokens: call.output,
      questions: 0,
    });
    return call.answered ? readingOf(call.text) : undefined;
  }

  private async call(key: string, system: string, payload: unknown): Promise<Call> {
    const body = {
      model: this.options.model,
      temperature: 0,
      max_tokens: 600,
      messages: [
        { role: "system", content: system },
        { role: "user", content: pyJsonDumps(payload) },
      ],
    };
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? INTENT_MS),
      });
      if (response.status !== 200) {
        this.options.logger.info("the request could not be read by the model; the rules read it", {
          status: response.status,
        });
        return NO_ANSWER;
      }
      const parsed = completion.safeParse(await response.json());
      if (!parsed.success) throw new TypeError("not a completion");
      return {
        answered: true,
        text: parsed.data.choices[0]?.message.content,
        input: parsed.data.usage?.prompt_tokens ?? 0,
        output: parsed.data.usage?.completion_tokens ?? 0,
      };
    } catch (error) {
      this.options.logger.info("the request could not be read by the model; the rules read it", {
        error: errorName(error),
      });
      return NO_ANSWER;
    }
  }
}
