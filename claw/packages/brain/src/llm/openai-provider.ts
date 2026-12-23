// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import OpenAI from "openai";
import pino from "pino";
import type {
  ChatCompletionContentPart,
  ChatCompletionChunk,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import type { Message, ReasoningEffort, ToolSchema } from "@claw/protocol";
import { coerceToolInput } from "@claw/utils";
import { LLM_CACHE_STYLE, LLM_CACHE_TTL, OPENAI_CACHE_MARKERS, STREAM_FIRST_BYTE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_MS } from "../config.js";

import { metrics } from "../infra/metrics.js";
import { looksLikeCacheRejection } from "./cache-rejection.js";
import { requiredArgToolNames, requiredArgsByTool } from "./tool-schema.js";
import { parseToolArguments, sanitizeToolUseInputs } from "./tool-input.js";
import { PROMPT_CACHE_OPTIONS, renderOpenAiCacheMarkers } from "./openai-cache.js";
import { toolResultText } from "./tool-images.js";
import type {
  LlmContentBlock,
  LlmProvider,
  LlmSession,
  LlmSessionOptions,
  LlmToolUseBlock,
  LlmTurnResult,
} from "./provider.js";
import { TURN_MAX_OUTPUT_TOKENS, toolInputCutAtLimit } from "./provider.js";
import {
  headerModelFromStream,
  resolveRoutedModel,
  wrapFetchCaptureRoutedModel,
  type RoutedModelSink,
} from "./routed-model.js";

/**
 * finish_reason (OpenAI) -> stop_reason (canonical, Anthropic-shaped) so
 * agent/agent-loop.ts's `stopReason === "end_turn"` / "max_tokens" checks work
 * unchanged regardless of which provider produced the turn.
 */
function normalizeStopReason(finishReason: string | null): string | null {
  switch (finishReason) {
    case "stop": return "end_turn";
    case "tool_calls": return "tool_use";
    case "length": return "max_tokens";
    // How a gateway reports a `refusal` on this wire.
    case "content_filter": return "refusal";
    default: return finishReason;
  }
}

const IMAGE_NOT_SENT = "[image not shown: this model is reached over an API that takes no image in a tool result]";

/**
 * Canonical content-block messages -> OpenAI wire messages. This is the only
 * real shape difference between the two APIs: Anthropic embeds tool_use /
 * tool_result as content blocks inside ordinary assistant/user messages,
 * while OpenAI expects tool calls on `assistant.tool_calls` and tool results
 * as standalone `role: "tool"` messages.
 */
export function toOpenAiMessages(messages: Message[]): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content } as ChatCompletionMessageParam);
      continue;
    }
    const blocks = m.content as Array<Record<string, unknown>>;
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n");
      const toolCalls = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({
          id: String(b.id),
          type: "function" as const,
          // Always a JSON object: the backend rejects the whole request for
          // any other shape, and a replayed history is sent again every turn.
          function: { name: String(b.name), arguments: JSON.stringify(coerceToolInput(b.input)) },
        }));
      out.push({
        role: "assistant",
        content: text || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      } as ChatCompletionMessageParam);
      continue;
    }
    // user/system role: tool_result blocks become standalone `tool`
    // messages; any remaining blocks (plain text, brain-synthesized
    // sandbox-rebuild notices, etc.) collapse into one user/system message.
    const toolResults = blocks.filter((b) => b.type === "tool_result");
    for (const tr of toolResults) {
      out.push({
        role: "tool",
        tool_call_id: String(tr.tool_use_id),
        // A role:"tool" message carries text only, so an image a tool answered with is named, not sent.
        content: toolResultText(tr.content, IMAGE_NOT_SENT),
      });
    }
    const rest = blocks.filter((b) => b.type !== "tool_result");
    if (m.role === "user" && rest.some(isImageBlock)) {
      // A picture the person sent with the message (`prompt_images`): the wire's own image part, never its base64 pasted as text.
      out.push({ role: "user", content: rest.map(userContentPart) });
      continue;
    }
    if (rest.length) {
      const text = rest.map((b) => (b.type === "text" ? String(b.text ?? "") : JSON.stringify(b))).join("\n");
      out.push({ role: m.role === "system" ? "system" : "user", content: text } as ChatCompletionMessageParam);
    }
  }
  return out;
}

