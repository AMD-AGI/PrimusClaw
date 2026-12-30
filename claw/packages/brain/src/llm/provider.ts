// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { Message, ReasoningEffort, ToolSchema } from "@claw/protocol";

/**
 * Normalized content blocks produced by any LlmProvider. Matches the
 * Anthropic content-block vocabulary already used end-to-end (checkpoint
 * state, SSE events, frontend rendering) so agent/agent-loop.ts, hooks, and
 * compaction never need to know which provider actually ran a given turn.
 */
export interface LlmTextBlock {
  type: "text";
  text: string;
}
export interface LlmThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}
export interface LlmToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export type LlmContentBlock = LlmTextBlock | LlmThinkingBlock | LlmToolUseBlock;

export interface LlmTurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_create: number;
  cache_read: number;
}

export interface LlmTurnResult {
  content: LlmContentBlock[];
  /** Normalized: "end_turn" | "tool_use" | "max_tokens" | provider-specific
   *  passthrough | null (stream truncated — callers treat this as an error). */
  stopReason: string | null;
  /** The turn was refused while it was calling tools, and the provider left those calls out of `content`. */
  refusedToolCalls?: boolean;
  /** The policy category of a turn whose `stopReason` is "refusal", when the upstream named one. The OpenAI wire has no field for it. */
  refusalCategory?: string;
  usage: LlmTurnUsage;
  firstByteMs: number;
  /** Backend that served this turn, as the gateway or the upstream reported
   *  it. Absent when neither named a model. */
  routedModel?: string;
  /**
   * What this turn did about prompt caching, for metering only.
   *
   * Deliberately here and not inside `LlmTurnUsage`. That type is accumulated
   * into `TokenUsage`, which the loop spreads into the version-3 checkpoint
   * through an unvalidated `{...state}`, then out through ResultMessage, the
   * agent_done callback and `claw_tasks.token_usage` to clients. A new key
   * there arrives `undefined` from any checkpoint written before it existed,
   * and `+=` turns that into NaN on the far side of a resume. This one dies in
   * `runTurn`.
   *
   * Optional rather than required: `test/` is outside the tsconfig include and
   * tsx erases types, so a required field would not break the existing session
   * doubles -- they would silently supply nothing and the metric would read as
   * a real zero.
   */
  cacheReport?: LlmCacheReport;
  /**
   * How big this turn's prompt actually was, in the provider's own accounting.
   *
   * `usage.input_tokens` cannot be compared against a context budget once
   * caching works: it is the UNCACHED REMAINDER on both wires -- measured on
   * the live gateway, the same prompt reads 10,960 without a cache marker and
   * 6 with one -- so a guard written against it silently stops firing the
   * moment caching starts working. This field is the whole prompt, which is
   * the number a context budget is actually about.
   *
   * Both providers now compute it the same way, `input + cache_read +
   * cache_create`, because the OpenAI path normalizes the gateway's inclusive
   * `prompt_tokens` down to the remainder at the read site. That was not
   * always true: the OpenAI path used to report the inclusive number as
   * `input_tokens` and had to bypass the sum here to avoid double-counting the
   * cached portion, which is why this doc once said the two needed opposite
   * arithmetic. One meaning now holds on both, and the sum is the only correct
   * way to recover the total.
   *
   * Absent from a session double, in which case callers fall back to
   * `usage.input_tokens` -- the remainder, which UNDER-reports the prompt.
   * That is a test-only path (see `cacheReport` above for why these are
   * optional); a provider that reaches production without setting this would
   * leave compaction comparing against a number that shrinks as the cache
   * improves.
   */
  promptTokens?: number;
}

export interface LlmCacheReport {
  /** Markers counted off the request body that was actually sent. */
  breakpointsSent: number;
  /** False once a session has given up on markers after a gateway rejection. */
  enabled: boolean;
  /**
   * Which usage numbers this provider can actually speak to.
   *
   * The Anthropic path reports both. The OpenAI path never assigns
   * `cache_create` at all, so reporting its structural zero as an observation
   * is how "we cannot see writes" gets averaged into a dashboard as "there
   * were no writes" -- the exact shape of the incident this exists to catch.
   */
  reported: ReadonlyArray<"cache_read" | "cache_create">;
  /**
   * Allowlisted response headers from the attempt that served this turn.
   *
   * The counter can say a read was lost; it cannot say which backend lost it,
   * and on a miss that is the first question worth asking. Populated only when
   * the deployment names headers in LLM_DEBUG_RESPONSE_HEADERS, because which
   * header identifies a backend is a property of the gateway in front of Claw,
   * not of Claw.
   */
  upstreamHeaders?: Record<string, string>;
  /**
   * Where this turn's markers sat, as ordinals in a flat walk over the blocks
   * actually sent, and how many blocks that walk had.
   *
   * `breakpointsSent` says markers went out; it stays at its healthy maximum
   * while the chain they form is broken. The break is a distance: two
   * consecutive markers further apart than the provider's lookback, which one
   * turn appending many blocks at once can open in a single step. Only the
   * positions show it, and only on the turn that failed -- by the next turn
   * the plan has rolled and the evidence is gone.
   *
   * Optional because the OpenAI path builds its markers elsewhere and session
   * doubles supply neither.
   */
  markerBlockOffsets?: ReadonlyArray<number>;
  promptBlocks?: number;
  /** Write split by lifetime, when the gateway reports it. A 1h marker that
   *  comes back as a 5m write is a silent downgrade worth seeing. */
  createdEphemeral5m?: number;
  createdEphemeral1h?: number;
}

/**
 * One LLM call sequence for a single agent-loop run. Constructed once per
 * agentLoop() invocation (not per turn) so session-scoped context (model,
 * user/session id headers, client instance) is built once and reused across
 * turns — mirrors the previous per-loop Anthropic client lifetime.
 */
/** Per-call knobs of `LlmSession.streamTurn`. Absent: the turn is streamed and returned as it always was. */
export interface StreamTurnOptions {
  /**
   * Calls of these tools have their `text` argument read as it is written: each such tool is offered with its input streamed as
   * the model writes it (Anthropic `eager_input_streaming`), and `onText` is given the text decoded so far each time more of a
   * call's arguments arrives (every value a prefix of the final one). What the call does is unchanged: it runs, as every call
   * does, once the turn is whole. A provider that cannot stream tool input calls nothing.
   */
  toolText?: {
    tools: ReadonlySet<string>;
    onText: (call: { id: string; name: string; text: string }) => void;
  };
  /**
   * The model's own text, outside any tool call, read as it is written: `onText` is given a text block's index and its text so far each
   * time more of it arrives (every value a prefix of the final one), and `onToolCall` is called when a tool call starts in the same turn.
   * The turn is unchanged. A provider that cannot stream text calls nothing.
   */
  text?: {
    onText: (block: { index: number; text: string }) => void;
    onToolCall: () => void;
  };
  /** How many tokens this turn may write. Absent: `TURN_MAX_OUTPUT_TOKENS`. */
  maxTokens?: number;
  /**
   * How often the provider's client may send a failed request again on its own. It does so for a rate limit too, after the wait the
   * gateway names in `retry-after`, however long. Absent: the client's own number. The OpenAI provider does not read it.
   */
  maxRetries?: number;
}

/** How many tokens one turn may write, a tool call's input included. */
export const TURN_MAX_OUTPUT_TOKENS = 16384;

/** What a turn whose tool call was cut off at the limit above is asked again with: twice that, which a Claude model that takes the default takes too. */
export const RAISED_TURN_MAX_OUTPUT_TOKENS = 32768;

/**
 * The error of a turn that ended at its output limit with a tool call still being written (`code` `TOOL_INPUT_MAX_TOKENS`).
 *
 * Not a cut stream: the response is whole and says it ran out of tokens, so asking again with the same budget is cut at the same
 * place (a review whose `coverage` lists 380 files is ~18,500 tokens, and at 16384 it failed four times in a row, eight minutes
 * in all). `retryMaxTokens` is the larger budget to ask with, when there is one: only a Claude model is known to take it, and
 * none once the turn was already given it.
 */
export function toolInputCutAtLimit(tool: string, maxTokens: number, model: string): Error & {
  code: "TOOL_INPUT_MAX_TOKENS"; tool: string; maxTokens: number; retryMaxTokens?: number;
} {
  const err = new Error(`tool_use[${tool}] was cut off at the output limit (max_tokens=${maxTokens}) before its input was complete`) as Error & {
    code: "TOOL_INPUT_MAX_TOKENS"; tool: string; maxTokens: number; retryMaxTokens?: number;
  };
  err.code = "TOOL_INPUT_MAX_TOKENS";
  err.tool = tool;
  err.maxTokens = maxTokens;
  if (/claude/i.test(model) && maxTokens < RAISED_TURN_MAX_OUTPUT_TOKENS) err.retryMaxTokens = RAISED_TURN_MAX_OUTPUT_TOKENS;
  return err;
}

export interface LlmSession {
  streamTurn(messages: Message[], tools: ToolSchema[], signal?: AbortSignal, options?: StreamTurnOptions): Promise<LlmTurnResult>;
  /** Non-streaming single-shot completion used for conversation compaction.
   *  Returns the plain summary text; throws on failure so the caller can
   *  fall back to the uncompacted messages. `signal` cancels the request. */
  complete(
    systemPrompt: string, userText: string, maxTokens: number, signal?: AbortSignal, options?: CompleteOptions,
  ): Promise<string>;
}

/** Per-call knobs for `LlmSession.complete`. Absent means the gateway's own defaults, which is what every
 *  caller before the approval summary got. */
export interface CompleteOptions {
  /** Ask a reasoning model to spend as little on thinking as it can. A short answer under a small
   *  `maxTokens` otherwise comes back as thinking only, or late. Sent as the provider's own field
   *  (Anthropic `output_config.effort`, OpenAI `reasoning_effort`). */
  effort?: "low";
}

export interface LlmSessionOptions {
  model: string;
  apiUrl: string;
  apiKey: string;
  userId?: string;
  sessionId?: string;
  /** Every `streamTurn` of the session asks for this reasoning effort; absent leaves the gateway's defaults. `complete` keeps its own. */
  effort?: ReasoningEffort;
  /** The rolling cache markers of every `streamTurn` are written for five minutes; the anchor keeps `LLM_CACHE_TTL`. */
  rollingCacheTtl?: "5m";
}

export interface LlmProvider {
  readonly name: "anthropic" | "openai";
  createSession(opts: LlmSessionOptions): LlmSession;
}