function isImageBlock(b: Record<string, unknown>): boolean {
  const source = b.source as { type?: unknown; data?: unknown; media_type?: unknown } | undefined;
  return b.type === "image" && source?.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string";
}

/** One block of a user message with a picture in it, as the OpenAI wire takes it: text, or an image as a data URL. */
function userContentPart(b: Record<string, unknown>): ChatCompletionContentPart {
  if (isImageBlock(b)) {
    const source = b.source as { data: string; media_type: string };
    return { type: "image_url", image_url: { url: `data:${source.media_type};base64,${source.data}` } };
  }
  return { type: "text", text: b.type === "text" ? String(b.text ?? "") : JSON.stringify(b) };
}

function toOpenAiTools(tools: ToolSchema[]): ChatCompletionTool[] {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

/**
 * Per-session state for the marker fallback.
 *
 * Markers on this wire are a claim about an endpoint we cannot interrogate.
 * If the claim is wrong the request is rejected outright, so a wrong setting
 * would take out every turn of every session rather than merely failing to
 * cache. The Anthropic path already carries a latch for exactly this; without
 * one here, turning the feature on was a bet with no way to lose gracefully.
 */
export interface OpenAiCacheState {
  markersDisabled: boolean;
  /** Consecutive failures while decorated; arms the probe on the second. */
  decoratedFailures: number;
  /** A bare probe has already run and did not help; do not pay for another. */
  probedWithoutRelief: boolean;
}

/**
 * Which models this process has already watched refuse markers.
 *
 * The latch itself is per-session, but what it learns is per-deployment: an
 * endpoint that does not implement a dialect will not start. Left session-
 * scoped, every new session repeats the same refused request and the same
 * warning, so a line that should report a regression fires once per session
 * instead. Remembered here, N sessions cost one failed request.
 *
 * Deliberately not persisted: a process restart is the cheapest way to re-ask
 * after the endpoint changes.
 */
const markersRefusedByModel = new Set<string>();

const logger = pino({ name: "openai-provider" });

async function streamingTurn(
  client: OpenAI,
  model: string,
  messages: Message[],
  tools: ToolSchema[],
  signal: AbortSignal | undefined,
  capture: RoutedModelSink,
  cacheState: OpenAiCacheState,
  effort?: ReasoningEffort,
  rollingCacheTtl?: "5m",
  maxTokens: number = TURN_MAX_OUTPUT_TOKENS,
): Promise<LlmTurnResult> {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }

  // Markers are placed on the WIRE messages, after the transform. See
  // llm/openai-cache.ts for why planning cannot happen before it.
  //
  // Only when the deployment has said what this endpoint is. Left at its
  // "native" default nothing is sent, because guessing wrong toward markers
  // puts an unrecognised key in every request to a real OpenAI endpoint.
  const sanitized = sanitizeToolUseInputs(messages);
  if (sanitized.repaired > 0) {
    metrics.onToolInputRepaired("wire", sanitized.repaired);
    logger.warn({ repaired: sanitized.repaired }, "llm.tool_input.repaired_on_wire");
  }
  const wire = toOpenAiMessages(sanitized.messages);
  const useMarkers = OPENAI_CACHE_MARKERS && !cacheState.markersDisabled && !markersRefusedByModel.has(model);
  const rendered = useMarkers
    ? renderOpenAiCacheMarkers(wire as unknown as Array<Record<string, unknown>>,
        { style: LLM_CACHE_STYLE === "anthropic" ? "anthropic" : "native", ttl: LLM_CACHE_TTL, rollingTtl: rollingCacheTtl })
    : { messages: wire as unknown as Array<Record<string, unknown>>, breakpointsApplied: 0 };
  const wireMessages = rendered.messages;
  let breakpointsSent = rendered.breakpointsApplied;

  const t0 = Date.now();
  const firstByteTimer = setTimeout(() => {
    ctrl.abort(new Error(`stream first-byte timeout after ${STREAM_FIRST_BYTE_TIMEOUT_MS}ms`));
  }, STREAM_FIRST_BYTE_TIMEOUT_MS);

  let stream;
  try {
    stream = await client.chat.completions.create(
      {
        model,
        messages: wireMessages as unknown as ChatCompletionMessageParam[],
        tools: tools.length ? toOpenAiTools(tools) : undefined,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: maxTokens,
        ...(effort ? { reasoning_effort: effort } : {}),
        // The native dialect needs this or the breakpoints are accepted and
        // ignored -- caching that looks configured and bills as if it is not.
        // Sent only when markers in that dialect actually went out, so an
        // endpoint that has never heard of it is never handed the key.
        ...(LLM_CACHE_STYLE === "native" && breakpointsSent > 0
          ? { prompt_cache_options: PROMPT_CACHE_OPTIONS }
          : {}),
      },
      { signal: ctrl.signal },
    );
    // Consecutive, not cumulative. Two blips an hour apart are two blips.
    cacheState.decoratedFailures = 0;
  } catch (err) {
    // Two arms, and the second is what tells them apart. A decorated request
    // that fails proves nothing on its own -- the gateway may be down. Only a
    // bare request that then SUCCEEDS says the markers were the problem, and
    // only then is the latch thrown. A bare request that fails too is
    // rethrown unlatched, so a transient outage cannot silently turn caching
    // off for the rest of the session.
    // Two independent reasons to suspect the markers, matching the Anthropic
    // path. Probing on the first failure of any kind -- which this did -- turns
    // one transient 429, or a 426 deprecation notice that has nothing to do
    // with caching, into a session that never caches again. On a wire whose
    // markers front Anthropic that is the original incident, per session.
    const suspect = useMarkers && breakpointsSent > 0
      && !cacheState.probedWithoutRelief
      && (looksLikeCacheRejection(err) || cacheState.decoratedFailures >= 1);
    if (!suspect) {
      if (useMarkers && breakpointsSent > 0) cacheState.decoratedFailures++;
      clearTimeout(firstByteTimer);
      if (signal) signal.removeEventListener("abort", onParentAbort);
      throw err;
    }
    try {
      stream = await client.chat.completions.create(
        {
          model,
          messages: wire as unknown as ChatCompletionMessageParam[],
          tools: tools.length ? toOpenAiTools(tools) : undefined,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: maxTokens,
          ...(effort ? { reasoning_effort: effort } : {}),
        },
        { signal: ctrl.signal },
      );
      cacheState.markersDisabled = true;
      cacheState.decoratedFailures = 0;
      if (looksLikeCacheRejection(err)) markersRefusedByModel.add(model);
      breakpointsSent = 0;
      logger.warn({ model, err: String(err) }, "openai.cache_markers_rejected");
    } catch {
      // The bare request failed too, so the markers were not the problem --
      // and asking again every turn would double the request rate against an
      // endpoint that is already failing, for as long as the outage lasts.
      // One probe per session is enough to answer the question it asks.
      cacheState.probedWithoutRelief = true;
      clearTimeout(firstByteTimer);
      if (signal) signal.removeEventListener("abort", onParentAbort);
      throw err;
    }
  }

  clearTimeout(firstByteTimer);
  const firstByteMs = Date.now() - t0;

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      ctrl.abort(new Error(`stream idle timeout after ${STREAM_IDLE_TIMEOUT_MS}ms`));
    }, STREAM_IDLE_TIMEOUT_MS);
  };
  armIdleTimer();

  let textBlock: { type: "text"; text: string } | null = null;
  let thinkingBlock: { type: "thinking"; thinking: string } | null = null;
  // tool_calls stream in by `index`; buffer name once + arguments chunks,
  // JSON.parse only at the end (mirrors Anthropic's input_json_delta
  // accumulation in llm/anthropic-provider.ts).
  const toolCallBuf = new Map<number, { id: string; name: string; argsBuf: string }>();
  let stopReason: string | null = null;
  const usage = { input_tokens: 0, output_tokens: 0, cache_create: 0, cache_read: 0 };
  let bodyModel: string | undefined;
  let sawUsage = false;
  const reported = new Set<"cache_read" | "cache_create">();
  let created5m: number | undefined;
  let created1h: number | undefined;

  try {
    for await (const chunk of stream as AsyncIterable<ChatCompletionChunk>) {
      armIdleTimer();
      if (signal?.aborted) break;

      if (chunk.model) bodyModel = chunk.model;

      // Only present (non-null) on the final chunk when stream_options.
      // include_usage=true — see openai SDK ChatCompletionChunk docs.
      if (chunk.usage) {
        sawUsage = true;
        const u = chunk.usage as Record<string, any>;
        const promptTotal = chunk.usage.prompt_tokens ?? 0;
        usage.output_tokens = chunk.usage.completion_tokens ?? 0;
        const details = u.prompt_tokens_details ?? {};

        // Read every spelling, and record which ones were actually present.
        //
        // Declaring up front that this transport cannot report writes was
        // wrong for the deployment that matters. Measured against the LiteLLM
        // gateway this fleet talks to, an OpenAI-shaped response carries the
        // write in three places at once -- top-level
        // cache_creation_input_tokens, nested
        // prompt_tokens_details.cache_creation_tokens, and a per-TTL
        // breakdown -- while genuine OpenAI carries none of them and reports
        // only cached_tokens. Which is true is a property of the response, not
        // of the provider, so it is read rather than asserted. Absent stays
        // absent: an unreported field emits no metric series, and a zero we
        // invented would be averaged as an observation.
        const readRaw = u.cache_read_input_tokens ?? details.cached_tokens;
        const createRaw = u.cache_creation_input_tokens ?? details.cache_creation_tokens;
        if (readRaw !== undefined && readRaw !== null) {
          usage.cache_read = Number(readRaw) || 0;
          reported.add("cache_read");
        }
        if (createRaw !== undefined && createRaw !== null) {
          usage.cache_create = Number(createRaw) || 0;
          reported.add("cache_create");
        }
        // Normalize to the Anthropic split: on both paths `input_tokens` is
        // the UNCACHED remainder, never the whole prompt.
        //
        // OpenAI-shaped `prompt_tokens` counts the cached portion too;
        // Anthropic's `input_tokens` counts only what had to be read fresh.
        // Passing the inclusive number straight through made every consumer
        // that adds the cache fields back on count those tokens twice. That is
        // what pinned the dashboard's
        // cache_read/(input+cache_read+cache_create) near 0.5 on a fleet whose
        // cache was in fact working at ~96%: the better the cache did, the
        // lower the ratio went, which is the opposite of what a hit ratio can
        // be allowed to do.
        //
        // Subtract only what the response reported -- an absent field left its
        // counterpart at 0, so this is a no-op there rather than a silent
        // inflation. max(0) because the arithmetic is the gateway's and a
        // malformed usage object must not yield a negative token count.
        usage.input_tokens = Math.max(0, promptTotal - usage.cache_read - usage.cache_create);
        const split = details.cache_creation_token_details;
        if (split && typeof split === "object") {
          created5m = split.ephemeral_5m_input_tokens ?? undefined;
          created1h = split.ephemeral_1h_input_tokens ?? undefined;
        }
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta as Record<string, unknown>;

      if (typeof delta.content === "string" && delta.content) {
        if (!textBlock) textBlock = { type: "text", text: "" };
        textBlock.text += delta.content;
      }
      // Best-effort: some OpenAI-compatible gateways (vLLM reasoning
      // parsers, DeepSeek-style APIs) stream a non-standard
      // `reasoning_content` delta for reasoning models. Map it to a
      // `thinking` block when present; silently absent otherwise.
      const reasoning = (delta as any).reasoning_content;
      if (typeof reasoning === "string" && reasoning) {
        if (!thinkingBlock) thinkingBlock = { type: "thinking", thinking: "" };
        thinkingBlock.thinking += reasoning;
      }
      for (const tc of (delta.tool_calls as Array<Record<string, unknown>> | undefined) ?? []) {
        const idx = tc.index as number;
        const fn = (tc.function as Record<string, unknown> | undefined) ?? {};
        const existing = toolCallBuf.get(idx);
        if (!existing) {
          toolCallBuf.set(idx, {
            id: String(tc.id ?? `call_${idx}`),
            name: String(fn.name ?? ""),
            argsBuf: String(fn.arguments ?? ""),
          });
        } else {
          if (fn.name) existing.name = String(fn.name);
          if (fn.arguments) existing.argsBuf += String(fn.arguments);
        }
      }

      if (choice.finish_reason) stopReason = normalizeStopReason(choice.finish_reason);
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (signal) signal.removeEventListener("abort", onParentAbort);
  }

  const content: LlmContentBlock[] = [];
  if (thinkingBlock) content.push(thinkingBlock);
  if (textBlock) content.push(textBlock);
  // As on the Anthropic wire: a refused turn's calls are not run, nor asked again as cut ones.
  const refusedToolCalls = stopReason === "refusal" && toolCallBuf.size > 0;
  const calls = refusedToolCalls ? [] : [...toolCallBuf.values()];
  const toolUseBlocks: LlmToolUseBlock[] = calls.map((tc) => {
    // Not a bare JSON.parse: valid JSON that is not an object (`[]`, `null`) used
    // to be stored as-is and replayed, which the backend refuses for every
    // later turn of the session.
    const { input } = parseToolArguments(tc.argsBuf);
    return { type: "tool_use", id: tc.id, name: tc.name, input };
  });
  content.push(...toolUseBlocks);

  // Same stream-truncation defenses as llm/anthropic-provider.ts — see its
  // docstring for rationale (transient; caller's retry/backoff handles it).
  if (stopReason === null) {
    const err: any = new Error(`stream truncated: finish_reason=null after ${Date.now() - t0}ms (output_tokens=${usage.output_tokens})`);
    err.code = "STREAM_TRUNCATED";
    throw err;
  }
  // Schema-gated for the same reason as the Anthropic path -- see the comment
  // there. The guard belongs on tools that cannot work without arguments, not
  // on every empty input.
  const requiresArgs = requiredArgToolNames(tools);
  const requiredArgs = requiredArgsByTool(tools);
  for (const b of toolUseBlocks) {
    const empty = !b.input || (typeof b.input === "object" && Object.keys(b.input).length === 0);
    // A turn that ended at its output limit with the call half written: not a cut stream, and asking again as it was is cut
    // at the same place (see `toolInputCutAtLimit`). This wire has no event that closes a call, so half written is what the
    // arguments show: not JSON, or an object (a gateway may close what it cut) without an argument its schema requires.
    const cutAtLimit = stopReason === "max_tokens"
      && (("_raw" in b.input && Object.keys(b.input).length === 1) || (requiredArgs.get(String(b.name)) ?? []).some((k) => !(k in b.input)));
    if (cutAtLimit) throw toolInputCutAtLimit(String(b.name), maxTokens, model);
    if (empty && requiresArgs.has(String(b.name))) {
      const err: any = new Error(`tool_use[${b.name}] has empty input but its schema requires arguments`);
      err.code = "TOOL_INPUT_EMPTY";
      throw err;
    }
    if ("_raw" in b.input && Object.keys(b.input).length === 1) {
      const err: any = new Error(`tool_use[${b.name}] input JSON parse failed (raw=${String((b.input as any)._raw).slice(0, 120)})`);
      err.code = "TOOL_INPUT_PARSE_FAILED";
      throw err;
    }
  }

  return {
    content,
    stopReason,
    ...(refusedToolCalls ? { refusedToolCalls } : {}),
    usage,
    firstByteMs,
    routedModel: resolveRoutedModel({
      bodyModel,
      headerModel: capture.headerModel ?? headerModelFromStream(stream),
    }),
    // The whole prompt, which is what compaction measures itself against --
    // and now literally the same expression the Anthropic provider uses,
    // because `usage.input_tokens` is normalized to the uncached remainder on
    // both paths at the read site above. Before that normalization this field
    // had to bypass the sum to avoid double-counting the cached portion; the
    // sum is now the only correct way to recover the total.
    //
    // `undefined` rather than 0 when no usage arrived at all, for the reason
    // spelled out in the Anthropic provider: a gateway that omits usage would
    // otherwise pin the compaction trigger at zero for the whole run.
    // stream_options.include_usage is requested, but not every
    // OpenAI-compatible gateway honours it.
    promptTokens: sawUsage
      ? usage.input_tokens + usage.cache_read + usage.cache_create
      : undefined,
    cacheReport: {
      breakpointsSent,
      // Recomputed here, not the pre-request `useMarkers`: the latch is thrown
      // during this turn's catch, so the value the request was built from
      // describes the attempt rather than the wire. Memo included -- reading
      // only the session latch made a fresh session against a model already
      // known to refuse report "markers enabled" on a turn that sent none.
      enabled: OPENAI_CACHE_MARKERS
        && !cacheState.markersDisabled
        && !markersRefusedByModel.has(model),
      // Derived from the response, not declared here. See the read site above.
      reported: [...reported],
      createdEphemeral5m: created5m,
      createdEphemeral1h: created1h,
      // Same as the Anthropic path. Without this the knob is wired to the
      // wire and nowhere else on this provider: headers get captured off the
      // response and then dropped, so a deployment on LLM_API_STYLE=openai
      // sets LLM_DEBUG_RESPONSE_HEADERS and sees nothing, with no error to
      // explain why.
      upstreamHeaders: capture.headers,
    },
  };
}

export class OpenAiProvider implements LlmProvider {
  readonly name = "openai" as const;

  createSession(opts: LlmSessionOptions): LlmSession {
    const { model, apiUrl, apiKey, userId, sessionId, effort, rollingCacheTtl } = opts;

    const litellmTags = ["product:primus-claw", "executor:brain", `engine:${model.split("-")[0]}`].join(",");
    const litellmMeta = JSON.stringify({ session_id: sessionId || "", user_id: userId || "" });

    // baseURL empty string would make the SDK reject construction; pass
    // undefined so it falls back to the SDK default (api.openai.com) when
    // truly unset (should not happen given getProvider()'s selection logic,
    // but keeps this class safe to construct standalone/in tests).
    const capture: RoutedModelSink = {};
    const client = new OpenAI({
      apiKey,
      baseURL: apiUrl || undefined,
      maxRetries: 2,
      fetch: wrapFetchCaptureRoutedModel(capture),
      defaultHeaders: {
        "x-litellm-tags": litellmTags,
        "x-litellm-spend-logs-metadata": litellmMeta,
        "x-litellm-end-user-id": userId || "",
        // See llm/anthropic-provider.ts: the Auto Router's session_affinity reads
        // metadata.session_id, which the proxy fills only from this header.
        "x-litellm-session-id": sessionId || "",
      },
    });

    return buildOpenAiSession(client, model, capture, effort, rollingCacheTtl);
  }
}

/**
 * The session, over a client someone else built.
 *
 * Same seam as the Anthropic provider's, and for the same reason: without it
 * nothing can assert what this path puts on the wire or what it claims about
 * its own usage numbers. The loop's `LoopOptions.llmSession` seam sits above
 * the provider and never sees either.
 */
export function buildOpenAiSession(
  client: OpenAI,
  model: string,
  capture: RoutedModelSink = {},
  effort?: ReasoningEffort,
  rollingCacheTtl?: "5m",
): LlmSession {
  const cacheState: OpenAiCacheState = { markersDisabled: false, decoratedFailures: 0, probedWithoutRelief: false };
  return {
    streamTurn: (messages, tools, signal, options) =>
      streamingTurn(client, model, messages, tools, signal, capture, cacheState, effort, rollingCacheTtl, options?.maxTokens),
      async complete(systemPrompt, userText, maxTokens, signal, options) {
        const resp = await client.chat.completions.create({
          model,
          max_tokens: maxTokens,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userText },
          ],
          ...(options?.effort ? { reasoning_effort: options.effort } : {}),
        }, signal ? { signal } : undefined);
        const text = resp.choices[0]?.message?.content?.trim();
        if (!text) throw new Error("completion returned empty text");
        return text;
      },
  };
}
