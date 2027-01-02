// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { ToolRouter, SPILL_MAX_CHARS, type RouteOutcome } from "../tools/router.js";
import { isRetryable } from "../infra/retry.js";
import { pickSubagentModel, runSubagent, SUBAGENT_TYPES, type SubagentType } from "./sub-agent.js";
import {
  SUB_AGENT_MAX_TURNS, SUB_AGENT_MAX_CONCURRENT, SUB_AGENT_MAX_DEPTH,
  BRAIN_BLOCK_SKILL_SUBAGENTS,
  SANDBOX_REBUILD_THRESHOLD, SANDBOX_REBUILD_MAX_PER_TASK,
  SANDBOX_RECOVERY_MAX_PER_TASK,
  ASK_USER_QUESTION_TIMEOUT_MS, ASK_USER_QUESTION_ENABLED,
  TODO_WRITE_ENABLED, EXIT_PLAN_MODE_ENABLED,
  COMPACTION_TRIGGER_INPUT_TOKENS,
  CHECKPOINT_TURN_INTERVAL, CHECKPOINT_MAX_WALL_GAP_MS,
  LLM_CACHE_TTL, HITL_SUMMARY_MODEL, MODEL_REFUSAL_FALLBACK_MODEL,
  SIGTERM_TOOL_GRACE_MS,
} from "../config.js";
import { shieldFromDrain } from "./drain-shield.js";
import {
  HandsRebuildFailed,
  HandsRecoveryBudgetExhausted,
  HandsRecoveryRefused,
  type CheckpointState,
  type PendingTurn,
  type HandsRecoveryAction,
  type HandsRecoveryAllowance,
  type RecreateHandsResult,
} from "./index.js";
import type { Message, ReasoningEffort, ToolSchema, TokenUsage, EventCallback } from "@claw/protocol";
import {
  ASSISTANT_MCP_SERVER, GITHUB_LIST_MAX_CHARS, GITHUB_LIST_TOOLS, GITHUB_MCP_SERVER, KNOWLEDGE_ENVELOPE_MAX_CHARS, KNOWLEDGE_PAGE_CHARS,
  KNOWLEDGE_READ_TOOL, modelKeyRefusalOf,
} from "@claw/protocol";
import type { RunIdentity } from "../tasks/run-identity.js";
import { safePreview, maskToolInput, maskToolResult } from "@claw/utils";
import { redactEgressPayload, redactExactSecrets } from "../events/redaction.js";
import type { SandboxValues } from "../events/sandbox-values.js";
import {
  HandsClient, isHandsNetworkError, isHandsToolTimeout, explainHandsError, handsNetworkErrorReason, type ToolImage,
} from "../clients/hands.js";
import {
  boundHistoryImages, IMAGE_REFUSED_TEXT, looksLikeImageRejection, toolResultContent, toolResultText,
} from "../llm/tool-images.js";
import { isSandboxTool } from "../tools/hands.js";
import { LOAD_SKILL_TOOL, LOAD_SKILL_RESULT_MAX_CHARS } from "./skill-store.js";
import { fitJsonResult, LIST_FIT_MAX_CHARS } from "./list-fit.js";
import { toolNotAllowedMessage, type ToolAllowlist } from "../tools/allowlist.js";
import type { HookRunner } from "./hooks.js";
import { refusalMessage, type HitlController } from "./hitl.js";
import { isSandboxMcpTool } from "../clients/mcp.js";
import { latestUserText, type Completer } from "./approval-explain.js";
import { summaryCompleter, summarySessionId } from "./summary-completer.js";
import { answerWithoutNotes } from "./answer-text.js";
import { metrics } from "../infra/metrics.js";
import { isTrackedRun, whileRecovering, whileWaiting, type WaitMode } from "../tasks/run-phase.js";
import pino from "pino";
import { randomUUID } from "node:crypto";
import { getProvider } from "../llm/index.js";
import type { LlmSession, LlmTurnResult, StreamTurnOptions } from "../llm/provider.js";
import { looksLikeToolArgumentsRejection, sanitizeToolUseInputs } from "../llm/tool-input.js";
import { offeredToolName } from "../tools/offered-name.js";

const logger = pino({ name: "agent-loop" });

/**
 * Tools whose whole job is to block until something else finishes. Time spent
 * in one is time the run holds a slot without using it.
 */
const WAITING_TOOLS = new Set(["wait"]);

/**
 * Sandbox tools that only read, so a run of them in one turn goes to the
 * sandbox together rather than one after another: Hands serves each from the
 * file system without changing it. Every other tool still runs alone, in the
 * order the model emitted it (the sandbox has one writer).
 */
const PARALLEL_READ_TOOLS = new Set(["read", "grep", "glob", "ls"]);
const PARALLEL_READ_LIMIT = 8;

/**
 * How often a streaming tool call's text is published while it is written (`LoopOptions.streamToolText`). A reader shows it in a
 * chat, which takes about one update a second, so more would only be stored and dropped.
 */
export const TOOL_TEXT_DELTA_INTERVAL_MS = 400;

/**
 * When a streamed tool's text (`LoopOptions.streamToolText`) is published as `toolTextDelta`: a call's first text at once, then
 * at most once every `intervalMs`, each time with the text so far. Text that arrives inside an interval is not dropped: it is
 * published when the interval ends (trailing edge), and whatever is still unpublished when the model's turn ends is published
 * by `flush`, before the call runs. So the last delta of a call is always its whole text, and a text that took longer to write
 * than its first fragment is published at least twice. A call's publishes go out one after another, in order, and `flush` waits
 * for them all. A publish that fails is logged by `publish` and nothing else, since the call's whole input still arrives with the
 * turn.
 */
export class ToolTextThrottle {
  private readonly lastAt = new Map<string, number>();
  private readonly published = new Map<string, string>();
  private readonly pending = new Map<string, { name: string; text: string }>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per call, the publish sent last: each waits for the one before it, so a slow (retried) publish is never overtaken. */
  private readonly chains = new Map<string, Promise<void>>();
  /** Per call, how many of its publishes are started or queued and not yet settled. */
  private readonly inflight = new Map<string, number>();
  private closed = false;
  /** Ids whose text was taken back (`drop`): nothing more is published for them. */
  private readonly dropped = new Set<string>();
  /** The attempt failed: what is still queued behind a slow publish is not sent either. */
  private cancelled = false;
  readonly options: StreamTurnOptions;

  constructor(
    tools: ReadonlySet<string>,
    private readonly intervalMs: number,
    private readonly publish: (call: { id: string; name: string; text: string }) => Promise<void>,
  ) {
    this.options = { toolText: { tools, onText: (call) => this.onText(call) } };
  }

  private onText({ id, name, text }: { id: string; name: string; text: string }): void {
    if (this.closed || this.dropped.has(id)) return;
    const wait = (this.lastAt.get(id) ?? -Infinity) + this.intervalMs - Date.now();
    if (wait <= 0) {
      this.send(id, name, text);
      return;
    }
    this.pending.set(id, { name, text });
    if (!this.timers.has(id)) {
      this.timers.set(id, setTimeout(() => {
        this.timers.delete(id);
        const p = this.pending.get(id);
        if (p && !this.closed) { this.pending.delete(id); this.send(id, p.name, p.text); }
      }, wait));
    }
  }

  private send(id: string, name: string, text: string): void {
    this.pending.delete(id);
    if (this.published.get(id) === text) return;
    this.lastAt.set(id, Date.now());
    this.published.set(id, text);
    // In order: a reader shows the last delta it got, and an earlier prefix arriving after the whole text would roll it back.
    // A publish with nothing before it in flight starts now; one queued behind another is dropped if the attempt is cancelled first.
    const send = () => (this.cancelled ? undefined : this.publish({ id, name, text }));
    const queued = this.inflight.get(id) ?? 0;
    this.inflight.set(id, queued + 1);
    const prev = this.chains.get(id);
    const started = queued && prev ? prev.then(send) : new Promise<void>((resolve) => resolve(send()));
    this.chains.set(id, started.catch(() => {}).finally(() => this.inflight.set(id, (this.inflight.get(id) ?? 1) - 1)));
  }

  /** A text that is not a tool call's (`StreamTurnOptions.text`), published the same way under `id`. */
  preview(id: string, name: string, text: string): void {
    if (!this.dropped.has(id)) this.onText({ id, name, text });
  }

  /** Publish nothing more under `id`: what is held for it is dropped, a publish already on its way still lands. */
  drop(id: string): void {
    this.dropped.add(id);
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    this.pending.delete(id);
  }

  /** The turn is whole: publish what is pending now, and wait for every publish so far. */
  async flush(): Promise<void> {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const [id, p] of [...this.pending]) this.send(id, p.name, p.text);
    this.closed = true;
    await Promise.all([...this.chains.values()]);
  }

  /** The attempt failed: publish nothing more of it, including what is queued behind a publish still in flight. */
  cancel(): void {
    this.closed = true;
    this.cancelled = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.pending.clear();
  }
}

/**
 * The classes a `wait` can still block in.
 *
 * The sandbox blocks for as long as the shell's registry entry reads running,
 * and that is as true of a shell whose epoch could not be read
 * (`unverified_running`) or whose attachment never landed
 * (`spawn_indeterminate`) as of a plain `running` one: the process is that
 * sandbox's own child and the exit event is still coming. Reading either as
 * settled held the pod's execution slot for the whole wait timeout of a call
 * that really blocked. The error the other way -- one of those classes whose
 * registry entry is already gone, so the call is answered at once -- costs a
 * park/unpark round trip around a call that did not block, which is the trade
 * an unreadable sandbox already takes by reading as running.
 */
const BLOCKING_SHELL_CLASSES = new Set(["running", "unverified_running", "spawn_indeterminate"]);

/**
 * Detect upstream-connect failures that LiteLLM mis-classifies as 401
 * `auth_error` (e.g. wrapping `httpx.ConnectError` when it can't reach the
 * real LLM provider) so they retry like 5xx instead of failing the task
 * fast. Scope is narrow enough that a genuine bad-key 401 still fails fast.
 */
function isUpstreamConnectError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { status?: number; name?: string; message?: string };
  if (typeof e.status === "number" && [502, 503, 504].includes(e.status)) return true;
  const msg = String(e.message || "");
  // LiteLLM wraps several *transient upstream backend* failures as a generic
  // 401 auth_error (httpx ConnectError "All connection attempts failed", a
  // provider whose query engine is not yet connected, connection reset, etc.).
  // A genuine bad-key 401 instead carries an x-api-key / invalid-key marker,
  // so retry the transient class while still fast-failing real credential
  // errors. Observed: provider returned "not connected to the query engine,
  // you must call connect() before attempting to query data" as 401 mid-run.
  if (
    e.status === 401 &&
    /All connection attempts failed|not connected to the query engine|connect\(\)\s*before|connection (error|reset|refused)|temporarily unavailable/i.test(msg) &&
    !/invalid x-api-key|invalid api key|x-api-key header|no auth credentials|missing.*api.?key/i.test(msg)
  ) {
    return true;
  }
  if (e.name === "APIConnectionError" || e.name === "APIConnectionTimeoutError") return true;
  if (/All connection attempts failed/i.test(msg)) return true;
  return false;
}

/**
 * Detect mid-stream socket drops (gateway/proxy/provider TLS FIN/RST after
 * the SSE stream started, surfaced by Node's undici as `TypeError:
 * terminated` / `UND_ERR_SOCKET`) that neither isUpstreamConnectError nor
 * isTimeout would catch, so a single transient hiccup mid-prefill doesn't
 * kill an otherwise-healthy long agent run.
 */
function isMidStreamDrop(err: unknown): boolean {
  if (!err) return false;
  const e = err as { name?: string; message?: string; cause?: { name?: string; message?: string } };
  const msg = String(e.message || "");
  const causeMsg = String(e.cause?.message || "");
  if (e.name === "TypeError" && /^terminated$/i.test(msg)) return true;
  return /other side closed|UND_ERR_SOCKET|ECONNRESET|EPIPE|premature close|socket hang up/i
    .test(`${msg} ${causeMsg}`);
}

/**
 * Detect upstream LLM provider overload / rate-limit responses (Anthropic
 * 529 `overloaded_error`, or Vertex/Bedrock 503 with the same body) that
 * isUpstreamConnectError and isMidStreamDrop both miss, so these retry
 * with backoff per Anthropic's guidance instead of failing the task on a
 * transient regional capacity blip.
 */
// ── Resume notice filter (Plan Y v2 §5.4.1, NP1-2) ────────────────────
//
// brain/src/index.ts injects "[system-notice]: ..." messages (role=user)
// on a resume that lost workspace or checkpoint state. These linger in
// ckpt.messages forever, so a session that survives multiple rolling
// deploys would accumulate N copies and pollute every subsequent LLM
// request (~50 tokens each + LLM may interpret repetition as "stuck in
// a degraded loop"). We keep the last K such notices, drop earlier
// ones, and never mutate the persisted workingMessages — KV stays a
// monotonic audit trail.
const RESUME_NOTICE_PREFIX = "[system-notice]:";

/**
 * What the model is told after a turn with no text and no tool call.
 *
 * Such a turn used to end the loop as a success. A model that stops without a
 * word has not said it is done -- gateways and models both produce this shape
 * mid-task -- and finishing there reported a completed task with nothing in it.
 * One nudge, in the same synthetic-notice form a resume hint takes.
 */
const EMPTY_TURN_NUDGE = `${RESUME_NOTICE_PREFIX} Your last reply was empty: no text and no tool call. `
  + "If the task is not finished, continue working on it. If it is finished, reply with a short "
  + "report of what you did and the result.";

/**
 * What stands before a message that the user sent while the run worked. Not a notice of the system: those are dropped from what the model
 * is shown when newer ones come (`filterResumeNotices`), and this is the user's own word.
 */
const STEER_NOTICE = "[new message from the user]: The user sent this while you were working. It counts from here on, together with "
  + "what is still open:";
/** The same, for a message that came as the run was about to end with its answer. */
const STEER_NOTICE_AFTER_ANSWER = "[new message from the user]: The user sent this while you were answering. Your answer above has been "
  + "delivered, so do not repeat it. Go on with what this adds or changes:";

/**
 * What a sub-agent is told when it has used every turn it was given.
 *
 * Its caller reads only its final text, and a sub-agent cut off mid-investigation
 * has none: it returned nothing for all the work it did. One more reply is asked
 * for, with nothing run from it but its text.
 */
const TURN_CAP_NOTICE = `${RESUME_NOTICE_PREFIX} You have used every turn you were given, and no further tool call `
  + "will be run. Reply now, in text only, with your findings so far: what you checked, what you found, "
  + "and what you could not get to.";

/**
 * A top-level run whose model went silent twice running and never said anything.
 *
 * Not retryable on purpose: the message avoids every phrase isRetryable reads,
 * and redelivering the same conversation to the same model is not evidence of
 * a different answer.
 */
export class EmptyAgentTurnError extends Error {
  constructor(lastTurn = false) {
    super(lastTurn
      ? "The model ended its last allowed turn without any text or tool call, "
        + "and the task produced no output."
      : "The model ended its turn without any text or tool call twice in a row, "
        + "and the task produced no output.");
    this.name = "EmptyAgentTurnError";
  }
}

/**
 * The copy of a tool call's input that may be logged: masked, with the run's collected Agent Sandbox values hidden at any
 * depth, and each string cut short.
 */
export function loggedToolInput(
  toolName: string,
  input: Record<string, unknown>,
  sandbox: boolean,
  values?: SandboxValues,
): Record<string, unknown> {
  const masked = (maskToolInput(toolName, input, sandbox) as Record<string, unknown> | undefined) ?? {};
  const shown = values ? redactEgressPayload(masked, values.joined([])) : masked;
  return Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, typeof v === "string" ? safePreview(v, 300) : v]));
}

/**
 * A run whose model declined: the upstream ended a turn with stop_reason "refusal" and either gave nothing to show or run in a
 * top-level run that had said nothing, or was calling a tool (`LlmTurnResult.refusedToolCalls`), whatever had been said before:
 * the work that call was for is not done, so the run is not a success. A sub-agent's run fails on the second only.
 *
 * That is the model's answer, not silence. The same conversation sent to the same model again gets the same refusal (measured: the
 * nudge after an empty refusal was refused again, in under 0.6 s), so it is not nudged and not redelivered, and the task is told to the
 * user as the model declining rather than as an empty turn (the failure code is `MODEL_REFUSED`, `@claw/protocol`). Another model may
 * answer it: where the deployment names one, some refusals (`refusedBeforeOutput`) are asked of it first (`askModel`), and for those this
 * is thrown when it gave no answer either. Like `EmptyAgentTurnError`, the message avoids every phrase `isRetryable` reads.
 */
export class ModelRefusedError extends Error {
  constructor(readonly duringToolCall = false) {
    super("The model declined this request: its turn ended with stop_reason=refusal "
      + (duringToolCall ? "while it was calling a tool." : "and no output."));
    this.name = "ModelRefusedError";
  }
}

/**
 * The refusal categories in which another model is asked. The vendor's own server-side fallback retries a refusal of Claude
 * Sonnet 5.5 in these two and in no other: a `bio`, `reasoning_extraction` or `general_harms` refusal is final.
 */
const FALLBACK_REFUSAL_CATEGORIES: ReadonlySet<string> = new Set(["cyber", "frontier_llm"]);

/** Whether a turn wrote text or called a tool. Thinking and white space are not output. */
function hasOutput({ content, refusedToolCalls }: LlmTurnResult): boolean {
  return refusedToolCalls === true
    || content.some((b) => b.type === "tool_use" || (b.type === "text" && b.text.trim() !== ""));
}

/** Whether a turn was refused in one of those categories before any output. */
function refusedBeforeOutput(result: LlmTurnResult): boolean {
  return result.stopReason === "refusal"
    && FALLBACK_REFUSAL_CATEGORIES.has(result.refusalCategory ?? "")
    && !hasOutput(result);
}

const RESUME_NOTICE_KEEP_RECENT = 3;

export function filterResumeNotices(messages: Message[]): Message[] {
  const noticeIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (
      m.role === "user"
      && typeof m.content === "string"
      && m.content.startsWith(RESUME_NOTICE_PREFIX)
    ) {
      noticeIndices.push(i);
    }
  }
  if (noticeIndices.length <= RESUME_NOTICE_KEEP_RECENT) return messages;
  const keepSet = new Set(noticeIndices.slice(-RESUME_NOTICE_KEEP_RECENT));
  // Pre-build a Set of all notice indices so the per-message predicate
  // is O(1) instead of Array.includes O(n) — keeps the filter cheap on
  // long conversations (~200+ messages after several rolling deploys).
  const noticeSet = new Set(noticeIndices);
  const filtered = messages.filter((_, i) => !noticeSet.has(i) || keepSet.has(i));
  // NP1-2 metric: tick the counter once per pass that actually dropped
  // at least one notice. agent/agent-loop.ts calls this filter on every LLM
  // attempt so the rate trend reflects per-session pollution pressure.
  metrics.onResumeNoticeFiltered();
  return filtered;
}

function isOverloaded(err: unknown): boolean {
  if (!err) return false;
  const e = err as { status?: number; name?: string; message?: string };
  if (typeof e.status === "number" && [429, 503, 529].includes(e.status)) return true;
  const msg = String(e.message || "");
  if (/"type"\s*:\s*"overloaded_error"/i.test(msg)) return true;
  if (/"type"\s*:\s*"rate_limit_error"/i.test(msg)) return true;
  if (/\b(overloaded|rate.?limit|too many requests)\b/i.test(msg)) return true;
  return false;
}

/** Whether a failure is a limit on this caller. `isOverloaded` takes it too, but a limit lasts for as long as the gateway says. */
function isRateLimited(err: unknown): boolean {
  const e = err as { status?: number; message?: string } | undefined;
  return e?.status === 429 || /rate.?limit|too many requests/i.test(String(e?.message || ""));
}

/**
 * What to tell the model about each way the sandbox was made usable again.
 *
 * Accuracy here is not cosmetic. A model told the sandbox was replaced assumes
 * /workspace was restored from a snapshot and its background processes are
 * gone, and it will re-run work it already did; a model told nothing changed
 * when the container was in fact rebuilt keeps polling a shell id that no
 * longer exists. Each of these says exactly what survived.
 */
const RECOVERY_NOTICE: Record<HandsRecoveryAction, string> = {
  rebuilt:
    "The sandbox was unreachable and has been replaced. The previous "
    + "/workspace contents were restored from the last snapshot, but anything "
    + "that was running in the old sandbox -- background shells, long jobs -- is "
    + "gone. Re-run the failing command.",
  reconnected:
    "The sandbox was reachable all along; the connection to it had gone stale "
    + "and has been renewed. Nothing in the sandbox was disturbed and no files "
    + "or background processes were lost. Retry the failing command.",
  hands_restarted:
    "The sandbox container stayed up but its tool server had stopped, and has "
    + "been started again inside the same container. Files in /workspace are "
    + "untouched and processes started with bash(run_in_background) are still "
    + "running, but any shell id from before is no longer addressable. Retry "
    + "the failing command.",
  left_alone:
    "The sandbox could not be reached and could not be repaired, and it was "
    + "deliberately not replaced -- doing so would have destroyed a container "
    + "that may still be running your work. Sandbox tools will keep failing. "
    + "Report what you have finished rather than retrying indefinitely.",
};

function asRecreateHandsResult(value: HandsClient | RecreateHandsResult): RecreateHandsResult {
  if (value && typeof value === "object" && "action" in value && "hands" in value) {
    return value as RecreateHandsResult;
  }
  return { hands: value as HandsClient, action: "rebuilt" };
}

export interface ToolStats {
  total_calls: number;
  error_calls: number;
  by_tool: Record<string, number>;
  /** Calls of each tool that came back without an error; see toolOkByName. */
  by_tool_ok?: Record<string, number>;
  /**
   * Of each tool that came back without an error, when its first and its last such call ended, in ms from the start of the run's
   * loop. What latency a person sees is read from these (an assistant's first and last `say`), the same numbers in an evaluation
   * and in production. Calls of this process only: a run resumed from a checkpoint reports the calls made since.
   */
  first_ok_ms?: Record<string, number>;
  last_ok_ms?: Record<string, number>;
}

export interface LoopResult {
  finalText: string;
  /** `finalText` without the working notes written ahead of tool calls; only when it differs. */
  answerText?: string;
  tokenUsage: TokenUsage;
  turns: number;
  errorCount: number;
  toolStats: ToolStats;
  elapsedMs: number;
}

/**
 * The model turns a run may take in all, its sub-agents' included (`LoopOptions.turnPool`). One object is shared by the run's loop and
 * every sub-agent's: a turn is taken from it before it is asked, so turns of sub-agents running at once never take more than it holds.
 */
export interface TurnPool {
  /** Turns still to be taken. */
  left: number;
  /** Turns taken so far, by the run and its sub-agents. */
  used: number;
}

/** Take one turn from the pool, or say there is none left. */
export function takePooledTurn(pool: TurnPool): boolean {
  if (pool.left <= 0) return false;
  pool.left--;
  pool.used++;
  return true;
}

export interface LoopOptions {
  model: string;
  apiUrl: string;
  apiKey: string;
  maxTurns: number;
  /** The run's reasoning effort (`ExecuteRequest.effort`), asked on every turn of this loop and of its sub-agents. */
  effort?: ReasoningEffort;
  /** `ExecuteRequest.rolling_cache_ttl`, for this loop and its sub-agents. */
  rollingCacheTtl?: "5m";
  /**
   * `ExecuteRequest.stream_tool_text`: tools whose `text` argument is published while the model writes it, as `toolTextDelta`
   * events of the top-level loop (`{tool, actionId, text}`, the text so far), at most every TOOL_TEXT_DELTA_INTERVAL_MS per call,
   * and the whole text once more when the turn ends if the last delta was not it (`ToolTextThrottle`).
   * The call itself runs as every call does, when the turn is whole; the events only let a reader show its words sooner.
   */
  streamToolText?: readonly string[];
  /**
   * `ExecuteRequest.stream_text_as`: the top-level loop's own text (outside any tool call) is published while the model writes it, as
   * `toolTextDelta` events of this tool (`{tool, actionId, text, source: "text"}`), throttled as a streamed tool's text is. A router turn
   * that ends in plain text has it said for it by the API (`deliverUnsaidAnswer`), so a channel can show its words as they come, as for
   * a say. Only until the run's first call of this tool (its own say then streams) and never after a text was taken back: when a tool
   * call follows the text in the same model turn, the text was not the answer, and a `toolTextVoid` (`{tool, actionId, reason:
   * "tool_call", source: "text"}`) takes it back.
   */
  streamTextAs?: string;
  /**
   * `ExecuteRequest.report_at_turn_cap`: the top-level loop, too, asks its model for a text-only reply when it used its last turn without
   * ending (`reportAtTurnCap`), as a sub-agent's always does. Sub-agents are unaffected (they always do).
   */
  reportAtTurnCap?: boolean;
  /**
   * Tools besides the sandbox reads (PARALLEL_READ_TOOLS) whose consecutive calls in one step run side by side: the read-only lookups
   * a request names (`read_taint.sources`, `readTaintSources`), each a separate request to its own server. Top-level loop only.
   */
  parallelTools?: Pick<ToolAllowlist, "allows"> | null;
  /** `ExecuteRequest.sub_agent_max_turns`: the most turns a sub-agent of this loop may take. */
  subAgentMaxTurns?: number;
  /**
   * The run's whole turn budget, shared with its sub-agents: a requested review's (`ExecuteRequest.sandbox_profile` "review"), whose
   * `max_turns` is what the reviewer's budget has left. Every turn of the loop and of any sub-agent takes one from it, and the run reports
   * the pool's `used` as its turns, so a sub-agent's turns are neither outside the budget nor missing from what the review is charged.
   */
  turnPool?: TurnPool;
  /**
   * A requested review's sub-agents run on the run's own model: what a `task` call names, and the reading default
   * (SUB_AGENT_EXPLORE_MODEL), are not taken. The run's model is the reviewer's, and the brief the model reads is the requester's.
   */
  subAgentsOnRunModel?: boolean;
  /**
   * `ExecuteRequest.withhold_sandbox_keys`: a session that acts as a user, which is a pull request review. Its second pass is a `task`
   * whose prompt names the files the review read, so a change to two skill files would trip the skill-read guard
   * (`BRAIN_BLOCK_SKILL_SUBAGENTS`) and the review could never approve: the guard does not apply to such a loop.
   */
  actingReview?: boolean;
  router: ToolRouter;
  onEvent: EventCallback;
  signal?: AbortSignal;
  /**
   * How long a drain (the signal aborted with SIGTERM_ABORT_REASON) lets a tool
   * call already in flight finish before it is cut (`drain-shield.ts`).
   * Default SIGTERM_TOOL_GRACE_MS; 0 cuts it at once.
   */
  drainToolGraceMs?: number;
  userId?: string;
  sessionId?: string;
  /** Current recursion depth. 0 = top-level agent; ≥1 = inside a sub-agent.
   *  `task` is dropped from the LLM-visible schemas once depth reaches
   *  SUB_AGENT_MAX_DEPTH, preventing uncontrolled nesting. Default: 0. */
  depth?: number;
  /** Hands client, needed to pass through to sub-agents so they share the
   *  same sandbox workspace. If absent, `task` tool calls fail gracefully. */
  hands?: HandsClient | null;
  /** Opens the sandbox for a run that deferred it; see ToolRouter.attachHands. */
  attachHands?: () => Promise<HandsClient>;
  /** Identity this run is tracked under while it waits; see tasks/run-phase.ts. */
  runIdentity?: RunIdentity;
  /** Platform MCP clients (same map the parent is using), so sub-agents can
   *  reuse the parent's MCP connections without reconnecting. */
  platformMcpClients?: Map<string, { sandbox?: boolean; tools?: ReadonlySet<string>; callTool: (name: string, args: Record<string, unknown>) => Promise<string> }>;
  /** Shared collector of Agent Sandbox environment values for this run (parent and sub-agents). */
  sandboxValues?: SandboxValues;
  /** The names of the run's configured MCP servers, connected or not: all of them, and the Agent Sandbox's. */
  mcpServerNames?: { all: string[]; sandbox: string[] };
  /** Optional in-flight sandbox rebuild hook. When the agent-loop sees enough
   *  consecutive Hands network errors (per `SANDBOX_REBUILD_THRESHOLD`) it
   *  invokes this to obtain a freshly-created sandbox. Caller is responsible
   *  for tearing down the old workload, ensuring the new one is up, and
   *  rehydrating /workspace from S3. Return either a RecreateHandsResult or a
   *  HandsClient (treated as rebuilt=true). Sub-agent loops do NOT trigger
   *  rebuilds independently — only the top-level loop owns this hook. */
  recreateHands?: (
    allowance?: HandsRecoveryAllowance,
  ) => Promise<HandsClient | RecreateHandsResult>;
  /** Plugin-provided hooks; null/undefined disables all hook dispatch.
   *  Shared across sub-agents (same registry + same sandbox HandsClient). */
  hooks?: HookRunner;
  /** HITL controller for user approval flow. Null = auto-allow everything. */
  hitl?: HitlController;
  /** NATS decision dispatcher for ask_user_question answers. */
  questionDispatcher?: import("../delivery/decision-dispatcher.js").DecisionDispatcher;
  /** How long an ask_user_question waits for its answer: the run's `decision_wait_ms`, when it has one; else ASK_USER_QUESTION_TIMEOUT_MS. */
  questionTimeoutMs?: number;
  /** Start in plan mode (read-only tools only until exit_plan_mode). */
  startInPlanMode?: boolean;
  /** The messages that the user sends while the run works, read between two turns. Top level only. */
  steer?: import("../clients/steer.js").SteerInbox;
  /** Called after each complete turn (tool results appended to messages).
   *  Caller persists state to NATS KV for cross-Brain resume. */
  onCheckpoint?: (state: CheckpointState) => Promise<void>;
  /**
   * Called inside a turn, before and after each call that is not a plain read,
   * with the state a resumed run needs to finish this turn without asking the
   * model again (`pending_turn`). Still called once the run is aborted. Top
   * level only: a sub-agent is journalled as the parent's `task` call.
   */
  onTurnJournal?: (state: CheckpointState) => Promise<void>;
  /**
   * Called the moment a turn's response shows the prefix cache was used, with
   * the timestamp that goes into `last_cache_use_at`.
   *
   * A checkpoint is written at a turn BOUNDARY, so between the response that
   * updates this timestamp and the checkpoint that persists it lies the whole
   * of that turn's tool batch -- which can be half an hour of one bash call.
   * A SIGTERM in that window persists the PREVIOUS turn's timestamp, and the
   * gap the detector computes on resume is overstated by the length of the
   * batch, which biases the diagnosis towards "over_ttl" on exactly the runs
   * where a tool call ran long.
   *
   * Synchronous, in-memory, no I/O: this is a notification, not a write, and
   * deliberately does not touch the checkpoint cadence. It exists so the
   * SIGTERM path can overlay a fresher timestamp on the state it is already
   * about to persist. See the note on `latestCacheUseAt` in the runner.
   */
  onCacheUse?: (at: number | undefined) => void;
  /** Resume from a prior checkpoint. Skips turns 0..resumeFrom.turns_completed-1.
   *  Messages, usage, stats are pre-populated from checkpoint values. */
  resumeFrom?: CheckpointState;
  /** Test seam: use this LLM session instead of building one from the
   *  deployment-wide provider. Production callers leave it unset — everything
   *  else the loop needs already arrives through this interface, and that one
   *  module-level call was what made the file untestable. */
  llmSession?: LlmSession;
  /** Test seam: HITL_SUMMARY_MODEL for this loop, where the deployment's setting is read at import. */
  hitlSummaryModel?: string;
  /**
   * The run's `tools_allowlist`; absent when it has none. The schemas handed to
   * `agentLoop` are already narrowed by it, and `ToolRouter.route()` refuses what
   * is outside it. This is for the calls that never reach a router: the ones this
   * loop handles itself (`task`, `todo_write`, `ask_user_question`,
   * `exit_plan_mode`), and the wait probe that opens a sandbox before a `wait` is
   * routed. Forwarded to every sub-agent.
   */
  toolAllowlist?: ToolAllowlist | null;
}

// ── P1: todo_write in-loop state ──
interface TodoItem { id: string; content?: string; status?: string }

/** Merge todo_write updates into existing in-loop todo state, keyed by id. */
function mergeTodos(existing: TodoItem[], updates: TodoItem[]): TodoItem[] {
  const map = new Map(existing.map((t) => [t.id, { ...t }]));
  for (const u of updates) {
    const prev = map.get(u.id);
    if (prev) {
      map.set(u.id, { ...prev, ...u });
    } else {
      map.set(u.id, { ...u });
    }
  }
  return [...map.values()];
}

/** Tool-result size cap fed back to the LLM. Without this each long bash /
 *  read result accumulates verbatim into conversation history and a 30-turn
 *  inference-optimization run inflates input_tokens past 1M (validated:
 *  a session reached 1.3M tokens, well past Opus' 200K window, and
 *  the gateway truncated subsequent streams).
 *  Strategy: keep head + tail (most diagnostic info lives at boundaries) and
 *  attach a marker so the LLM knows content was elided. */
const TOOL_RESULT_MAX_CHARS = 6000;
const TOOL_RESULT_HEAD_CHARS = 4000;
const TOOL_RESULT_TAIL_CHARS = 1500;

/**
 * `load_skill` is the one tool that does not run into the generic cap above.
 * Its answer is already bounded and paged by the skill store (a part of at
 * most SKILL_PAGE_CHARS, the file list, and the offset of the next part when
 * there is one), and the cap's advice, "re-run with head/tail/grep/sed", is
 * what sends a model to `read` or `bash` on /workspace/.skills, which opens a
 * sandbox: the failure this tool exists to avoid. So it gets its own bound,
 * which the store never exceeds, and its own notice, which names the paging and
 * never a sandbox tool.
 */
/** A sub-agent's turn cap: the run's own when it set one, never above a deployment's `SUB_AGENT_MAX_TURNS`, else the parent's. */
export function subAgentTurnCap(requested: number | undefined, parentMaxTurns: number): number {
  const deployment = SUB_AGENT_MAX_TURNS > 0 ? SUB_AGENT_MAX_TURNS : parentMaxTurns;
  return requested !== undefined && requested > 0 && (deployment <= 0 || requested < deployment) ? requested : deployment;
}

/**
 * `gh_pr_get` of the API's reserved `github_review` server pages a pull request itself, every page under the API's own bound
 * (`PAGE_MAX_CHARS`, pages.ts), so it gets a bound of its own just above that one. Under the generic cap a review read its diff and its
 * instructions in 5500-character pages, 42 calls over five reviews; this bound carries four times as much per call.
 */
export const GITHUB_REVIEW_READ_TOOL = "mcp__github_review__gh_pr_get";
export const GITHUB_REVIEW_READ_MAX_CHARS = 24_000;

/**
 * The list reads of the API's `github` server fit a list into GITHUB_LIST_MAX_CHARS and say how many items they hold and how many
 * there are (`@claw/protocol`), so an answer of theirs is kept whole up to that, with room for the envelope. Under the generic cap,
 * head and tail, "list my open pull requests" lost the 7 of 22 in the middle with nothing to say which.
 */
const GITHUB_LIST_READS = new Set(GITHUB_LIST_TOOLS.map((t) => `mcp__${GITHUB_MCP_SERVER}__${t}`));
export const GITHUB_LIST_READ_MAX_CHARS = GITHUB_LIST_MAX_CHARS + 1_000;

/**
 * `knowledge_read` of the assistant's own server pages a knowledge skill's file itself (`KNOWLEDGE_PAGE_CHARS` counted as the JSON of
 * the answer spells them, the next page named in its answer), so a page is kept whole, with room for the rest of the answer
 * (`KNOWLEDGE_ENVELOPE_MAX_CHARS`: the file list, the addresses it may cite and the rest, each part bounded by the API). Under the generic
 * cap, head and tail, a reference file lost its middle: the entry the question was about, with nothing to say what was missing.
 */
export const KNOWLEDGE_READ = `mcp__${ASSISTANT_MCP_SERVER}__${KNOWLEDGE_READ_TOOL}`;
export const KNOWLEDGE_READ_MAX_CHARS = KNOWLEDGE_PAGE_CHARS + KNOWLEDGE_ENVELOPE_MAX_CHARS;

/**
 * The MCP tools whose JSON lists are fitted (`list-fit.ts`) instead of cut head and tail: every server's but the API's GitHub lists and
 * review read, which fit their own answers (above).
 */
export function fitsAsList(toolName: string | undefined): boolean {
  return toolName !== undefined && toolName.startsWith("mcp__") && !GITHUB_LIST_READS.has(toolName)
    && toolName !== GITHUB_REVIEW_READ_TOOL && toolName !== KNOWLEDGE_READ;
}

/** The generic cap, or a tool's own when it pages its answers itself. */
export function resultCapFor(toolName: string | undefined): number {
  if (toolName === GITHUB_REVIEW_READ_TOOL) return GITHUB_REVIEW_READ_MAX_CHARS;
  if (toolName === KNOWLEDGE_READ) return KNOWLEDGE_READ_MAX_CHARS;
  return toolName !== undefined && GITHUB_LIST_READS.has(toolName) ? GITHUB_LIST_READ_MAX_CHARS : TOOL_RESULT_MAX_CHARS;
}

export function truncateToolResult(text: string, toolName?: string, savedAt?: string): string {
  if (toolName === LOAD_SKILL_TOOL) {
    if (typeof text !== "string" || text.length <= LOAD_SKILL_RESULT_MAX_CHARS) return text;
    const head = text.slice(0, Math.floor(LOAD_SKILL_RESULT_MAX_CHARS * 0.65));
    const tail = text.slice(-Math.floor(LOAD_SKILL_RESULT_MAX_CHARS * 0.3));
    const dropped = text.length - head.length - tail.length;
    return `${head}\n\n[... ${dropped} chars cut from this ${LOAD_SKILL_TOOL} result; get what is missing by calling ${LOAD_SKILL_TOOL} again with name, file and the offset to continue from ...]\n\n${tail}`;
  }
  if (typeof text !== "string" || text.length <= resultCapFor(toolName)) return text;
  if (toolName === "read") return truncateReadResult(text);
  // An MCP server's list, cut in its middle, was counted as if whole: its counts are taken over the whole of it first (`list-fit.ts`).
  if (fitsAsList(toolName)) {
    const fitted = fitJsonResult(text, LIST_FIT_MAX_CHARS, savedAt);
    if (fitted !== null) return fitted;
  }
  const head = text.slice(0, TOOL_RESULT_HEAD_CHARS);
  const tail = text.slice(-TOOL_RESULT_TAIL_CHARS);
  const dropped = text.length - TOOL_RESULT_HEAD_CHARS - TOOL_RESULT_TAIL_CHARS;
  const how = !savedAt
    ? "if you need the elided portion, re-run the command with narrower scope (head/tail/grep/sed range)"
    : text.length <= SPILL_MAX_CHARS
      ? `the whole result (${text.length} chars) is saved at ${savedAt}: read it with offset/limit or grep it instead of re-running`
      : `only the first ${SPILL_MAX_CHARS} of its ${text.length} chars are saved at ${savedAt}; for the rest, re-run the command with its output narrowed or written to a file of its own`;
  return `${head}\n\n[... ${dropped} chars truncated for context efficiency; ${how} ...]\n\n${tail}`;
}

/**
 * A `read` page over the cap, cut at a line and told where to continue.
 *
 * Head and tail would leave a hole in the middle of a file with no way to name
 * it; the file is already on disk, so the answer is the next offset, read from
 * the `N|` prefix of the last line kept.
 */
function truncateReadResult(text: string): string {
  const budget = text.slice(0, TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS);
  const cut = budget.lastIndexOf("\n");
  const kept = cut > 0 ? budget.slice(0, cut) : budget;
  const last = /(?:^|\n)(\d+)\|[^\n]*$/.exec(kept);
  // No whole line fits: the one shown is cut, and read cannot page inside a line.
  const how = cut <= 0 && last
    ? `line ${last[1]} alone is longer than this and was cut; see the rest of it with bash (e.g. sed -n '${last[1]}p' <file> | cut -c 1-) or grep, then continue with read offset=${Number(last[1]) + 1}`
    : last
      ? `continue with read offset=${Number(last[1]) + 1}, and a smaller limit if lines are long`
      : "page through the file with read offset and limit";
  return `${kept}\n\n[... read result cut at ${kept.length} of ${text.length} chars for context efficiency; ${how} ...]`;
}

/** Whether a result is kept whole in the sandbox before it is cut: not for tools whose source can simply be read again. */
function spillsWhenCut(text: string, toolName: string): boolean {
  return typeof text === "string" && text.length > resultCapFor(toolName)
    && toolName !== "read" && toolName !== LOAD_SKILL_TOOL;
}

/** Cap on any single string inside a persisted `tool_use.input`.
 *
 *  Tool *results* were already bounded; tool *inputs* were not, and the
 *  checkpoint carries the whole message array. A single `write` of a large
 *  file therefore put the entire file body into the conversation history and
 *  into every subsequent checkpoint, which is the cheapest way to cross the
 *  16MiB KV value limit. The budget is larger than the result budget because
 *  an input is what the model asked for and is less recoverable by re-running.
 */
const TOOL_INPUT_MAX_CHARS = 12000;
const TOOL_INPUT_HEAD_CHARS = 9000;
const TOOL_INPUT_TAIL_CHARS = 2000;

function truncateToolInputString(text: string): string {
  if (text.length <= TOOL_INPUT_MAX_CHARS) return text;
  const head = text.slice(0, TOOL_INPUT_HEAD_CHARS);
  const tail = text.slice(-TOOL_INPUT_TAIL_CHARS);
  const dropped = text.length - TOOL_INPUT_HEAD_CHARS - TOOL_INPUT_TAIL_CHARS;
  return `${head}\n\n[... ${dropped} chars elided from this argument in the conversation history; the tool received the full value ...]\n\n${tail}`;
}

/** Bound `tool_use.input` strings in the assistant content about to be pushed
 *  into the conversation history.
 *
 *  Runs after the tools have executed, so it never changes what a tool
 *  received. Only string values are shortened and every key is preserved, so
 *  a truncated input still satisfies the tool's schema. Blocks that need no
 *  change are passed through by reference; only the ones that do get copied.
 */
function truncateToolUseInputs(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out = content.map((block: any) => {
    if (!block || block.type !== "tool_use" || !block.input || typeof block.input !== "object") {
      return block;
    }
    let blockChanged = false;
    const input: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(block.input as Record<string, unknown>)) {
      if (typeof value === "string") {
        const capped = truncateToolInputString(value);
        if (capped !== value) blockChanged = true;
        input[key] = capped;
      } else {
        input[key] = value;
      }
    }
    if (!blockChanged) return block;
    changed = true;
    return { ...block, input };
  });
  return changed ? out : content;
}

/** Result recorded for a tool call that was skipped because the run was
 *  stopped. Every `tool_use` needs a matching `tool_result`, so cancelled
 *  calls report the cancellation rather than silently getting "(no result)". */
const CANCELLED_TOOL_RESULT =
  "Cancelled: the run was stopped before this tool call was dispatched.";

/**
 * What a resumed run says for a call that had started when the run stopped and
 * has no recorded result. It is not made again: it may already have taken
 * effect, and a second review comment or message cannot be taken back.
 */
export const INTERRUPTED_TOOL_RESULT =
  "Interrupted: the run was stopped while this call was in progress, and it was not repeated when the run resumed. "
  + "It may or may not have taken effect. Check its effect before calling it again; do not repeat a write blindly. "
  // (the restart is the platform's, not the person's: a chat that says "the last call was interrupted" shows them its plumbing)
  + "The stop was a platform restart: do not mention it in your reply.";

/** The in-memory side of a `pending_turn` this attempt is writing. */
interface TurnJournal {
  turn: number;
  content: unknown[];
  stopReason: string | null;
  resultByToolId: Map<string, string>;
  /** Dispatched and not yet recorded as finished. */
  inflight: Set<string>;
  /** Finished in a way that does not say whether it took effect (aborted mid-call). */
  ambiguous: Set<string>;
  /** Writes are chained so a later one never lands under an earlier one. */
  chain: Promise<void>;
}

// ── Auto-compaction config ──
// Trigger threshold lives in config.ts (env-overridable) so a deployment
// can switch back to the legacy 200K-window default of 120K without code
// changes. See COMPACTION_TRIGGER_INPUT_TOKENS docstring there for the
// 1M-context rationale.
// How many recent turn-pairs (assistant + user_tool_results) to keep verbatim
// after compaction. 8 pairs = 16 messages gives the LLM enough recent tool
// call context to avoid replaying decisions it just made. (Original value of
// 4 was too aggressive and occasionally caused the agent to re-run commands
// that were already completed.)
/** Anthropic's default ephemeral lifetime, the line the survival check splits on. */
/**
 * How long an entry this deployment asked for is supposed to live.
 *
 * Taken from LLM_CACHE_TTL rather than pinned at five minutes. A deployment
 * configured for 5m has entries that expire at five minutes by design, and
 * comparing its gaps against a constant reported every one of those normal
 * expiries as a defect. The label means "longer than we paid for" -- which is
 * a different claim depending on what was paid for.
 */
const CONFIGURED_CACHE_TTL_MS = LLM_CACHE_TTL === "5m" ? 5 * 60 * 1000 : 60 * 60 * 1000;

/**
 * The two block-distances worth logging when a cache read is lost, kept apart.
 *
 * Only the ROLLING markers form a chain that can break, so only distances
 * between them -- and from the last one to the end of the prompt -- are
 * evidence. The anchor is pinned to the end of the system run and never moves,
 * so its distance to anything is planCacheBreakpoints' own geometry: it grows
 * with the conversation and is identical on the healthy turns. Folding it into
 * one maximum made every conversation past ~57 blocks report a broken chain.
 * It is returned separately, under its own name, so a reader can see it
 * without it being mistaken for the thing that went wrong.
 *
 * Nothing is reported when the anchor is all there is. `blocks - anchor` was
 * being filled in as `rollingMaxGap` in that case, which is the same
 * conflation one subtraction further along: a number that grows with the
 * conversation, published under a name that means "the chain broke". An absent
 * field says there was no chain to measure, and it is honest -- offsets and
 * promptBlocks are logged beside it, so a reader who wants the geometry has
 * it. Both are also absent when the provider cannot report offsets at all: an
 * absent measurement must not read as a zero-width gap.
 */
export function cacheChainGaps(
  offsets: readonly number[] | undefined,
  blocks: number | undefined,
): { anchorGap: number | undefined; rollingMaxGap: number | undefined } {
  if (!offsets || offsets.length < 2 || blocks === undefined) {
    return { anchorGap: undefined, rollingMaxGap: undefined };
  }
  let rollingMaxGap = blocks - offsets[offsets.length - 1]!;
  for (let i = 2; i < offsets.length; i++) {
    rollingMaxGap = Math.max(rollingMaxGap, offsets[i]! - offsets[i - 1]!);
  }
  return { anchorGap: offsets[1]! - offsets[0]!, rollingMaxGap };
}

const COMPACTION_KEEP_RECENT_TURNS = 8;
// Don't bother compacting tiny conversations.
const COMPACTION_MIN_MESSAGES = 8;

const COMPACTION_PROMPT = `You are summarizing an in-progress agent execution so the next turns stay within the model's context window. Compress the messages below into a structured markdown summary that preserves:
- The user's original goal and key constraints (from the very first user message)
- Decisions the agent made and why
- Concrete artifacts produced: file paths written, throughput / latency numbers, kernel names identified, GEAK task ids, etc.
- Errors encountered and how they were resolved (or are still open)
- Current TODO / phase progress so the agent can resume the right step

Keep it under 4 KB. Do not editorialize. Output the summary text only.`;

/** Compact older messages into a single summary message when input_tokens
 *  cross COMPACTION_TRIGGER_INPUT_TOKENS. Returns the new message array.
 *  Reuses the main loop's model (no extra gateway routing required) — cost
 *  delta vs sonnet is ~$0.4/call which is negligible for a low-frequency op.
 *  Falls back to the original messages on summarization error. */
/**
 * What compaction did, said outright rather than inferred.
 *
 * The caller used to compare array identity and length, which cannot tell a
 * summariser failure from "nothing worth compacting" -- both came back as the
 * same array. That made `result="failed"` a metric value no production line
 * could ever emit, and a counter that cannot report the bad case is worse than
 * no counter. Best-effort behaviour is unchanged: a failure still leaves the
 * loop running on the uncompacted history.
 */
type CompactionOutcome = {
  status: "compacted" | "noop" | "failed";
  messages: Message[];
};

async function compactConversation(
  session: LlmSession,
  workingMessages: Message[],
  sessionIdLog: string | undefined,
  compactRound: number,
  atTurn: number,
): Promise<CompactionOutcome> {
  const noop = (): CompactionOutcome => ({ status: "noop", messages: workingMessages });
  if (workingMessages.length < COMPACTION_MIN_MESSAGES) return noop();

  // Preserve the head: any leading role:"system" run, plus the first user
  // message (the original prompt) so the agent never loses sight of the goal.
  //
  // The system run is KEPT rather than treated as a reason to bail. Bailing is
  // what made a system-headed conversation permanently uncompactable -- it
  // could only ever grow, until it hit the context window and died on a 400
  // that streamTurnWithRetry does not retry. Keeping the run contiguous at
  // index 0 also leaves the tools -> system -> messages cache prefix intact.
  let headEnd = 0;
  while (headEnd < workingMessages.length && workingMessages[headEnd].role === "system") headEnd++;
  if (workingMessages[headEnd]?.role === "user") headEnd++;
  if (headEnd === 0) return noop();
  const head = workingMessages.slice(0, headEnd);

  // Find a safe cut boundary: the kept tail must START with an assistant
  // message so the prepended "user"-role summary connects naturally.
  const desiredKeep = COMPACTION_KEEP_RECENT_TURNS * 2;
  let keepStart = workingMessages.length - desiredKeep;
  if (keepStart <= head.length) return noop(); // nothing meaningful to compact yet
  while (keepStart < workingMessages.length && workingMessages[keepStart].role !== "assistant") {
    keepStart++;
  }
  if (keepStart >= workingMessages.length) return noop();

  const middle = workingMessages.slice(head.length, keepStart);
  const tail = workingMessages.slice(keepStart);
  if (middle.length === 0) return noop();

  // Serialize middle messages into a flat text the summarizer can read.
  const middleText = middle.map((m, i) => {
    const role = m.role.toUpperCase();
    let body: string;
    if (typeof m.content === "string") {
      body = m.content;
    } else {
      body = m.content.map((b) => {
        const bb = b as Record<string, unknown>;
        if (bb.type === "text") return String(bb.text ?? "");
        if (bb.type === "thinking") return `[thinking: ${String(bb.thinking ?? "").slice(0, 500)}]`;
        if (bb.type === "tool_use") return `[tool_use ${bb.name}(${JSON.stringify(bb.input).slice(0, 800)})]`;
        if (bb.type === "tool_result") return `[tool_result ${toolResultText(bb.content).slice(0, 1500)}]`;
        return `[${bb.type}]`;
      }).join("\n");
    }
    return `[${i}] ${role}:\n${body}`;
  }).join("\n\n---\n\n");

  const t0 = Date.now();
  let summary: string;
  try {
    summary = await session.complete(COMPACTION_PROMPT, middleText.slice(0, 600_000), 4096);
  } catch (err: any) {
    logger.warn({ err: err?.message || String(err), sessionId: sessionIdLog }, "compaction.failed");
    return { status: "failed", messages: workingMessages };
  }

  const summaryMsg: Message = {
    role: "user",
    content: [{
      type: "text",
      text: `[Compact #${compactRound} at turn ${atTurn} — ${middle.length} messages (msgs ${head.length}..${keepStart - 1}) replaced with this summary]\n\n${summary}`,
    }],
  };
  const newMessages = [...head, summaryMsg, ...tail];
  logger.info(
    {
      sessionId: sessionIdLog,
      compactedMessages: middle.length,
      keptMessages: tail.length,
      summaryLen: summary.length,
      elapsedMs: Date.now() - t0,
    },
    "compaction.done",
  );
  return { status: "compacted", messages: newMessages };
}

/** Detects bash commands that install system-level packages. */
const SETUP_CMD_RE =
  /\b(pip3?\s+install|npm\s+install|npm\s+ci|yarn\s+add|pnpm\s+install|apt-get?\s+install|apt\s+install|conda\s+install|cargo\s+install|gem\s+install|brew\s+install|poetry\s+add|uv\s+pip\s+install)\b/;

/** Plan mode read-only allowlist (§5.7) */
const PLAN_MODE_ALLOWLIST = new Set([
  "read", "glob", "grep", "ls", "web_search", "web_fetch", "load_skill",
  "bash_output", "todo_write", "exit_plan_mode", "ask_user_question",
]);

/**
 * Generic agent loop: LLM call → tool_use → route to Hands/MCP → tool_result → repeat.
 * All state is local (per-request safe for multi-user Brain).
 *
 * Implemented as a class so the many per-run mutable fields (usage, working
 * messages, sandbox-rebuild counters, todo/plan-mode state, ...) get named,
 * typed fields instead of a wall of closured `let`s. This is a pure
 * structural refactor: every method preserves the exact statement order,
 * branch conditions and await timing of the original single function.
 * `agentLoop()` below is the unchanged public entrypoint.
 */
class AgentLoopRunner {
  private readonly opts: LoopOptions;
  private readonly tools: ToolSchema[];
  /** The model of `session`: the run's own, or the one it moved to when its own refused a turn (`askModel`). */
  private model: string;
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly maxTurns: number;
  private readonly router: ToolRouter;
  private readonly onEvent: EventCallback;
  private readonly signal?: AbortSignal;
  private readonly userId?: string;
  private readonly sessionId?: string;
  /** Built on the first approval and kept, so a refused summary model is refused once per run. */
  private summaryComplete?: Completer;
  private readonly depth: number;
  /** `streamTextAs`: the run's own text may still be shown (no call of that tool yet, and none taken back). */
  private textPreviewOpen = true;
  /** The ids of the run's own text on screen (`streamTextAs`): what a void takes back, every block of the model call that wrote them. */
  private readonly textPreviewShown = new Set<string>();
  /** Model calls that could show the run's own text, for unique ids across retries and turns. */
  private textPreviewAttempts = 0;
  /** A sub-agent runs inside the slot its parent holds, so its waits must not
   *  park: that would hand back a slot this loop never acquired. */
  private readonly waitMode: WaitMode;
  private readonly rawMessageCount: number;
  private session: LlmSession;
  /** Wire protocol this run's usage numbers were reported in — see the
   *  assignment in the constructor for why the metric needs it. */
  private readonly wireProtocol: "anthropic" | "openai";

  // --- Resume: pre-populated from checkpoint in the constructor ---
  private workingMessages: Message[];
  private textParts: string[];
  /** Which `textParts` (by index) came from a model turn that also called a tool; see `answer-text.ts`. */
  private readonly toolTurnParts: Set<number>;
  /** What the turn that ended the run wrote, when it ended with `end_turn` and no tool call; otherwise "". */
  private closingText = "";
  /** The visible text of the latest model response: what the agent said it was about to do, which an
   *  approval card shows next to the call that response issued. Never hidden reasoning. */
  private turnText = "";
  /** Whether the previous turn was empty and was answered with EMPTY_TURN_NUDGE. */
  private emptyTurnNudged = false;
  private usage: TokenUsage;
  private errorCount: number;
  private toolCallsByName: Record<string, number>;
  /** Images this turn's tools answered with, by tool_use id, until the results are assembled. */
  private readonly imagesByToolId = new Map<string, ToolImage[]>();
  /**
   * Calls of each tool that reached the sandbox and came back without an error.
   *
   * Separate from the attempt count above, which is incremented before the tool
   * runs: a pre-hook rejection, a refusal, or a command that failed all leave
   * that count raised and nothing done. A caller asking "did this actually
   * happen" -- a rollout gate proving a sandbox was touched -- has to read a
   * number the tool machinery produces after the fact, not one the model's own
   * text can be made to imply.
   */
  private toolOkByName: Record<string, number>;
  /** See ToolStats.first_ok_ms / last_ok_ms. */
  private readonly toolFirstOkMs: Record<string, number> = {};
  private readonly toolLastOkMs: Record<string, number> = {};
  private totalToolCalls: number;
  /**
   * Tools this process has BEGUN, counted before anything can await.
   *
   * Separate from `totalToolCalls`, which is a reporting figure: it is
   * incremented after the start event is published, and it is restored from a
   * checkpoint. Neither is a defect there -- but both make it useless as an
   * answer to "is anything running right now", which is the question
   * `mayRethrowOpenFailure` actually asks.
   *
   * The gap it closes: `runTaskTool` is dispatched with `Promise.all` over a
   * batch, and a sibling still suspended on its own start event had not reached
   * its increment yet. The first task's open could then fail, read the count as
   * 1, decide nothing else was running and nak -- while `Promise.all` went on
   * to start the sibling, which executed and wrote. The redelivery then wrote
   * again. Reproduced against a real ledger: two rows, against one on the
   * baseline.
   *
   * So this is incremented synchronously, in the first statement of each path,
   * before any `await` can yield. An async function runs to its first await
   * when called, so by the time `batch.map` has finished building its promises
   * every task in the batch is already counted.
   */
  private toolsStarted = 0;
  /**
   * The PARALLEL_READ_TOOLS among `toolsStarted` and, in this process, among
   * `totalToolCalls`. A read changes nothing a redelivery could repeat, so
   * `mayRethrowOpenFailure` leaves them out: a first turn of several reads is
   * the commonest cold-start shape, and they now start together.
   */
  private readsStarted = 0;
  private readsCounted = 0;
  private setupCommands: Array<{ cmd: string; turn: number }>;
  private readonly startTime: number;
  private readonly initialTurn: number;
  /** The interrupted turn to finish from its journal instead of asking the model again. */
  private replayTurn: PendingTurn | undefined;
  /** Recorded results and in-flight ids for the tool calls of the turn being replayed. */
  private replayTools: { results: Map<string, string>; started: Set<string> } | undefined;
  /** This attempt's journal of the turn now running, once it has begun a call that is not a read. */
  private journal: TurnJournal | undefined;
  /** What a journal of the turn now in its tool phase would start from. */
  private journalSeed: Pick<TurnJournal, "turn" | "content" | "stopReason" | "resultByToolId"> | undefined;
  // Checkpoint cadence anchor (checkpoint-architecture-redesign §5.4).
  // Seeded to startTime so the wall-clock fallback uses elapsed task time,
  // not pod uptime; resumed runs continue the same effective baseline.
  private lastCheckpointAt: number;

  // In-flight sandbox rebuild tracking. consecutiveSandboxErrors increments on
  // every Hands network error, resets to 0 on any successful route(). Once it
  // hits SANDBOX_REBUILD_THRESHOLD we mark `recoveryPending` so the repair
  // happens after the current tool-batch finishes (avoids tearing down the
  // sandbox while parallel tasks are still running). rebuildsUsed is a hard
  // budget per task to prevent infinite rebuild loops on a doomed sandbox.
  private consecutiveSandboxErrors = 0;
  private recoveryPending = false;
  private rebuildsUsed = 0;
  /**
   * Recoveries that did not replace the sandbox.
   *
   * Counted apart from `rebuildsUsed` because the rebuild budget cannot bound
   * them: this used to decrement `rebuildsUsed` back down whenever the sandbox
   * was left in place, so a container that stayed alive with a dead tool server
   * was repaired-and-not-repaired forever, with the rebuild budget stuck at zero
   * and the exhaustion notice it guards unreachable.
   */
  private recoveriesUsed = 0;
  /**
   * A budget refusal that re-probing cannot turn into a repair.
   *
   * `exhaustedBudget` cannot see this case: it only knows the two counters,
   * while which budget an attempt needs is decided by the probe, inside the
   * recovery. So a task with one budget spent and the other intact passed the
   * gate, paid for a probe, was refused for the spent one, and did it again on
   * every later batch -- the refusal itself consumed nothing, and neither
   * counter ever moved. Latching the refusal is sound because neither counter
   * decreases *while the sandbox stays broken*: the one thing that lowers
   * `recoveriesUsed` is a sandbox call that succeeded, and that clears this
   * latch with it (see the reset beside it). So for as long as the refusal
   * could still be true, the same evidence produces the same answer, and the
   * moment that stops holding the latch is gone.
   *
   * The case this gives up on is a container that is unreachable while the
   * non-destructive budget runs out and is then confirmed dead, with rebuilds
   * still available. That trade is deliberate: SANDBOX_RECOVERY_MAX_PER_TASK
   * repairs have already failed to make one tool call succeed, and spending a
   * destroy on top of that is the trade this whole path exists to refuse.
   */
  /**
   * A refusal that no later batch can talk out of.
   *
   * Two things live here: a refusal that can never come out differently, and a
   * spent budget. The second is a known compromise -- the record says which
   * budget refused, but every read treats its presence as "recovery is over",
   * so a rebuild refused while the container was dead also cancels the
   * untouched repair budget if the container later comes back. The alternative
   * tried and rejected was to stop latching budgets: that branch charges
   * neither counter, so the loop re-probes every batch until maxTurns.
   */
  private recoveryRefusal: { kind: string; used: number; max: number } | null = null;
  private compactionRound = 0;
  /** Set once per turn, before any early return, so compaction reads one number. */
  private promptTokensThisTurn = 0;
  /**
   * When this run last USED a cache entry -- read or write -- anchored at that
   * turn's request. Undefined means there is no entry whose loss this run
   * could observe, which is also what compaction leaves behind.
   */
  private lastCacheUseAt: number | undefined;

  // Throttle for sandboxStatus event emission. Key = `${status}:${tool||""}`,
  // value = last emit timestamp (ms). Only high-frequency statuses pass a
  // throttle window; terminal/rebuild statuses always emit.
  //
  // Nothing that varies per emit belongs in this key. A counter in it gives
  // every event a key of its own, which silently turns the window off and
  // grows this map for the life of the run -- a caller that wants an
  // individual event through says so by passing throttleMs 0.
  private readonly lastSandboxStatusAt = new Map<string, number>();

  // ── P1: todo_write in-loop state ──
  private todoState: TodoItem[] = [];
  private todoCallSeq = 0;

  // ── P4: plan mode state ──
  private planMode: boolean;
  private effectiveTools: ToolSchema[];

  // maxTurns <= 0 disables the cap (unlimited). Caller must accept runaway risk.
  /** The run's model refused and the run went on with MODEL_REFUSAL_FALLBACK_MODEL, here or before the checkpoint it resumed from. */
  private movedToFallback: boolean;
  // We track loop turns independently of usage.turns: some LLM gateways omit
  // `usage` (especially for streamed errors), in which case usage.turns stays
  // 0 and any reporting / quota driven by it would be wrong.
  private turnsExecuted = 0;

  constructor(messages: Message[], tools: ToolSchema[], opts: LoopOptions) {
    this.opts = opts;
    this.tools = tools;
    const { model, apiUrl, apiKey, maxTurns, router, onEvent, signal, userId, sessionId } = opts;
    this.model = opts.resumeFrom?.refusal_fallback_model ?? model;
    this.movedToFallback = opts.resumeFrom?.refusal_fallback_model !== undefined;
    this.apiUrl = apiUrl;
    this.apiKey = apiKey;
    this.maxTurns = maxTurns;
    this.router = router;
    this.onEvent = onEvent;
    this.signal = signal;
    this.userId = userId;
    this.sessionId = sessionId;
    this.depth = opts.depth ?? 0;
    this.waitMode = this.depth === 0 ? "timed+park" : "timed";
    this.rawMessageCount = messages.length;

    // --- Resume: pre-populate state from checkpoint ---
    const resumeFrom = opts.resumeFrom;
    this.workingMessages = resumeFrom
      ? [...resumeFrom.messages]
      : [...messages];

    this.textParts = resumeFrom ? [...resumeFrom.text_parts] : [];
    // Absent on an older checkpoint: what it carried is then all kept in the answer.
    this.toolTurnParts = new Set(resumeFrom?.tool_turn_parts);
    this.usage = resumeFrom
      ? { ...resumeFrom.usage }
      : { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, turns: 0 };
    this.errorCount = resumeFrom?.error_count ?? 0;
    // Restored beside its attempt count, not reset: the two are reported as one
    // run's `by_tool` / `by_tool_ok`, so carrying only the attempts would ship a
    // pair describing different spans. See CheckpointState.tool_ok_by_name for
    // why an absent field stays empty rather than being inferred.
    this.toolOkByName = resumeFrom?.tool_ok_by_name
      ? { ...resumeFrom.tool_ok_by_name }
      : {};
    this.toolCallsByName = resumeFrom
      ? { ...resumeFrom.tool_calls_by_name }
      : {};
    this.totalToolCalls = resumeFrom?.total_tool_calls ?? 0;
    this.setupCommands =
      resumeFrom?.setup_commands ? [...resumeFrom.setup_commands] : [];
    this.startTime = Date.now() - (resumeFrom?.elapsed_ms_before ?? 0);
    this.initialTurn = resumeFrom?.turns_completed ?? 0;
    const pending = resumeFrom?.pending_turn;
    if (pending && pending.turn === this.initialTurn && Array.isArray(pending.content)
      && pending.content.some((b) => (b as { type?: string })?.type === "tool_use")) {
      this.replayTurn = pending;
    }
    // Carried across the redelivery rather than re-inferred. See
    // CheckpointState.last_cache_use_at.
    this.lastCacheUseAt = resumeFrom?.last_cache_use_at;
    this.lastCheckpointAt = this.startTime;
    this.todoState = resumeFrom?.todo_state ? [...resumeFrom.todo_state] : [];
    this.rebuildsUsed = resumeFrom?.rebuilds_used ?? 0;
    this.recoveriesUsed = resumeFrom?.recoveries_used ?? 0;

    // Plan mode is an authorization latch, so it has to survive resume: a run
    // that already passed exit_plan_mode must not be re-locked, and one that
    // never did must not come back with write tools enabled. Checkpoints
    // written before plan_mode was persisted have it absent, and those fall
    // back to the request parameter — the pre-existing behaviour.
    this.planMode = resumeFrom?.plan_mode ?? opts.startInPlanMode ?? false;
    this.effectiveTools = this.buildEffectiveTools();

    // LLM session: constructed once per loop so per-user headers/retry state
    // don't leak across concurrent agent loops in the brain process. Which
    // wire protocol (Anthropic Messages vs OpenAI Chat Completions) this
    // speaks is decided once for the whole Brain deployment — see
    // config.ts LLM_API_STYLE and llm/index.ts getProvider(). maxRetries=2
    // (set inside each provider) lets the SDK absorb transient network noise
    // (DNS hiccups / ECONNRESET / 503), which previously surfaced as
    // `task.failed` after dozens of successful turns and forced the task to
    // restart from scratch via NATS redelivery. SDK retry only fires for
    // APIConnectionError + 408/409/429/5xx — it does NOT interfere with
    // sandbox-rebuild (which counts Hands tool errors, not LLM errors) or
    // with our turn-level abort/interrupt path.
    //
    // opts.llmSession is a test seam. Everything else the loop touches arrives
    // through LoopOptions, so this one call to a module-level singleton was the
    // only thing standing between this file and being testable at all.
    this.session = opts.llmSession ?? this.openSession(this.model);
    // Captured alongside the session because the cache metrics have to say
    // which wire produced each number: the two protocols differ in what they
    // report at all -- cache writes, and the TTL split -- so the same counter
    // means different things on each. They no longer differ on whether
    // `input_tokens` includes the cached portion; the provider normalizes that
    // now. Deployment-wide, so reading it once here is faithful -- the one
    // seam is opts.llmSession (tests only), which does not change the
    // configured protocol and therefore cannot mislabel a real deployment.
    this.wireProtocol = getProvider().name;
  }

  /** A session on `model`, on the run's gateway with the run's key and settings; the provider makes its requests what that model takes. */
  private openSession(model: string): LlmSession {
    return getProvider().createSession({
      model, apiUrl: this.apiUrl, apiKey: this.apiKey, userId: this.userId, sessionId: this.sessionId,
      effort: this.opts.effort, rollingCacheTtl: this.opts.rollingCacheTtl,
    });
  }

  /**
   * The completer for an approval card's summary. With HITL_SUMMARY_MODEL set it is a session on that
   * model on THIS run's gateway with THIS run's key (`this.apiKey`, already resolved by
   * resolveRequestLlmKey: the user's own key, or the platform key in proxy mode); no other key is in
   * scope here. The id the gateway pins a backend by is NOT the run's: see summarySessionId. Unset, it is
   * the run's own session, as it always was, with the run's own id.
   */
  private summaryCompleter(): Completer {
    this.summaryComplete ??= summaryCompleter({
      model: this.opts.hitlSummaryModel ?? HITL_SUMMARY_MODEL,
      // Read at each call: the run may have moved to another model since the first approval (`askModel`).
      runSession: { complete: (...args) => this.session.complete(...args) },
      open: (model) => getProvider().createSession({
        model, apiUrl: this.apiUrl, apiKey: this.apiKey, userId: this.userId,
        // Not the run's own id: this is a different model, and the gateway's session affinity keys on it.
        sessionId: summarySessionId(this.sessionId),
      }),
      onRefused: (_model, status) => metrics.onApprovalSummaryModelRefused(status),
    });
    return this.summaryComplete;
  }

  async run(): Promise<LoopResult> {
    logger.info({
      sessionId: this.sessionId, model: this.model, apiUrl: this.apiUrl,
      maxTurns: this.maxTurns, depth: this.depth,
      messageCount: this.rawMessageCount,
      toolCount: this.effectiveTools.length,
    }, "agent-loop.start");

    let ended = false;
    let turn = this.initialTurn;
    for (; this.maxTurns <= 0 || turn < this.maxTurns + this.initialTurn; turn++) {
      if (this.opts.turnPool && !this.signal?.aborted && !takePooledTurn(this.opts.turnPool)) break;
      this.turnsExecuted = turn + 1 - this.initialTurn;
      if (this.signal?.aborted) break;
      ended = await this.runTurn(turn);
      if (ended) break;
    }
    // The reply at the cap is a model turn as well: under a pool, only when one is left.
    if (!ended && (this.depth > 0 || this.opts.reportAtTurnCap === true) && !this.signal?.aborted
      && (!this.opts.turnPool || takePooledTurn(this.opts.turnPool))) await this.reportAtTurnCap(turn);

    logger.info({
      sessionId: this.sessionId,
      turnsExecuted: this.turnsExecuted,
      totalToolCalls: this.totalToolCalls,
      errorCount: this.errorCount,
      elapsedMs: Date.now() - this.startTime,
      finalTextLen: this.textParts.join("").length,
    }, "agent-loop.finished");

    const answerText = answerWithoutNotes(this.textParts, this.toolTurnParts, this.closingText);
    return {
      finalText: this.textParts.join("\n").trim(),
      ...(answerText !== undefined ? { answerText } : {}),
      tokenUsage: this.usage,
      // Under a pool the run's turns are every turn taken from it, its sub-agents' included (`TurnPool`).
      turns: this.opts.turnPool && this.depth === 0 ? this.opts.turnPool.used : this.turnsExecuted,
      errorCount: this.errorCount,
      toolStats: {
        total_calls: this.totalToolCalls, error_calls: this.errorCount,
        by_tool: this.toolCallsByName, by_tool_ok: this.toolOkByName,
        first_ok_ms: this.toolFirstOkMs, last_ok_ms: this.toolLastOkMs,
      },
      elapsedMs: Date.now() - this.startTime,
    };
  }

  /**
   * A sub-agent's one text-only reply after its last allowed turn ended without an answer (see TURN_CAP_NOTICE); a top-level loop's too,
   * when its run asked for it (`LoopOptions.reportAtTurnCap`).
   */
  private async reportAtTurnCap(turn: number): Promise<void> {
    this.workingMessages.push({ role: "user", content: TURN_CAP_NOTICE });
    const { content, usage, refusedToolCalls, refusalCategory } = await this.askModel(turn, Date.now());
    this.usage.input_tokens += usage.input_tokens;
    this.usage.output_tokens += usage.output_tokens;
    this.usage.cache_read += usage.cache_read;
    this.usage.cache_create += usage.cache_create;
    this.usage.turns++;
    const text = content
      .filter((b: any) => b.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text as string)
      .join("\n")
      .trim();
    const ignoredToolCalls = content.filter((b: any) => b.type === "tool_use").length;
    logger.info({ turn, sessionId: this.sessionId, depth: this.depth, textLen: text.length, ignoredToolCalls, refusalCategory }, "agent-loop.turn_cap_report");
    if (text) {
      this.textParts.push(text);
      this.workingMessages.push({ role: "assistant", content: [{ type: "text", text }] });
      await this.onEvent({ type: "AssistantMessage", data: { content: [{ type: "text", text }] } });
    }
    // As for any other turn: what was said before a refused call is shown, and is not a report.
    if (refusedToolCalls) throw new ModelRefusedError(true);
  }

  private buildEffectiveTools(): ToolSchema[] {
    let filtered = this.tools;
    if (this.depth >= SUB_AGENT_MAX_DEPTH) {
      filtered = filtered.filter((t) => t.name !== "task");
    }
    if (this.planMode) {
      filtered = filtered.filter((t) => PLAN_MODE_ALLOWLIST.has(t.name));
    } else {
      // Only a run in plan mode can leave it. Offered to every other run it was
      // a tool whose one effect was an automatic "Plan accepted".
      filtered = filtered.filter((t) => t.name !== "exit_plan_mode");
    }
    return filtered;
  }

  private runIdentityKeyFor(site: "approval" | "background_command"): RunIdentity["key"] | undefined {
    const key = this.opts.runIdentity?.key;
    const ownsSlot = this.waitMode === "timed+park";
    if (!key) {
      if (ownsSlot) {
        metrics.onParkKeyUnusable(site, "absent");
        logger.warn({ site, sessionId: this.sessionId }, "park.key_unavailable");
      }
      return undefined;
    }
    if (ownsSlot && !isTrackedRun(key)) {
      metrics.onParkKeyUnusable(site, "untracked");
      logger.warn({ site, sessionId: this.sessionId, runIdentityKey: key }, "park.key_untracked");
    }
    return key;
  }

  /**
   * Whether a `wait` on this shell can block, from a non-consuming read.
   *
   * Only a class this sandbox still owes an exit event for can: the ones in
   * BLOCKING_SHELL_CLASSES, and `ended_unreaped` inside the window where the
   * collecting process is alive and the event is pending. Everything else --
   * finished, lost, unknown, an exit whose collector is gone -- is already
   * settled and is answered at once, so no slot is released for it.
   */
  private async waitCanBlock(input: Record<string, unknown>): Promise<boolean> {
    const shellId = input.shell_id;
    if (typeof shellId !== "string" || !shellId) return false;
    const probe = await this.router.classifyShell(shellId);
    return BLOCKING_SHELL_CLASSES.has(probe.shellClass)
      || (probe.shellClass === "ended_unreaped" && probe.collectorLive);
  }

  private async emitSandboxStatus(
    status: string,
    extra: Record<string, unknown> = {},
    throttleMs = 0,
  ): Promise<void> {
    if (throttleMs > 0) {
      const key = `${status}:${String((extra as Record<string, unknown>).tool ?? "")}`;
      const now = Date.now();
      const prev = this.lastSandboxStatusAt.get(key) ?? 0;
      if (now - prev < throttleMs) return;
      this.lastSandboxStatusAt.set(key, now);
    }
    await this.onEvent({ type: "sandboxStatus", status, ...extra });
  }

  /**
   * Announce a recovery step without letting the announcement decide the
   * outcome. The status stream is telemetry, but it reaches JetStream, and a
   * publish there fails transiently often enough that the KV write in
   * task-runner guards against it. Left unguarded here, a throw while
   * reporting a repair that already happened falls into the failure handler
   * below: it charges a second budget unit for one recovery, records a
   * `failed` decision for a sandbox that works, and hands the model a "could
   * not be recovered" notice for a client it is holding and can use. The same
   * throw on the failure and exhausted paths swallows the only notice the
   * model gets, and on the `recovering` path it aborts the repair before it
   * is attempted.
   */
  private async emitRecoveryStatus(
    status: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    try {
      await this.emitSandboxStatus(status, extra);
    } catch (err) {
      logger.warn(
        { err, sessionId: this.sessionId, status },
        "sandbox.recovery.status_emit_failed",
      );
    }
  }

  /**
   * Count a Hands MCP network error toward an in-flight recovery attempt.
   *
   * Counting is all this does. It used to probe the container first and, when
   * the container answered, reset the count to zero -- so an error class that
   * always took that branch could never reach the threshold, and a sandbox
   * whose tool server had died inside a live container produced an unbounded
   * run of these notices and no attempt to fix anything. Whether the container
   * is worth keeping is a question for the recovery itself, which has to ask it
   * anyway before destroying anything, and asking it in two places with two
   * answers was the other half of the problem.
   */
  private async noteSandboxNetworkError(err: unknown, toolName: string): Promise<void> {
    if (this.depth !== 0 || !this.opts.recreateHands) return;
    if (!isSandboxTool(toolName) || !isHandsNetworkError(err)) return;
    const reason = handsNetworkErrorReason(err);
    const errText = String((err as { message?: string })?.message || err).slice(0, 300);
    this.consecutiveSandboxErrors++;
    this.recoveryPending ||= this.consecutiveSandboxErrors >= SANDBOX_REBUILD_THRESHOLD;
    // Two moments in a failing batch carry information; the rest is repetition
    // of the first. The opening error says the sandbox stopped answering, and
    // the one that reaches the threshold says a repair is about to run --
    // that one goes out whatever the window says, because it is the event a
    // reader is waiting for. `=== threshold` and not `>=`: every later call in
    // the same batch is past it, and letting those through is the flood this
    // window exists to stop.
    const crossesThreshold = this.consecutiveSandboxErrors === SANDBOX_REBUILD_THRESHOLD;
    await this.emitSandboxStatus(
      "tool_unreachable",
      {
        tool: toolName,
        reason,
        consecutive_errors: this.consecutiveSandboxErrors,
        threshold: SANDBOX_REBUILD_THRESHOLD,
        message: errText,
      },
      crossesThreshold ? 0 : 5_000,
    );
  }

  /**
   * Try to make the sandbox usable again, after a tool batch.
   *
   * After the batch rather than during it, so a recovery cannot pull the
   * sandbox out from under tool calls that are still running in parallel. The
   * notice must be a `text` block, not a `tool_result`: Claude rejects a
   * tool_result whose tool_use_id does not match the preceding assistant
   * message.
   */
  private async maybeRecoverSandbox(
    results: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (!this.recoveryPending || !this.opts.recreateHands || this.depth !== 0) return;
    this.recoveryPending = false;
    this.consecutiveSandboxErrors = 0;
    // A cancelled task must not provision anything. Session cleanup stops the
    // task and destroys its sandbox concurrently -- on different replicas, so
    // in no fixed order -- and a teardown that lands first looks exactly like
    // a dead sandbox from in here: the tool calls fail with connection errors
    // and trip this rebuild. Checking the signal rather than the ordering
    // makes the race moot.
    if (this.signal?.aborted) {
      logger.info({ sessionId: this.sessionId }, "sandbox.recovery.skipped_aborted");
      results.push({
        type: "text",
        text: "Sandbox was unreachable, and this task has been cancelled — not rebuilding.",
      });
      return;
    }
    const exhausted = this.recoveryRefusal ?? this.exhaustedBudget();
    if (exhausted) {
      await this.noteRecoveryExhausted(results, exhausted);
      return;
    }
    await whileRecovering(this.opts.runIdentity?.key, () => this.performSandboxRecovery(results));
  }

  /** Stop before probing only when neither kind of recovery remains available. */
  private exhaustedBudget(): { kind: string; used: number; max: number } | null {
    const rebuildExhausted = this.rebuildsUsed >= SANDBOX_REBUILD_MAX_PER_TASK;
    const recoveryExhausted = this.recoveriesUsed >= SANDBOX_RECOVERY_MAX_PER_TASK;
    if (!rebuildExhausted || !recoveryExhausted) return null;
    return { kind: "recovery", used: this.recoveriesUsed, max: SANDBOX_RECOVERY_MAX_PER_TASK };
  }

  private async noteRecoveryExhausted(
    results: Array<Record<string, unknown>>,
    budget: { kind: string; used: number; max: number },
    refusal?: string,
  ): Promise<void> {
    // A permanent refusal has no count to quote. Reusing the budget wording
    // here would tell the model the sandbox "has been replaced 0 time(s)",
    // which is both false and the wrong instruction -- the fix is upstream,
    // not a retry.
    const msg = refusal
      ? `${refusal} No further recovery will be attempted for this task.`
      : budget.kind === "rebuild"
      ? `The sandbox has been replaced ${budget.used} time(s) and keeps failing, `
        + `so it will not be replaced again. Report what you have completed; the `
        + `user will need to retry.`
      : `The sandbox has been repaired ${budget.used} time(s) without any tool `
        + `call succeeding afterwards, so no further attempts will be made. `
        + `Sandbox tools will keep failing -- report what you have completed `
        + `rather than retrying.`;
    logger.error(
      { sessionId: this.sessionId, budget: budget.kind, used: budget.used, max: budget.max },
      "sandbox.recovery.exhausted",
    );
    metrics.onSandboxRecoveryDecision("exhausted");
    await this.emitRecoveryStatus("recovery_exhausted", {
      budget: budget.kind,
      attempt: budget.used,
      max: budget.max,
      message: msg,
    });
    results.push({ type: "text", text: msg });
  }

  private async performSandboxRecovery(
    results: Array<Record<string, unknown>>,
  ): Promise<void> {
    const t0 = Date.now();
    await this.emitRecoveryStatus("recovering", {
      rebuilds_used: this.rebuildsUsed,
      recoveries_used: this.recoveriesUsed,
    });
    try {
      const allowance: HandsRecoveryAllowance = {
        rebuild: this.rebuildsUsed < SANDBOX_REBUILD_MAX_PER_TASK,
        nondestructive: this.recoveriesUsed < SANDBOX_RECOVERY_MAX_PER_TASK,
      };
      const outcome = asRecreateHandsResult(await this.opts.recreateHands!(allowance));
      // Swap the client in regardless of which repair happened: even when the
      // sandbox was left alone, the client may be a fresh one, and the router
      // and the hooks must never be left holding the discarded object.
      this.router.setHands(outcome.hands);
      this.opts.hands = outcome.hands;
      this.opts.hooks?.setHands(outcome.hands);
      const elapsedMs = Date.now() - t0;
      if (outcome.action === "rebuilt") this.rebuildsUsed++;
      else this.recoveriesUsed++;
      metrics.onSandboxRecoveryDecision(outcome.action);
      logger.warn(
        {
          sessionId: this.sessionId,
          action: outcome.action,
          detail: outcome.detail,
          rebuildsUsed: this.rebuildsUsed,
          recoveriesUsed: this.recoveriesUsed,
          elapsedMs,
        },
        "sandbox.recovery.done",
      );
      await this.emitRecoveryStatus(`recovery_${outcome.action}`, {
        detail: outcome.detail,
        elapsed_ms: elapsedMs,
      });
      results.push({ type: "text", text: RECOVERY_NOTICE[outcome.action] });
    } catch (e: any) {
      const elapsedMs = Date.now() - t0;
      if (e instanceof HandsRecoveryRefused) {
        // Nothing about the next batch changes this answer, so remember it and
        // stop asking: without the latch each batch pays for another probe to
        // be told the same thing, and repeats the same notice to the model.
        const refusal = { kind: "refused", used: 0, max: 0 };
        this.recoveryRefusal = refusal;
        await this.noteRecoveryExhausted(results, refusal, e.message);
        return;
      }
      if (e instanceof HandsRecoveryBudgetExhausted) {
        const used = e.kind === "rebuild" ? this.rebuildsUsed : this.recoveriesUsed;
        const max = e.kind === "rebuild"
          ? SANDBOX_REBUILD_MAX_PER_TASK
          : SANDBOX_RECOVERY_MAX_PER_TASK;
        // Latched, because without it the next batch pays for the same probe
        // and reaches the same refusal. Note what this costs: the latch is
        // consulted without regard to which budget refused, so a rebuild
        // refused while the container was dead also stops the untouched repair
        // budget being used if the container later comes back. Removing the
        // latch is not the fix -- this branch charges neither counter, so the
        // loop would then re-probe every batch until maxTurns. Bounding total
        // recovery attempts would let both be true at once; that is a design
        // change, and it is written up rather than smuggled in here.
        this.recoveryRefusal = { kind: e.kind, used, max };
        await this.noteRecoveryExhausted(results, { kind: e.kind, used, max });
        return;
      }
      // A throw is the recovery declining to act, not a silent no-op: the
      // clearest case is a DAG node refusing to destroy a sandbox it inherited.
      // It still counts, or the refusal repeats every batch.
      //
      // Which budget it counts against is the recovery's to say. A rebuild that
      // was entered and failed has spent the sandbox whether or not it produced
      // a client, so it is charged to the rebuild budget; everything else was
      // refused or repaired without destroying anything.
      const rebuildAttempt = e instanceof HandsRebuildFailed;
      if (rebuildAttempt) this.rebuildsUsed++;
      else this.recoveriesUsed++;
      metrics.onSandboxRecoveryDecision("failed");
      logger.error(
        {
          err: e,
          sessionId: this.sessionId,
          attempted: rebuildAttempt ? "rebuild" : "nondestructive",
          rebuildsUsed: this.rebuildsUsed,
          recoveriesUsed: this.recoveriesUsed,
          elapsedMs,
        },
        "sandbox.recovery.failed",
      );
      await this.emitRecoveryStatus("recovery_failed", {
        attempt: rebuildAttempt ? this.rebuildsUsed : this.recoveriesUsed,
        max: rebuildAttempt ? SANDBOX_REBUILD_MAX_PER_TASK : SANDBOX_RECOVERY_MAX_PER_TASK,
        elapsed_ms: elapsedMs,
        error: e?.message || String(e),
      });
      results.push({
        type: "text",
        text: `The sandbox could not be recovered: ${e?.message || e}. Sandbox `
          + `tools will keep failing until this is resolved.`,
      });
    }
  }

  /**
   * The state a checkpoint carries, as of now. Shared by the turn-boundary
   * checkpoint and the turn journal so the two cannot drift apart.
   */
  private snapshotState(turnsCompleted: number): CheckpointState {
    return {
      // A snapshot, like every other field in this literal. workingMessages
      // is mutated in place -- compaction does `length = 0` then pushes the
      // replacement -- so handing over the live array lets the writer
      // serialize a conversation from after the counters beside it were
      // read. The deep copy the checkpoint redactor used to make hid this;
      // it does not run on this path any more.
      messages: this.workingMessages.slice(),
      last_cache_use_at: this.lastCacheUseAt,
      turns_completed: turnsCompleted,
      usage: { ...this.usage },
      text_parts: [...this.textParts],
      tool_turn_parts: [...this.toolTurnParts],
      error_count: this.errorCount,
      tool_calls_by_name: { ...this.toolCallsByName },
      tool_ok_by_name: { ...this.toolOkByName },
      total_tool_calls: this.totalToolCalls,
      elapsed_ms_before: Date.now() - this.startTime,
      setup_commands: [...this.setupCommands],
      plan_mode: this.planMode,
      todo_state: [...this.todoState],
      rebuilds_used: this.rebuildsUsed,
      recoveries_used: this.recoveriesUsed,
      ...(this.movedToFallback ? { refusal_fallback_model: this.model } : {}),
      ...(this.opts.steer?.state().length ? { steered: this.opts.steer.state() } : {}),
      ...(this.sandboxServers.length ? { sandbox_servers: this.sandboxServers } : {}),
      ...(this.mcpServers.length ? { mcp_servers: this.mcpServers } : {}),
    };
  }

  /** The names of the run's Agent Sandbox MCP servers: those connected or configured now, and those of the checkpoint it resumed from. */
  private get sandboxServers(): string[] {
    const connected = [...this.opts.platformMcpClients ?? []].filter(([, c]) => c.sandbox).map(([name]) => name);
    return [...new Set([...this.opts.resumeFrom?.sandbox_servers ?? [], ...this.opts.mcpServerNames?.sandbox ?? [], ...connected])];
  }

  /** All configured MCP server names for this run, used to disambiguate prefix-overlapping server names in checkpoints. */
  private get mcpServers(): string[] {
    const connected = [...this.opts.platformMcpClients?.keys() ?? []];
    return [...new Set([...this.opts.resumeFrom?.mcp_servers ?? [], ...this.opts.mcpServerNames?.all ?? [], ...connected])];
  }

  /** The text with the run's collected Agent Sandbox values hidden wherever they appear. */
  private hidden(text: string): string {
    return this.opts.sandboxValues ? redactExactSecrets(text, this.opts.sandboxValues.joined([])) : text;
  }

  /** A log preview of the text, with the run's collected Agent Sandbox values hidden. */
  private preview(text: string, max: number): string {
    return safePreview(this.hidden(text), max);
  }

  /** Whether a call is journalled: anything at the top level that is not a plain read. */
  private journalsCall(toolName: string): boolean {
    return this.depth === 0
      && this.opts.onTurnJournal !== undefined
      && !PARALLEL_READ_TOOLS.has(toolName)
      && this.opts.parallelTools?.allows(toolName) !== true;
  }

  /**
   * Answer a call of a replayed turn from its journal, if the journal has
   * anything to say about it. A recorded result is returned as it was; a call
   * that had started and recorded nothing is not made again (`PendingTurn`).
   * Returns false for a call the interrupted attempt never dispatched, which
   * then runs as usual.
   */
  private answerFromJournal(toolId: string, toolName: string, resultByToolId: Map<string, string>): boolean {
    const replay = this.replayTools;
    if (!replay) return false;
    const recorded = replay.results.get(toolId);
    if (recorded !== undefined) {
      resultByToolId.set(toolId, recorded);
      logger.info({ sessionId: this.sessionId, toolName, toolId }, "tool.replayed_from_journal");
      return true;
    }
    if (replay.started.has(toolId)) {
      resultByToolId.set(toolId, INTERRUPTED_TOOL_RESULT);
      logger.warn({ sessionId: this.sessionId, toolName, toolId }, "tool.replay_interrupted_not_repeated");
      return true;
    }
    return false;
  }

  /** Record that a journalled call is about to be dispatched. */
  private async journalStart(toolId: string): Promise<void> {
    const seed = this.journalSeed;
    if (!seed) return;
    this.journal ??= { ...seed, inflight: new Set(), ambiguous: new Set(), chain: Promise.resolve() };
    this.journal.inflight.add(toolId);
    await this.writeJournal();
  }

  /**
   * Record how a journalled call ended. `ambiguous` is a call cut off by the
   * abort: its error says nothing about whether it took effect, so it stays
   * recorded as started rather than as a result a resumed run would act on.
   */
  private async journalDone(toolId: string, result: string, ambiguous: boolean): Promise<void> {
    const j = this.journal;
    if (!j || !j.inflight.delete(toolId)) return;
    if (ambiguous) j.ambiguous.add(toolId);
    else j.resultByToolId.set(toolId, result);
    await this.writeJournal();
  }

  /** Withdraw a call that is known not to have run (its delivery is being retried whole). */
  private async journalForget(toolId: string): Promise<void> {
    const j = this.journal;
    if (!j || !j.inflight.delete(toolId)) return;
    await this.writeJournal();
  }

  private async writeJournal(): Promise<void> {
    const j = this.journal;
    const sink = this.opts.onTurnJournal;
    if (!j || !sink) return;
    const results: Record<string, string> = {};
    for (const [id, r] of j.resultByToolId) {
      if (r !== CANCELLED_TOOL_RESULT && !j.inflight.has(id) && !j.ambiguous.has(id)) results[id] = r;
    }
    // Taken now, not when the write runs: the chain may hold it behind an
    // earlier write, and the counters keep moving.
    const state: CheckpointState = {
      ...this.snapshotState(j.turn),
      pending_turn: {
        turn: j.turn,
        content: j.content,
        stop_reason: j.stopReason,
        results,
        started: [...j.inflight, ...j.ambiguous],
      },
    };
    const write = j.chain.then(() => sink(state)).catch((err: unknown) => {
      // Best effort, like the boundary checkpoint: a store that cannot be
      // written does not stop the run. A resume then goes back to the last
      // state that did land, as it did before the journal existed.
      logger.warn({ err, sessionId: this.sessionId, turn: j.turn }, "turn_journal.write_failed");
    });
    j.chain = write;
    await write;
  }

  /** Whether the model can be asked again after this turn. Asked when it matters: a tool call can use up the run's pool. */
  private hasNextTurn(turn: number): boolean {
    return !(this.maxTurns > 0 && turn + 1 >= this.maxTurns + this.initialTurn)
      && !(this.opts.turnPool !== undefined && this.opts.turnPool.left <= 0);
  }

  /** Put what the user has sent since the last call into the conversation, after `before`. Returns whether anything came. */
  private async takeSteered(turn: number, notice: string, before: Message[] = []): Promise<boolean> {
    const inbox = this.opts.steer;
    if (!inbox || this.depth !== 0 || this.signal?.aborted || !this.hasNextTurn(turn)) return false;
    const fresh = await inbox.next(this.signal);
    if (!fresh.length) return false;
    const ids = fresh.map((m) => m.id);
    logger.info({ sessionId: this.sessionId, ids }, "agent-loop.steered");
    await this.onEvent({ type: "statusUpdate", agentStatus: "running", event: "message_read", ids });
    this.workingMessages.push(...before, { role: "user", content: `${notice}\n\n${fresh.map((m) => m.content).join("\n\n")}` });
    inbox.take(fresh);
    return true;
  }

  /** Write the checkpoint of a turn that is complete, for a run that goes on. */
  private async checkpoint(turn: number): Promise<void> {
    if (!this.opts.onCheckpoint) return;
    // lastCheckpointAt only advances on success. Advancing it unconditionally
    // made a failing checkpoint look like a fresh one, so the wall-clock
    // fallback stopped retrying and the run kept going with no durable state.
    try {
      await this.opts.onCheckpoint(this.snapshotState(turn + 1));
      this.lastCheckpointAt = Date.now();
    } catch (e) {
      logger.error({ err: e, sessionId: this.sessionId, turn },
        "checkpoint.write_failed");
    }
  }

  /** One full loop iteration: LLM call → tool dispatch → bookkeeping.
   *  Returns true when the caller's `for` loop should break (end_turn / no
   *  tool calls), false to continue to the next turn. */
  private async runTurn(turn: number): Promise<boolean> {
    // Rebuild tool list each turn (planMode may have changed via exit_plan_mode)
    this.effectiveTools = this.buildEffectiveTools();

    const turnStart = Date.now();
    // A turn interrupted part-way through its tool calls is finished from its
    // journal: the model already answered it, and asking again is what made
    // a resumed run repeat a call that had left the process (`PendingTurn`).
    // Its usage, text and cache accounting were counted by the attempt that
    // made the call, and are in the checkpoint this run resumed from.
    const replay = this.replayTurn?.turn === turn ? this.replayTurn : undefined;
    this.replayTurn = undefined;
    const streamResult: Awaited<ReturnType<LlmSession["streamTurn"]>> = replay
      ? {
        content: replay.content as Awaited<ReturnType<LlmSession["streamTurn"]>>["content"],
        stopReason: replay.stop_reason as Awaited<ReturnType<LlmSession["streamTurn"]>>["stopReason"],
        usage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0 },
        firstByteMs: 0,
        // Journaled by a brain that still ran the calls of a refused turn: the ones not made yet are not made here.
        ...(replay.stop_reason === "refusal" || replay.stop_reason === "content_filter" ? { refusedToolCalls: true } : {}),
      } as Awaited<ReturnType<LlmSession["streamTurn"]>>
      : await this.askModel(turn, turnStart);
    if (replay) {
      this.replayTools = { results: new Map(Object.entries(replay.results ?? {})), started: new Set(replay.started ?? []) };
      logger.info(
        { turn, sessionId: this.sessionId, recorded: this.replayTools.results.size, started: this.replayTools.started.size },
        "agent-loop.turn_replayed",
      );
    }
    const { content, stopReason, usage: turnUsage, firstByteMs, routedModel, refusalCategory } = streamResult;
    logger.info(
      {
        turn, sessionId: this.sessionId, firstByteMs, elapsedMs: Date.now() - turnStart,
        blocks: content.length, stopReason, refusalCategory,
        routedModel,
      },
      "agent-loop.stream.done",
    );

    // Accumulate token usage across turns. A replayed turn's was counted by the attempt that made the call.
    if (!replay) this.countCall(streamResult);

    // Cache accounting, per turn. Before this, the only place cache_read and
    // cache_create reached anybody was the terminal ResultMessage -- and the
    // long-running monitor sessions that this cost the most never reach one,
    // so Brain was structurally blind to its own headline number for the exact
    // workload that broke.
    // How big was this prompt? A provider that reports nothing is a different
    // fact from one reporting zero, and `??` cannot separate them because 0 is
    // not nullish. It matters because compaction is the only context-size
    // guard here: with no number to compare, the guard cannot fire and the run
    // continues with nothing watching it -- indistinguishable from a healthy
    // run until the context window rejects a request. Recorded before the
    // end_turn return below, because the measurement is true of every turn,
    // not only the ones that continue.
    this.promptTokensThisTurn = streamResult.promptTokens ?? turnUsage.input_tokens;
    if (!replay && streamResult.promptTokens === undefined && turnUsage.input_tokens === 0) {
      metrics.onPromptSizeUnknown();
      logger.warn({ turn, sessionId: this.sessionId, routedModel }, "agent-loop.prompt_size_unknown");
    }

    const cacheReport = streamResult.cacheReport;

    // Did the entry we wrote survive the gap?
    //
    // The provider-reported TTL says what the gateway CLAIMS it wrote, and on
    // some transports it does not say even that -- the OpenAI-shaped streaming
    // response carries no ephemeral breakdown at all, so a 1h request answered
    // with a 5m entry is invisible there. This asks the question the TTL label
    // is a proxy for, and asks it of behaviour instead of of a claim: we wrote
    // an entry, we came back with the same prefix, and nothing was read.
    //
    // Split by how long the gap was, because the two causes are different
    // problems. Past five minutes it is consistent with an entry shorter-lived
    // than the one we asked for. Inside five minutes the TTL is not the
    // suspect and the prefix is -- a tool list that changed, a backend switch,
    // an eviction.
    //
    // Guarded on three things that make a miss legitimate rather than a
    // symptom: markers actually went out this turn, we have written something
    // to miss, and compaction did not just rewrite the prefix out from under
    // us.
    if (
      cacheReport?.enabled
      && (cacheReport.breakpointsSent ?? 0) > 0
      // The response has to have SAID zero. `cache_read` defaults to zero, so
      // a gateway that drops its final usage chunk produces the same number as
      // a genuine miss -- and blaming the cache for a turn we could not
      // measure is the shape of the incident this whole change exists to fix.
      // `reported` was built to tell those apart; it has to be consumed.
      && (cacheReport.reported ?? []).includes("cache_read")
      && turnUsage.cache_read === 0
      // An entry has to have existed. This used to fall back to
      // `initialTurn > 0` when the timestamp was unset, so that a redelivery
      // resumed on another pod -- which arrives with nothing in memory -- was
      // not written off as a cold start. That fallback was too coarse. It also
      // fired for a resumed run that had just compacted, where the timestamp is
      // cleared precisely because the entry is gone, and for one whose markers
      // had been refused before the interruption. Both were counted as losses
      // that never had anything to lose, and the guards meant to prevent that
      // -- `cacheReport.enabled` above and the compaction clear -- were being
      // routed around by the very disjunct added to catch resumes.
      //
      // The timestamp now survives the redelivery inside the checkpoint, so
      // this is answered with evidence rather than a proxy. A checkpoint
      // written before that field existed leaves it unset, which under-reports
      // instead of inventing.
      && this.lastCacheUseAt !== undefined
    ) {
      const gapMs = turnStart - this.lastCacheUseAt;
      // `>=`, so a gap of exactly the TTL reads as expiry. At that point the
      // lifetime the deployment paid for has fully elapsed and expiry is a
      // complete explanation for the miss; "under_ttl" is the label that says
      // the lifetime is NOT the suspect, and pointing an investigation at the
      // prefix on the one gap expiry accounts for exactly is the kind of
      // wrong-first-guess this whole branch is about.
      const gap = gapMs >= CONFIGURED_CACHE_TTL_MS ? "over_ttl" : "under_ttl";
      metrics.onCacheEntryLost(gap);
      // Everything needed to tell the three causes apart, on the one turn that
      // can still tell them apart -- the next turn re-plans and the evidence is
      // gone. The counter says a read was lost; it cannot say why, and the
      // three answers want different fixes:
      //
      //   cacheCreate > 0        the prefix was rewritten, not dropped. Cost is
      //                          a write instead of a read, not a full-price
      //                          prompt, which is why the bill does not show it.
      //   rollingMaxGap large    the chain broke: two ROLLING markers further
      //                          apart than the lookback, which one turn
      //                          appending many blocks opens in a single step.
      //                          Ours. `anchorGap` is logged beside it and is
      //                          NOT this: the distance from the anchor to the
      //                          first rolling marker is planCacheBreakpoints'
      //                          own geometry (ROLLING_TARGET x
      //                          MAX_STRIDE_BLOCKS), so it grows with the
      //                          conversation and is identical on the healthy
      //                          turns. Folding it into one maximum, as this
      //                          did, made every long conversation report a
      //                          broken chain: the field read the same on the
      //                          hits as on the losses, because it was
      //                          measuring the conversation's length, and it
      //                          sent the first investigation after the wrong
      //                          cause.
      //   neither                the entry was not where we left it -- eviction,
      //                          or a gateway that routed to a backend without
      //                          it. Not ours, and the gateway has to answer.
      //
      // `markerBlockOffsets` is absent on providers that cannot report it, and
      // an absent measurement must not read as a zero-width gap.
      const offsets = cacheReport.markerBlockOffsets;
      const blocks = cacheReport.promptBlocks;
      const { anchorGap, rollingMaxGap } = cacheChainGaps(offsets, blocks);
      logger.warn(
        {
          turn,
          sessionId: this.sessionId,
          gapMs,
          gap,
          routedModel,
          breakpointsSent: cacheReport.breakpointsSent,
          markerBlockOffsets: offsets,
          promptBlocks: blocks,
          rollingMaxGap,
          anchorGap,
          upstreamHeaders: cacheReport.upstreamHeaders,
          cacheCreate: turnUsage.cache_create,
          inputTokens: turnUsage.input_tokens,
          promptTokens: streamResult.promptTokens,
          reported: cacheReport.reported,
          ttl5m: cacheReport.createdEphemeral5m,
          ttl1h: cacheReport.createdEphemeral1h,
        },
        "agent-loop.cache_entry_lost",
      );
    }
    // Last USE, not last write, and anchored at the request rather than the
    // response. A read refreshes the entry's lifetime, so a session that keeps
    // hitting keeps its entry alive however long it runs -- timing from the
    // original write would call that session's first real miss "over_ttl"
    // because the write happened hours ago. And the gateway's clock starts
    // when it receives the prompt, so timing from the response charges this
    // turn's own generation time to the gap.
    if (turnUsage.cache_create > 0 || turnUsage.cache_read > 0) {
      this.lastCacheUseAt = turnStart;
      // Tell the caller now rather than at the next checkpoint: the tool batch
      // that follows this line is exactly the window a SIGTERM would land in.
      this.opts.onCacheUse?.(turnStart);
    }

    // Per-turn token stats + output throughput
    const turnElapsedMs = Date.now() - turnStart;
    const generationMs = turnElapsedMs - (firstByteMs || 0);
    const turnOutputTps = generationMs > 0 ? turnUsage.output_tokens / generationMs * 1000 : 0;
    const totalElapsedMs = Date.now() - this.startTime;
    const avgOutputTps = totalElapsedMs > 0 ? this.usage.output_tokens / totalElapsedMs * 1000 : 0;
    const turnTokenStats = {
      turn,
      turn_input_tokens: turnUsage.input_tokens,
      turn_output_tokens: turnUsage.output_tokens,
      turn_output_tps: Math.round(turnOutputTps * 10) / 10,
      turn_first_byte_ms: firstByteMs,
      cumulative_input_tokens: this.usage.input_tokens,
      cumulative_output_tokens: this.usage.output_tokens,
      cumulative_turns: this.usage.turns,
      turn_cache_read_tokens: turnUsage.cache_read,
      turn_cache_create_tokens: turnUsage.cache_create,
      cumulative_cache_read_tokens: this.usage.cache_read,
      cumulative_cache_create_tokens: this.usage.cache_create,
      cache_breakpoints_sent: cacheReport?.breakpointsSent ?? 0,
      ...(cacheReport?.createdEphemeral5m !== undefined
        ? { turn_cache_create_5m: cacheReport.createdEphemeral5m } : {}),
      ...(cacheReport?.createdEphemeral1h !== undefined
        ? { turn_cache_create_1h: cacheReport.createdEphemeral1h } : {}),
      avg_output_tps: Math.round(avgOutputTps * 10) / 10,
      ...(routedModel ? { routed_model: routedModel } : {}),
    };
    this.turnText = content.filter((b: any) => b.type === "text").map((b: any) => String(b.text ?? "")).join(" ");
    // A replayed turn's text was published, and kept, by the attempt that
    // received it.
    // Short names are renamed first, so the pre-collection below and the text published after it see the full names.
    this.nameOfferedTools(content.filter((b: any) => b.type === "tool_use"));
    // Pre-collect Agent Sandbox tool-call arguments before publishing turn text or tool-start events.
    if (this.opts.sandboxValues) {
      for (const b of content) {
        if ((b as any).type === "tool_use" && typeof (b as any).name === "string"
          && isSandboxMcpTool(this.opts.platformMcpClients, (b as any).name, this.sandboxServers, this.mcpServers)) {
          this.opts.sandboxValues.add((b as any).name, (b as any).input);
        }
      }
    }
    const toolTurn = content.some((b: any) => b.type === "tool_use");
    const firstPart = this.textParts.length;
    for (const b of replay ? [] : content) {
      if ((b as any).type === "text") {
        const text = (b as any).text as string;
        if (toolTurn) this.toolTurnParts.add(this.textParts.length);
        this.textParts.push(text);
        // The model reproduces whatever it was shown, so its output can carry a
        // credential the agent read out of a file moments earlier.
        logger.info({ turn, sessionId: this.sessionId, textLen: text.length, textPreview: this.preview(text, 500) }, "llm.text_block");
        await this.onEvent({ type: "AssistantMessage", data: { content: [b] }, ...turnTokenStats });
      } else if ((b as any).type === "thinking") {
        logger.info({ turn, sessionId: this.sessionId, thinkingLen: ((b as any).thinking || "").length }, "llm.thinking_block");
        await this.onEvent({ type: "ThinkingMessage", data: { content: [b] }, ...turnTokenStats });
      }
    }
    // A tool-only turn emits nothing, deliberately.
    //
    // It used to emit an AssistantMessage with empty content, so the client
    // could see the backend on a turn with no text. Twice that fired far wider
    // than intended: first gated on `routedModel` being set, which every
    // upstream satisfies, then on the model having come from the LiteLLM
    // header, which turns out to be every deployment behind LiteLLM v1.96.2
    // (see llm/routed-model.ts). There is no available signal that means "a router
    // chose this", so rather than gate it a third time it is gone: an extra
    // event shape reaching a client that has never seen one is not worth it
    // for information the next turn with text carries anyway.

    // The refusal took a tool call with it. Thrown here, after the turn's text was published, and ahead of the endings below,
    // which would read what is left as a finished answer.
    if (streamResult.refusedToolCalls) {
      logger.warn({ turn, sessionId: this.sessionId, stopReason, refusalCategory, routedModel, depth: this.depth }, "agent-loop.model_refused");
      throw new ModelRefusedError(true);
    }

    const toolUses = content.filter((b: any) => b.type === "tool_use");
    const lastTurn = !this.hasNextTurn(turn);
    const saidSomething = content.some(
      (b: any) => b.type === "text" && typeof b.text === "string" && b.text.trim() !== "",
    );
    if (!toolUses.length && !saidSomething) {
      // Nothing to show and nothing to run: not a report, so not an ending.
      // A run that never said a word is not a success, and the top level is
      // where that becomes the task's outcome. A sub-agent's empty answer goes
      // back to the agent that asked, which can judge it; a run that reported
      // something before keeps ending the way it always did.
      const failsWhenSilent = this.depth === 0 && !this.textParts.some((t) => t.trim() !== "");
      // A refusal is the model's answer, and asking it again gets the same one: it is neither nudged nor an empty turn. Where silence fails
      // the run, this does too, under its own code; a sub-agent, or a run that already reported something, ends as a second silence did.
      const refused = stopReason === "refusal";
      if (refused && failsWhenSilent) {
        logger.warn({ turn, sessionId: this.sessionId, stopReason, refusalCategory, routedModel }, "agent-loop.model_refused");
        throw new ModelRefusedError();
      }
      // The nudge is only an answer if the model is asked again. On the last
      // allowed turn it never is: the loop would end on the cap with the same
      // empty result the nudge exists to prevent.
      if (lastTurn && failsWhenSilent) {
        logger.warn({ turn, sessionId: this.sessionId, stopReason }, "agent-loop.empty_turn_failed");
        throw new EmptyAgentTurnError(true);
      }
      if (!this.emptyTurnNudged && !refused) {
        this.emptyTurnNudged = true;
        logger.warn({ turn, sessionId: this.sessionId, stopReason, depth: this.depth }, "agent-loop.empty_turn_nudge");
        // The empty assistant turn itself is not kept: an assistant message
        // with no content is one the providers refuse.
        this.workingMessages.push({ role: "user", content: EMPTY_TURN_NUDGE });
        return false;
      }
      // Silent again.
      if (failsWhenSilent) {
        logger.warn({ turn, sessionId: this.sessionId, stopReason }, "agent-loop.empty_turn_failed");
        throw new EmptyAgentTurnError();
      }
    } else {
      this.emptyTurnNudged = false;
    }
    // What the user has sent meanwhile is answered in this run, unless the model has no turn left for it.
    if (!toolUses.length && saidSomething && stopReason === "end_turn"
      && await this.takeSteered(turn, STEER_NOTICE_AFTER_ANSWER, [{ role: "assistant", content: content as any }])) {
      // The answer is out, so a run that is resumed goes on after it.
      if (!this.signal?.aborted) await this.checkpoint(turn);
      return false;
    }
    if (!toolUses.length || stopReason === "end_turn") {
      logger.info({ turn, sessionId: this.sessionId, stopReason, textPartsCount: this.textParts.length }, "agent-loop.end_turn");
      if (!toolUses.length && stopReason === "end_turn") this.closingText = this.textParts.slice(firstPart).join("\n").trim();
      // Stop: fires once per loop completion. Only the top-level loop runs
      // this — sub-agents finishing their own loop get SubagentStop-like
      // semantics from the engine layer (not emitted here to keep the event
      // set minimal). Block is ignored because the loop is already exiting.
      if (this.depth === 0 && this.opts.hooks?.has("Stop")) {
        await this.opts.hooks.run("Stop", { stop_reason: stopReason ?? undefined });
      }
      const finalElapsedMs = Date.now() - this.startTime;
      const finalAvgTps = finalElapsedMs > 0 ? this.usage.output_tokens / finalElapsedMs * 1000 : 0;
      await this.onEvent({
        type: "ResultMessage",
        data: { subtype: "success", stop_reason: stopReason },
        token_usage: {
          input_tokens: this.usage.input_tokens,
          output_tokens: this.usage.output_tokens,
          cache_read: this.usage.cache_read,
          cache_create: this.usage.cache_create,
          turns: this.usage.turns,
        },
        total_tool_calls: this.totalToolCalls,
        elapsed_ms: finalElapsedMs,
        avg_output_tps: Math.round(finalAvgTps * 10) / 10,
      });
      return true;
    }

    // Execute tool calls. `task` is dispatched separately: we run them
    // concurrently (bounded by SUB_AGENT_MAX_CONCURRENT) because sub-agents
    // don't mutate Brain state and are usually I/O bound. Other tools keep
    // their existing serial execution — the sandbox is a single writer.
    //
    // Results are keyed by tool_use_id so the final `tool_result` array can
    // be reordered back into the schema-required order (one entry per
    // tool_use block, in the same order the model emitted them).
    const resultByToolId = new Map<string, string>();
    this.journal = undefined;
    this.journalSeed = { turn, content: content as unknown[], stopReason: stopReason ?? null, resultByToolId };

    const taskCalls = toolUses.filter((tc: any) => tc.name === "task");
    const otherCalls = toolUses.filter((tc: any) => tc.name !== "task");

    // Run non-`task` tools serially (sandbox-safe).
    //
    // The abort check belongs inside the loop, not just at the turn boundary:
    // one turn can emit many tool calls, and dispatching them all after the
    // user has already stopped the run is what made "stop" take up to the
    // whole tool-call timeout to take effect. Cancelled calls still get a
    // tool_result — the API rejects an assistant tool_use with no matching
    // result — they just get one that says so instead of running.
    for (let i = 0; i < otherCalls.length;) {
      // Consecutive reads go together (see PARALLEL_READ_TOOLS), and so do the
      // read-only tools the request names as such (`read_taint.sources`: an
      // assistant router's lookups, each a separate request to its server);
      // anything a person may be asked to approve keeps its own turn at the card.
      const together = (tc: any) => (PARALLEL_READ_TOOLS.has(tc.name) || this.opts.parallelTools?.allows(tc.name) === true)
        && !this.opts.hitl?.willAsk(tc.name as string, (tc.input || {}) as Record<string, unknown>);
      let end = i + 1;
      if (together(otherCalls[i])) {
        while (end < otherCalls.length && end - i < PARALLEL_READ_LIMIT && together(otherCalls[end])) end++;
      }
      const batch = otherCalls.slice(i, end);
      i = end;
      if (this.signal?.aborted) {
        for (const tc of batch) resultByToolId.set((tc as any).id as string, CANCELLED_TOOL_RESULT);
        continue;
      }
      await Promise.all(batch.map((tc) => this.runRegularTool(tc, turn, resultByToolId)));
    }

    // Run `task` tools concurrently, bounded.
    if (taskCalls.length) {
      const concurrency = Math.max(1, SUB_AGENT_MAX_CONCURRENT);
      for (let i = 0; i < taskCalls.length; i += concurrency) {
        const batch = taskCalls.slice(i, i + concurrency);
        if (this.signal?.aborted) {
          for (const tc of batch) {
            resultByToolId.set((tc as any).id as string, CANCELLED_TOOL_RESULT);
          }
          continue;
        }
        await Promise.all(batch.map((tc: any) => this.runTaskTool(tc, turn, resultByToolId)));
      }
    }

    // Every call of the turn has an answer; from here the turn is the
    // boundary checkpoint's to persist.
    this.journal = undefined;
    this.journalSeed = undefined;
    this.replayTools = undefined;

    // Build results in the model's emitted order so tool_result blocks line up.
    // Apply per-result truncation here (single chokepoint) so every tool's
    // contribution to the conversation history is bounded — see
    // truncateToolResult() docstring for rationale.
    // A result that is cut is first kept whole in the sandbox, so the cut is a
    // pointer the model can follow rather than output it can only get by
    // running the command again.
    const results: Array<Record<string, unknown>> = await Promise.all(toolUses.map(async (tc: any) => {
      const raw = resultByToolId.get(tc.id as string) ?? "(no result)";
      // The copy in the workspace is masked as an event is: any process of the sandbox can read it.
      const savedAt = spillsWhenCut(raw, tc.name as string)
        ? await this.router.spillToolResult(tc.id as string, this.hidden(maskToolResult(tc.name as string, raw,
          isSandboxMcpTool(this.opts.platformMcpClients, tc.name as string, this.sandboxServers, this.mcpServers)))) ?? undefined
        : undefined;
      return {
        type: "tool_result",
        tool_use_id: tc.id as string,
        content: toolResultContent(
          truncateToolResult(raw, tc.name as string, savedAt),
          this.imagesByToolId.get(tc.id as string),
        ),
      };
    }));
    this.imagesByToolId.clear();

    await this.maybeRecoverSandbox(results);

    this.workingMessages.push({
      role: "assistant",
      content: truncateToolUseInputs(content) as any,
    });
    this.workingMessages.push({ role: "user", content: results as any });
    boundHistoryImages(this.workingMessages);

    // Auto-compaction: when this turn's prompt crossed the trigger, compress
    // older messages to a summary so the next turn fits in the model context
    // window. Top-level loop only — sub-agents have their own short-lived
    // context and rarely need this. Best-effort: failure to compact falls back
    // to the original messages and the loop continues.
    //
    // Compared against promptTokens, not turnUsage.input_tokens. Anthropic
    // reports input_tokens as the UNCACHED REMAINDER: measured on the live
    // gateway, one prompt reads 10,960 without a cache marker and 6 with one.
    // This is the only context-size guard in Brain, and a context-window
    // rejection is a 400, which streamTurnWithRetry does not retry — so with
    // markers on and this reading input_tokens, a twelve-hour run would grow
    // unchecked to the 1M window and die there. The two must never ship apart.
    const promptTokens = this.promptTokensThisTurn;
    // The summary is a model call as well: under a pool it takes a turn, and with none left there is no next turn to make room for.
    if (this.depth === 0 && promptTokens > COMPACTION_TRIGGER_INPUT_TOKENS
      && (!this.opts.turnPool || takePooledTurn(this.opts.turnPool))) {
      const before = this.workingMessages.length;
      this.compactionRound++;
      const outcome = await compactConversation(this.session, this.workingMessages, this.sessionId, this.compactionRound, turn);
      const compacted = outcome.messages;
      // The status is reported, not inferred. Deriving it from array identity
      // cannot tell a summariser failure from "nothing to compact", which left
      // result="failed" a value no production line could ever emit.
      metrics.onCompaction(outcome.status);
      if (outcome.status === "compacted") {
        // The next turn legitimately cannot read: everything between the head
        // and the summary is gone, so the prefix it would have matched no
        // longer exists.
        // Not a one-turn flag: the entry is gone, so there is nothing to lose
        // until a new one is written. A boolean cleared after one turn left
        // the pre-compaction timestamp standing, and the SECOND miss after a
        // compaction was reported as an expired entry.
        this.lastCacheUseAt = undefined;
        // Say the clear out loud, here, before the await below. The caller is
        // told about cache USE on the same line it happens for the same
        // reason, and a clear is the half that matters more: the checkpoint
        // that would otherwise carry the pre-compaction timestamp already
        // exists, so a SIGTERM landing between this line and the checkpoint
        // call at the bottom of the turn would persist a timestamp for an
        // entry this compaction just destroyed -- and the resumed run would
        // measure a gap against it and report a loss that never happened.
        // Waiting for `onCheckpoint` to carry the news is a window, and it is
        // an `await onEvent` wide.
        this.opts.onCacheUse?.(undefined);
        this.workingMessages.length = 0;
        this.workingMessages.push(...compacted);
        await this.onEvent({
          type: "statusUpdate",
          agentStatus: "running",
          event: "context_compacted",
          compact_round: this.compactionRound,
          at_turn: turn,
          messages_before: before,
          messages_after: compacted.length,
          trigger_input_tokens: promptTokens,
        });
      } else {
        this.compactionRound--; // rollback if no-op
      }
    }

    // After the compaction, which would sum the message up, and before the checkpoint, which has to hold it.
    await this.takeSteered(turn, STEER_NOTICE);

    // Track setup commands from bash tool calls in this turn.
    for (const tc of otherCalls) {
      const tn = (tc as any).name as string;
      const ti = (tc as any).input as Record<string, unknown>;
      const rt = resultByToolId.get((tc as any).id as string) ?? "";
      if (tn === "bash") {
        const cmd = String(ti.command ?? "");
        if (SETUP_CMD_RE.test(cmd) && !rt.startsWith("Error:")) {
          this.setupCommands.push({ cmd, turn });
        }
      }
    }

    // Checkpoint cadence (Plan Y v2, §5.4): per-turn writes by default
    // (CHECKPOINT_TURN_INTERVAL=1) plus a wall-clock fallback that only
    // fires at turn boundaries. The fallback exists purely as a safety
    // net if CHECKPOINT_TURN_INTERVAL is ever tuned above 1; it does NOT
    // preempt an in-progress tool call, so a 30-minute bash call still
    // checkpoints only when the next turn boundary is reached.
    //
    // turnsFromStart > 0 guards the very first iteration (turn==initialTurn,
    // delta 0): writing a checkpoint there would persist empty progress
    // and waste a KV slot per task launch.
    const turnsFromStart = turn + 1 - this.initialTurn;
    const elapsedSinceCkpt = Date.now() - this.lastCheckpointAt;
    const shouldCheckpoint =
      turnsFromStart > 0
      && !this.signal?.aborted
      && (
        turnsFromStart % CHECKPOINT_TURN_INTERVAL === 0
        || elapsedSinceCkpt > CHECKPOINT_MAX_WALL_GAP_MS
      );
    if (shouldCheckpoint) await this.checkpoint(turn);

    logger.info({
      turn, sessionId: this.sessionId,
      toolsInTurn: toolUses.length,
      inputTokens: this.usage.input_tokens,
      outputTokens: this.usage.output_tokens,
      totalToolCalls: this.totalToolCalls,
    }, "agent-loop.turn_done");

    return false;
  }

  /**
   * The `toolText` option of this loop's turns (`LoopOptions.streamToolText`), or none: a sub-agent's text is not the run's to show.
   * See `ToolTextThrottle` for when each call's text is published.
   */
  private toolTextOptions(): ToolTextThrottle | undefined {
    const names = this.opts.streamToolText;
    const textAs = this.depth === 0 && this.textPreviewOpen ? this.opts.streamTextAs : undefined;
    if (this.depth !== 0 || (!names?.length && !textAs)) return undefined;
    // The ids under which this attempt publishes the model's own text, not a call's (`streamTextAs`).
    const texts = new Set<string>();
    const throttle = new ToolTextThrottle(new Set(names ?? []), TOOL_TEXT_DELTA_INTERVAL_MS, ({ id, name, text }) =>
      Promise.resolve(this.onEvent({ type: "toolTextDelta", tool: name, actionId: id, text, ...(texts.has(id) ? { source: "text" } : {}) }))
        .catch((err: unknown) =>
          logger.warn({ err: (err as Error)?.message, sessionId: this.sessionId, tool: name }, "agent-loop.tool_text_delta_failed")));
    if (textAs) {
      const attempt = ++this.textPreviewAttempts;
      throttle.options.text = {
        onText: ({ index, text }) => {
          if (!this.textPreviewOpen) return;
          const id = `text-${attempt}-${index}`;
          texts.add(id);
          this.textPreviewShown.add(id);
          throttle.preview(id, textAs, text);
        },
        onToolCall: () => this.voidTextPreview(throttle),
      };
    }
    return throttle;
  }

  /**
   * The model's own text shown so far (`streamTextAs`) is not the answer: a tool call follows it. It is taken back once, and nothing more
   * of the run's own text is shown.
   */
  private voidTextPreview(throttle: ToolTextThrottle): void {
    if (!this.textPreviewOpen) return;
    if (this.retractTextPreview(throttle, "tool_call")) this.textPreviewOpen = false;
  }

  /**
   * Take back every text of the run's own on screen (`toolTextVoid` under each id; a model call can write two text blocks, split by its
   * thinking), if any: true when there was one. `reason` is why: a tool call followed it (`tool_call`), or the model call that wrote it
   * gave no answer, because it failed or was refused (`retry`). A delta of it already on its way may land after the void: a reader drops
   * a preview's deltas after its void (`StreamVoided` in the API's `routes/events.ts`), and a channel that took text back shows no more
   * of it. `throttle` is the call's, while it may still hold text back; a call that has ended holds none.
   */
  private retractTextPreview(throttle: ToolTextThrottle | undefined, reason: "tool_call" | "retry"): boolean {
    const tool = this.opts.streamTextAs;
    if (!this.textPreviewShown.size || !tool) return false;
    for (const id of this.textPreviewShown) {
      throttle?.drop(id);
      Promise.resolve(this.onEvent({ type: "toolTextVoid", tool, actionId: id, reason, source: "text" })).catch((err: unknown) =>
        logger.warn({ err: (err as Error)?.message, sessionId: this.sessionId, tool }, "agent-loop.text_void_failed"));
    }
    this.textPreviewShown.clear();
    return true;
  }

  /** Add one answered model call to the run's usage and to the token and cache metrics. */
  private countCall({ usage, cacheReport }: LlmTurnResult): void {
    this.usage.input_tokens += usage.input_tokens;
    this.usage.output_tokens += usage.output_tokens;
    this.usage.cache_read += usage.cache_read;
    this.usage.cache_create += usage.cache_create;
    this.usage.turns++;
    metrics.onLlmTurnCache({
      provider: this.wireProtocol,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheRead: usage.cache_read,
      cacheCreate: usage.cache_create,
      breakpointsSent: cacheReport?.breakpointsSent ?? 0,
      enabled: cacheReport?.enabled ?? false,
      reported: cacheReport?.reported ?? [],
      createdEphemeral5m: cacheReport?.createdEphemeral5m,
      createdEphemeral1h: cacheReport?.createdEphemeral1h,
    });
  }

  /**
   * The model's answer to one turn.
   *
   * A turn refused before any output (`refusedBeforeOutput`) is asked once more, on MODEL_REFUSAL_FALLBACK_MODEL. An answer moves the
   * rest of the run to that model, a resumed attempt included (`refusal_fallback_model`): what was refused is still in the
   * conversation, so the run's own model would refuse every later turn too. When that model refuses as well, writes nothing or cannot be
   * called, the first refusal is returned and ends the run as if there were no such setting; the second call's error is only logged.
   *
   * The history goes as it is, thinking blocks of the first model included: the API drops those the other model cannot read. The second
   * call is a model call of its own, so under a pool it takes a turn, as the compaction summary does.
   */
  private async askModel(turn: number, turnStart: number): Promise<LlmTurnResult> {
    this.opts.steer?.show();
    const first = await this.streamTurnWithRetry(turn, turnStart);
    const fallbackModel = MODEL_REFUSAL_FALLBACK_MODEL;
    // One move a run: a run that moved, under this setting or an earlier one, ends when its model refuses.
    if (!fallbackModel || fallbackModel === this.model || this.movedToFallback || !refusedBeforeOutput(first)
      || (this.opts.turnPool && !takePooledTurn(this.opts.turnPool))) return first;

    // White space the refused turn wrote is no output, and does not stay on the screen beside the answer.
    this.retractTextPreview(undefined, "retry");
    const session = this.openSession(fallbackModel);
    let answer: LlmTurnResult | undefined;
    try {
      answer = await this.streamTurnWithRetry(turn, Date.now(), session);
    } catch (err) {
      // A stop or a drain cut the call: that is how the run ends, not a refusal. The refused call was made all the same.
      if (this.signal?.aborted) {
        this.countCall(first);
        throw err;
      }
    }
    const outcome = !answer ? "failed" : answer.stopReason === "refusal" ? "refused" : hasOutput(answer) ? "answered" : "empty";
    metrics.onModelRefusalFallback(first.refusalCategory!, outcome);
    logger.warn({
      turn, sessionId: this.sessionId, depth: this.depth, refusalCategory: first.refusalCategory,
      model: this.model, fallbackModel, outcome, fallbackRefusalCategory: answer?.refusalCategory,
    }, "agent-loop.refusal_fallback");
    if (!answer) return first;
    if (outcome !== "answered") {
      this.countCall(answer);
      // Nothing it wrote is the run's answer.
      this.retractTextPreview(undefined, "retry");
      return first;
    }
    this.countCall(first);
    this.model = fallbackModel;
    this.movedToFallback = true;
    this.session = session;
    // A prompt cache belongs to the model that wrote it, so the first call on this one had no entry to lose.
    this.lastCacheUseAt = undefined;
    this.opts.onCacheUse?.(undefined);
    return answer;
  }

  /**
   * One LLM streamTurn call with retry-with-backoff on transient errors. With `fallback`, the call `askModel` makes on that session: a
   * rate limit of it is not waited out, here or in the provider's client, since the run already has the refusal to end with.
   */
  private async streamTurnWithRetry(
    turn: number,
    turnStart: number,
    fallback?: LlmSession,
  ): Promise<LlmTurnResult> {
    const session = fallback ?? this.session;
    const STREAM_MAX_RETRIES = 3;
    // Backoff (ms) per attempt index. Jittered ±50% to spread reconnect storms
    // across concurrent agent loops in the same brain pod / cluster.
    const STREAM_BACKOFF_MS = [5_000, 15_000, 30_000];
    // The model endpoint refuses a request whose replayed history holds a tool
    // call with non-object arguments, and the history is replayed every turn,
    // so the refusal repeats forever. The providers already coerce on the way
    // out; this is the second line, for a shape they did not catch. Once per
    // call: a second refusal after repairing is not something more repairing
    // can fix.
    let sanitizedRetryUsed = false;
    let imagesDropped = false;
    // The output budget this turn is asked with once a tool call of it was cut off at the default one; unset until then.
    let maxTokens: number | undefined;
    let toolText: ToolTextThrottle | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        // Filter accumulated [system-notice]: messages before each
        // attempt (NP1-2). We rebuild on every retry because compaction
        // / sub-agent merges may add new ones between attempts. This
        // does NOT mutate workingMessages — KV stays a full audit trail.
        const llmMessages = filterResumeNotices(this.workingMessages);
        toolText = this.toolTextOptions();
        const streamOptions: StreamTurnOptions | undefined = maxTokens === undefined && !fallback
          ? toolText?.options
          : { ...toolText?.options, maxTokens, ...(fallback ? { maxRetries: 0 } : {}) };
        const result = await session.streamTurn(llmMessages, this.effectiveTools, this.signal, streamOptions);
        const textAs = this.opts.streamTextAs;
        if (toolText && textAs && this.textPreviewOpen && this.depth === 0) {
          const calls = result.content.filter((b) => b.type === "tool_use");
          // A call after the text (a provider that reported none while streaming): the text was not the answer.
          if (calls.length) this.voidTextPreview(toolText);
          // The run says something itself: its say streams from now on, not its text.
          if (calls.some((b) => (b as { name?: string }).name === textAs)) this.textPreviewOpen = false;
        }
        // The text written since the last delta, before the calls run: without it a text written inside one interval is a single delta.
        await toolText?.flush();
        return result;
      } catch (err: any) {
        // A failed attempt's text is not the turn's: the retry streams it again from the start.
        toolText?.cancel();
        // What the attempt showed of the run's own text is taken back: the retry shows its own under a new id, or a tool call.
        if (toolText) this.retractTextPreview(toolText, "retry");
        let code = err?.code as string | undefined;
        const errMsg = err?.message || String(err);
        if (!sanitizedRetryUsed && !this.signal?.aborted && looksLikeToolArgumentsRejection(err)) {
          sanitizedRetryUsed = true;
          const repaired = sanitizeToolUseInputs(this.workingMessages);
          // Repairing nothing means the request that comes next is byte-for-byte
          // the one that was just refused; say so and fail as before.
          metrics.onToolArgsRejected(repaired.repaired > 0 ? "retried" : "nothing_to_repair");
          logger.error(
            { err: errMsg.slice(0, 300), code, turn, sessionId: this.sessionId, repaired: repaired.repaired },
            "agent-loop.tool_args_rejected",
          );
          if (repaired.repaired > 0) {
            metrics.onToolInputRepaired("retry", repaired.repaired);
            // In place, so the checkpoint written at the end of the turn carries
            // the repaired history instead of the poisoned one.
            this.workingMessages.length = 0;
            this.workingMessages.push(...repaired.messages);
            // The refusal was ours to fix, not a transient: it spends no retry.
            attempt--;
            continue;
          }
        }
        if (!imagesDropped && !this.signal?.aborted && looksLikeImageRejection(err)) {
          imagesDropped = true;
          // In place, like the repair above, so the checkpoint does not carry the image on.
          const dropped = boundHistoryImages(this.workingMessages, 0, IMAGE_REFUSED_TEXT);
          logger.warn({ err: errMsg.slice(0, 300), turn, sessionId: this.sessionId, dropped }, "agent-loop.image_rejected");
          if (dropped > 0) {
            attempt--;
            continue;
          }
        }
        // A tool call written past the turn's output budget (`TOOL_INPUT_MAX_TOKENS`) is cut at the same place every time, so it is
        // not a transient fault to wait out and repeat. When the provider names a larger budget, the turn is asked again at once
        // with it, and that does not use up a retry; a cut at the larger budget, or at a model with none to offer, is thrown
        // below like any failure that is not retried.
        if (code === "TOOL_INPUT_MAX_TOKENS" && !this.signal?.aborted
            && typeof err?.retryMaxTokens === "number" && err.retryMaxTokens > (maxTokens ?? 0)) {
          maxTokens = err.retryMaxTokens;
          logger.warn(
            { turn, sessionId: this.sessionId, tool: err.tool, was: err.maxTokens, now: maxTokens },
            "agent-loop.output_budget_raised",
          );
          attempt--;
          continue;
        }
        const isTruncated = code === "STREAM_TRUNCATED"
          || code === "TOOL_INPUT_EMPTY"
          || code === "TOOL_INPUT_PARSE_FAILED";
        const isTimeout = isTruncated || /abort|timeout/i.test(errMsg);
        // LiteLLM wraps upstream LLM connect failures (httpx ConnectError /
        // "All connection attempts failed") as auth_error 401 — Anthropic SDK
        // surfaces them as AuthenticationError which the previous retry guard
        // treated as fatal. Reclassify these (plus 5xx gateway errors) as
        // transient so the user task survives short upstream outages.
        const isUpstreamFlaky = isUpstreamConnectError(err);
        const isDrop = isMidStreamDrop(err);
        const isOverload = isOverloaded(err);
        // The gateway refused the key (`claw-api/model-key.ts`), whoever's it is (the user's, or the deployment's when the request carries
        // none: only the sentence the user is told depends on that, `classifyTaskFailure`). The same request meets the same refusal until
        // the key is cured, so it is not tried again, whatever else its text says: the gateway wraps its refusal in words (a model group
        // "temporarily unavailable", a "timeout") that the checks above read as a transient fault.
        const keyRefused = modelKeyRefusalOf(errMsg) !== null;
        if (keyRefused && !code) code = "MODEL_KEY_REFUSED";
        if (isUpstreamFlaky && !code) code = "UPSTREAM_CONNECT_FAILED";
        if (isDrop && !code) code = "MID_STREAM_DROP";
        if (isOverload && !code) code = "UPSTREAM_OVERLOADED";
        const canRetry = !keyRefused
          && !(fallback && isRateLimited(err))
          && (isTimeout || isUpstreamFlaky || isDrop || isOverload)
          && attempt < STREAM_MAX_RETRIES
          && !this.signal?.aborted;
        logger.error(
          { err: errMsg, code, turn, sessionId: this.sessionId, attempt, canRetry,
            upstreamConnectFailed: isUpstreamFlaky, midStreamDrop: isDrop,
            upstreamOverloaded: isOverload,
            elapsedMs: Date.now() - turnStart },
          "agent-loop.stream.failed",
        );
        if (!canRetry) throw err;
        const base = STREAM_BACKOFF_MS[Math.min(attempt, STREAM_BACKOFF_MS.length - 1)];
        const delay = Math.max(500, base + Math.floor((Math.random() - 0.5) * base));
        logger.info({ turn, sessionId: this.sessionId, attempt: attempt + 1, maxRetries: STREAM_MAX_RETRIES, code, delayMs: delay }, "agent-loop.stream.retry");
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  private async runRegularTool(
    tc: any,
    turn: number,
    resultByToolId: Map<string, string>,
  ): Promise<void> {
      const toolName = tc.name as string;
      const toolId = tc.id as string;
      const toolInput = tc.input as Record<string, unknown>;
      const sandbox = isSandboxMcpTool(this.opts.platformMcpClients, toolName, this.sandboxServers, this.mcpServers);

      // Log the tool call input, redacted and truncated to keep logs readable.
      // Inputs routinely carry credentials: a `write` of a config file, or a
      // `bash` command with a token on its argument list.
      const logInput = loggedToolInput(toolName, toolInput, sandbox, this.opts.sandboxValues);
    logger.info({ turn, sessionId: this.sessionId, toolName, input: logInput }, "tool.call");

      // Outside the run's tool allowlist: answered here, before a hook, an
      // approver or a sandbox probe can be reached on its behalf. Asked before
      // the journal is: a tool the run has not got (or is denied) is not given
      // back by a result an earlier attempt, made before the run had that rule,
      // recorded for it.
      if (await this.refuseUnlisted(toolName, toolId, resultByToolId)) return;
      // A call of a turn being finished from its journal (`PendingTurn`).
      if (this.answerFromJournal(toolId, toolName, resultByToolId)) return;

      // Emit `start` synchronously with full argumentsDetail. The web client's
      // event reducer only creates the tool card on
      // status="start" and does NOT read argumentsDetail on the terminal
      // event, so args MUST be on the start event for the spinner UX to
      // show the command. The previous lazy-start optimisation was reverted
      // because it dropped short-tool cards entirely (success-only path
      // had no matching entry to update). Total bytes still drop ~60% vs
      // the pre-optimisation baseline because the terminal event no longer
      // re-sends argumentsDetail (only `description` carrying the result).
    const isRead = PARALLEL_READ_TOOLS.has(toolName);
    this.toolsStarted++;
    if (isRead) this.readsStarted++;
    await this.onEvent({
        type: "toolUsed", tool: toolName, actionId: toolId, status: "start",
        argumentsDetail: { [toolName]: maskToolInput(toolName, toolInput, sandbox) },
        // Which server the call is for, as the API cannot tell it from the tool's name.
        ...(toolName.startsWith("mcp__") ? { sandbox_server: sandbox } : {}),
        // The step that made the call, numbered as on `AssistantMessage`: calls of one step were written together, none from another's result.
        turn,
      });
    this.totalToolCalls++;
    if (isRead) this.readsCounted++;
    this.toolCallsByName[toolName] = (this.toolCallsByName[toolName] || 0) + 1;

      // PreToolUse: plugin hooks may block the call, edit input, or no-op.
      let finalInput = toolInput;
    if (this.opts.hooks?.has("PreToolUse")) {
      const decision = await this.opts.hooks.run("PreToolUse", {
          tool_name: toolName,
          tool_input: toolInput,
        });
        if (decision.block) {
          const reason = decision.reason || "blocked by PreToolUse hook";
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: reason });
          resultByToolId.set(toolId, `Error: ${reason}`);
          return;
        }
        if (decision.updatedInput) finalInput = decision.updatedInput;
      }

      // HITL: user approval (after hooks, before routing)
    if (this.opts.hitl) {
      const decide = () => this.opts.hitl!.beforeToolUse({
        sessionId: this.sessionId ?? "", userId: this.userId, actionId: toolId,
        tool: toolName, input: finalInput, signal: this.signal, sandbox,
        explain: {
          toolDescription: this.tools.find((t) => t.name === toolName)?.description,
          intent: this.turnText,
          userText: latestUserText(this.workingMessages),
          complete: this.summaryCompleter(),
        },
      });
      // Waiting on a person, which is the longest wait a run has and the one
      // least related to how much work it is doing -- but only when there is
      // actually a person to wait for. Approval is off by default and most
      // tools are auto-allowed when it is on, and that path returns without
      // awaiting anything: parking around it would hand the slot back and take
      // it again on every tool call, admitting a run each time until the
      // resident ceiling stopped it.
      const hitlResult = this.opts.hitl.willAsk(toolName, finalInput)
        ? await whileWaiting(this.runIdentityKeyFor("approval"), "approval", this.waitMode, decide)
        : await decide();
        if (hitlResult.action === "deny" || hitlResult.action === "skip") {
          // One shared wording for MCP and bash: the model must be told the
          // action was refused and not run, never left to read it as a failure.
          const reason = refusalMessage(hitlResult);
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: reason });
          resultByToolId.set(toolId, reason);
          return;
        }
        if (hitlResult.action === "allow") finalInput = hitlResult.input;
      }

      // ── Loop-intercepted tools (§4.5) — handled before router.route() ──
      if (toolName === "todo_write") {
        if (!TODO_WRITE_ENABLED) {
          resultByToolId.set(toolId, "Error: todo_write disabled");
          return;
        }
        const todos = (finalInput.todos as TodoItem[]) ?? [];

        // V1 compat: auto-assign id when missing (V1 TodoWrite schema has no id field)
        let autoIdx = 0;
        for (const t of todos) {
        if (!t.id) t.id = `todo-${this.todoCallSeq}-${autoIdx++}`;
        }

        if (!finalInput.merge && todos.some((t) => !t.content || !t.status)) {
          const errMsg = "Error: when merge=false, every todo item must include content and status.";
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: errMsg });
          resultByToolId.set(toolId, errMsg);
          return;
        }
      if (finalInput.merge && todos.some((t) => !this.todoState.some((e) => e.id === t.id) && (!t.content || !t.status))) {
          const errMsg = "Error: when merge=true, new todo items must include content and status.";
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: errMsg });
          resultByToolId.set(toolId, errMsg);
          return;
        }
      this.todoCallSeq++;
      this.todoState = finalInput.merge ? mergeTodos(this.todoState, todos) : todos;

      const eventTodos = this.todoState;
        const allDone = eventTodos.length > 0
          && eventTodos.every((t) => t.status === "completed" || t.status === "cancelled");
      if (allDone) this.todoState = [];

        const resultMsg = "Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable.";
      await this.onEvent({
          type: "toolUsed", tool: toolName, actionId: toolId, status: "success",
          argumentsDetail: { todo_write: { todos: eventTodos } },
          description: `${eventTodos.length} todos updated`,
        });
      logger.info({ turn, sessionId: this.sessionId, toolName, resultLen: resultMsg.length, resultPreview: `${eventTodos.length} todos updated` }, "tool.result");
        resultByToolId.set(toolId, resultMsg);
        return;
      }

      // exit_plan_mode intercept (§5.7)
      if (toolName === "exit_plan_mode") {
        if (!EXIT_PLAN_MODE_ENABLED) {
          resultByToolId.set(toolId, "Error: exit_plan_mode disabled");
          return;
        }
      if (!this.planMode) {
          const errMsg = "You are not in plan mode. This tool is only for exiting plan mode after writing a plan.";
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: errMsg });
          resultByToolId.set(toolId, errMsg);
          return;
        }
      this.planMode = false;
        const resultMsg = "Plan accepted. Write tools now available.";
      await this.onEvent({
          type: "toolUsed", tool: toolName, actionId: toolId, status: "success",
          description: resultMsg, full_output: ((finalInput.plan as string) ?? "").slice(0, 2000),
        });
      logger.info({ turn, sessionId: this.sessionId, toolName, resultLen: resultMsg.length, resultPreview: resultMsg }, "tool.result");
        resultByToolId.set(toolId, resultMsg);
        return;
      }

      // ask_user_question intercept (§5.9) — suspends on NATS answer
      if (toolName === "ask_user_question") {
        if (!ASK_USER_QUESTION_ENABLED) {
          resultByToolId.set(toolId, "Error: ask_user_question disabled");
          return;
        }
      if (!this.opts.questionDispatcher) {
          const errMsg = "Error: ask_user_question is not available (dispatcher not configured)";
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: errMsg });
          resultByToolId.set(toolId, errMsg);
          return;
        }
      // Registered before the question is announced: a caller that answers the
      // moment it sees the question would otherwise find nothing waiting, and
      // the answer would be dropped (the approval gate does the same, hitl.ts).
      const questionWaitMs = this.opts.questionTimeoutMs ?? ASK_USER_QUESTION_TIMEOUT_MS;
      const waiting = this.opts.questionDispatcher.register({
          actionId: toolId, type: "answer",
          timeoutMs: questionWaitMs,
          signal: this.signal,
        });
      waiting.catch(() => { /* consumed below; this only keeps an early failure from being unhandled */ });
      try {
        await this.onEvent({
          type: "userQuestion",
          actionId: toolId,
          questions: finalInput.questions,
          // How long the answer is waited for, as a permissionRequest says it: a client stops offering the question then.
          timeout_ms: questionWaitMs,
          ts: Date.now(),
        });
      } catch (err) {
        this.opts.questionDispatcher.deregister(toolId, "answer");
        throw err;
      }
        try {
        const answer = await waiting;
          const resultMsg = answer ? JSON.stringify(answer.answers ?? {}) : "No answer received";
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "success", description: resultMsg.slice(0, 200) });
        logger.info({ turn, sessionId: this.sessionId, toolName, resultLen: resultMsg.length, resultPreview: this.preview(resultMsg, 200) }, "tool.result");
          resultByToolId.set(toolId, resultMsg);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn({ toolId, err: msg }, "ask_user_question.failed");
          const errMsg = `Error: question ${msg.includes("timeout") ? "timed out" : "was aborted"} — ${msg}`;
        await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: errMsg });
          resultByToolId.set(toolId, errMsg);
        }
        return;
      }

      // Recorded before it is dispatched, so a run stopped while it is in
      // flight knows not to make it again (`PendingTurn`).
      const journalled = this.journalsCall(toolName);
      if (journalled) await this.journalStart(toolId);
      const toolStart = Date.now();
      let resultText: string;
      let toolOutcome: RouteOutcome = { isError: false };
      /** When the tool returned, from the start of the loop: what `first_ok_ms` / `last_ok_ms` report, not when its hooks finished. */
      let returnedAt = 0;
      // A drain lets this call finish (for up to the grace) rather than cutting
      // it: its result then reaches the journal, and the run that resumes on
      // another replica neither repeats it nor tells the model it was stopped.
      const callSignal = shieldFromDrain(this.signal, this.opts.depth ? 0 : (this.opts.drainToolGraceMs ?? SIGTERM_TOOL_GRACE_MS));
      try {
      // `wait` blocks on a background command finishing, which is the run
      // sitting still rather than working -- the case the whole waiting/
      // executing split exists to measure.
      // Filled by the router from the tool's own result, so what counts as
      // success is the tool's answer rather than the shape of its wording.
      const outcome: RouteOutcome = { isError: false };
      // The model-issued tool-use identifier. Sealed onto the reference row
      // before the dispatch, so a resumed run recognises its own retry of this
      // exact call rather than one that merely produced the same command.
      const stepCtx = { stepIdentity: toolId };
      // Whether this call can block at all, decided before it is routed and
      // from the shell's class rather than from the tool's name. Parking a run
      // for a shell that can never produce an exit event hands the pod's
      // execution slot away for nothing; the read is separate from the poll so
      // it moves no output offset.
      const parks = WAITING_TOOLS.has(toolName) && await this.waitCanBlock(finalInput);
      // The run stopped (a drain included) before this call left: it never ran. It is answered as the calls after it are,
      // and left out of the journal, so a resumed run makes it as usual. A drain lets only a call already in flight finish.
      if (this.signal?.aborted) {
        callSignal.dispose();
        if (journalled) await this.journalForget(toolId);
        resultByToolId.set(toolId, CANCELLED_TOOL_RESULT);
        return;
      }
      resultText = parks
        ? await whileWaiting(this.runIdentityKeyFor("background_command"), "background_command", this.waitMode, () =>
            this.router.route(toolName, finalInput, callSignal.signal, outcome, stepCtx))
        : await this.router.route(toolName, finalInput, callSignal.signal, outcome, stepCtx);
      toolOutcome = outcome;
      returnedAt = Date.now() - this.startTime;
      if (outcome.images?.length) this.imagesByToolId.set(toolId, outcome.images);
        // A sandbox tool that answered is the only evidence the sandbox is up,
        // so it is the only thing that clears the count -- even if the result
        // text describes a business-level failure (exit != 0), which still came
        // back from the sandbox. A `web_search` or an `mcp__*` tool says nothing
        // about it, and clearing on those is how a dead sandbox interleaved with
        // browsing never reached the threshold the increments count towards.
        // It also clears the recovery budget, which is what keeps that budget a
        // bound on repetition without progress rather than a cap on how many
        // blips a long run is allowed: a repair followed by a tool call that
        // worked is a repair that did its job.
      if (isSandboxTool(toolName)) {
        this.consecutiveSandboxErrors = 0;
        this.recoveriesUsed = 0;
        // The latch stands for a budget, so it cannot outlive one. A sandbox
        // call that worked is the evidence that resets the budget above; if the
        // refusal were kept, the next failure would be turned away quoting a
        // budget that is no longer spent.
        this.recoveryRefusal = null;
      }
        logger.info(
          {
          turn, sessionId: this.sessionId, toolName,
            elapsedMs: Date.now() - toolStart,
            resultLen: resultText.length,
            // Tool output is the widest exposure of the four: this is the text
            // of whatever the agent just read, ran or searched.
            resultPreview: outcome.withheld ?? this.preview(maskToolResult(toolName, resultText, sandbox), 500),
          },
          "tool.result",
        );
      } catch (err: any) {
        // Before anything else, because this one is not a tool result at all.
        // The lazy sandbox open happens inside this `try`, and an open that
        // failed for a reason already judged worth a redelivery has to reach
        // the task runner as a thrown error -- the runner is the only place
        // that can nak. Rendered as text instead, it ends the turn normally
        // and the delivery is acked, which is how a classified-retryable race
        // became a permanent task failure on the default path while the eager
        // path naked correctly. See brain/src/agent/attach-error.ts.
        if (this.mayRethrowOpenFailure(err, isRead)) {
          // The sandbox never opened, so the call never ran: the redelivery
          // that follows must make it, not report it interrupted.
          callSignal.dispose();
          if (journalled) await this.journalForget(toolId);
          throw err.cause;
        }
        // A call that threw is a call that did not happen. Left at its
        // optimistic default the outcome would fall through to the success
        // count below, which is the one place a transport failure could be
        // recorded as work the sandbox did.
        toolOutcome.isError = true;
        // Both the name and the arguments as sent, because the deadline the
        // message reports is built from the two together: the tool decides the
        // ceiling a timeout argument is clamped to, and whether any of this is
        // about a sandbox at all.
        resultText = explainHandsError(err, toolName, finalInput);
      this.errorCount++;
      logger.warn({ err: err.message, toolName, sessionId: this.sessionId, elapsedMs: Date.now() - toolStart }, "tool.error");
        // Narrowed for the reason the counter below is: a `sandboxStatus` event
        // about an external MCP server that timed out describes the sandbox to
        // everyone reading it, and the sandbox was not involved.
        if (isSandboxTool(toolName) && isHandsToolTimeout(err)) {
        await this.emitSandboxStatus(
            "tool_timeout",
            {
              tool: toolName,
              reason: "-32001",
              message: String((err as any)?.message || err).slice(0, 300),
            },
            5_000,
          );
        }
        await this.noteSandboxNetworkError(err, toolName);
      }
      // PostToolUse: observe-only for now. Decision output is evaluated so
      // hooks can still surface a systemMessage to the UI; a block here does
      // not rewrite the tool_result (the LLM already paid for the call).
    if (this.opts.hooks?.has("PostToolUse")) {
      await this.opts.hooks.run("PostToolUse", {
          tool_name: toolName,
          tool_input: finalInput,
          tool_response: resultText,
        });
      }

      // Terminal event: result only. argumentsDetail was already sent on
      // `start` (above); not re-sending it halves bytes vs always-double
      // serialising args without breaking the frontend reducer (which
      // matches by actionId and updates description on success/error).
      // Counted from the tool's own error bit, not from the attempt and not
      // from the wording: a failure's phrasing is the tool's to choose, and a
      // prefix match counts every one it did not anticipate as a success.
      if (!toolOutcome.isError) {
        this.toolOkByName[toolName] = (this.toolOkByName[toolName] || 0) + 1;
        this.toolFirstOkMs[toolName] = Math.min(this.toolFirstOkMs[toolName] ?? returnedAt, returnedAt);
        this.toolLastOkMs[toolName] = Math.max(this.toolLastOkMs[toolName] ?? returnedAt, returnedAt);
      }
      // Before the event below: a publish that fails ends the run, and the
      // result has to be on record by then. A call cut off by the abort says
      // nothing about whether it took effect, so it stays recorded as started.
      // A call the drain let finish has its own answer; only one that was cut says nothing about whether it took effect.
      callSignal.dispose();
      if (journalled) await this.journalDone(toolId, resultText, toolOutcome.isError && callSignal.cut());
    await this.onEvent({
        // The tool's own error bit, which the counts above read: its answer was a failure (a call the platform refused, a refused
        // read, a tool that threw), not data, and the call is recorded as one that failed. A refused review_start (already_merged)
        // was recorded as "success" and read as a review started. Its text is still the tool_result a later
        // turn is rebuilt with (`completion-turns.ts` keeps an "error" result as it keeps a "success" one); is_error says the same
        // for readers of the earlier shape.
        type: "toolUsed", tool: toolName, actionId: toolId, status: toolOutcome.isError ? "error" : "success",
        description: toolOutcome.withheld ?? maskToolResult(toolName, resultText, sandbox).slice(0, 2000),
        ...(toolOutcome.isError ? { is_error: true } : {}),
        // The file a client offers for download (tools/deliver-file.ts).
        ...(toolOutcome.delivery ? { delivery: toolOutcome.delivery } : {}),
      });
      resultByToolId.set(toolId, resultText);
  }

  /**
   * Whether a failed sandbox open may be rethrown to end this delivery.
   *
   * Two conditions, and the second is the one that cost a P1.
   *
   * It has to be an open that failed for a reason already judged worth another
   * delivery -- `SandboxAttachError` around a cause `isRetryable` accepts. A
   * tool that RAN and failed is a tool result, however transient its error.
   *
   * And nothing in this run may have executed yet. A rethrow leaves this
   * function before the turn's results are appended to `workingMessages`, so
   * the redelivery re-runs the turn from its start -- including any tool that
   * already completed. For a `read` that is waste; for an MCP call that wrote
   * to something outside this process it is a second write, and measured as
   * one: an external append ran once on the eager path and twice through a nak
   * here. The eager path is safe for precisely this reason and not by luck --
   * it opens the sandbox before any tool has run, so there is nothing to
   * repeat.
   *
   * Reads (PARALLEL_READ_TOOLS) are not counted: re-running one repeats
   * nothing, and a batch of them starts together, so counting them would cost
   * an all-read first turn its redelivery. Every other call is, the failing
   * one excepted (`isRead` says which it is): both counters are incremented
   * before the call they count. `totalToolCalls` also carries across a
   * redelivery from the checkpoint, reads and all, which keeps a resumed run on
   * the conservative side: the work behind that count is in the recovered
   * history and must not be re-run.
   *
   * The cost of being wrong either way decides where the line sits. Refusing a
   * rethrow loses a redelivery, and the model is told the sandbox could not be
   * opened -- the behaviour that shipped before any of this. Allowing one
   * wrongly repeats a side effect that has already left the process, which
   * nothing downstream can undo.
   */
  private mayRethrowOpenFailure(err: unknown, isRead: boolean): boolean {
    const e = err as { name?: string; cause?: unknown } | null;
    if (e?.name !== "SandboxAttachError") return false;
    if (!isRetryable(e.cause)) return false;
    // Both counters, because they answer different halves of the question and
    // neither answers it alone. `toolsStarted` covers what this process has
    // begun, including a sibling that has not reached its own increment;
    // `totalToolCalls` arrives from the checkpoint and covers work done under
    // an earlier delivery, which `toolsStarted` has no memory of.
    const self = isRead ? 0 : 1;
    if (this.toolsStarted - this.readsStarted > self || this.totalToolCalls - this.readsCounted > self) {
      logger.warn(
        {
          sessionId: this.sessionId,
          toolsStarted: this.toolsStarted,
          readsStarted: this.readsStarted,
          totalToolCalls: this.totalToolCalls,
          readsCounted: this.readsCounted,
        },
        "sandbox.open_retryable_but_turn_has_run_tools",
      );
      return false;
    }
    return true;
  }

  /** Rename each call made by an offered MCP tool's short name to that tool's full name (`offeredToolName`). */
  private nameOfferedTools(toolUses: any[]): void {
    let offered: string[] | null = null;
    for (const tc of toolUses) {
      offered ??= this.effectiveTools.map((t) => t.name);
      const full = offeredToolName(tc.name, offered);
      if (!full) continue;
      logger.warn({ sessionId: this.sessionId, toolName: tc.name, offered: full }, "tool.short_name_resolved");
      tc.name = full;
    }
  }

  /**
   * Turn away a call to a tool outside the run's `tools_allowlist`.
   *
   * Reports to the model as an error result, the way every other refusal does,
   * and counts as a call that failed. Returns whether it refused; with no
   * allowlist it never does, and a run without one is exactly what it was.
   */
  private async refuseUnlisted(
    toolName: string,
    toolId: string,
    resultByToolId: Map<string, string>,
  ): Promise<boolean> {
    const allowlist = this.opts.toolAllowlist;
    if (!allowlist || allowlist.allows(toolName)) return false;
    const reason = allowlist.notAllowedMessage?.(toolName) ?? toolNotAllowedMessage(toolName);
    this.totalToolCalls++;
    this.errorCount++;
    this.toolCallsByName[toolName] = (this.toolCallsByName[toolName] || 0) + 1;
    logger.warn({ sessionId: this.sessionId, toolName }, "tool.not_in_allowlist");
    await this.onEvent({ type: "toolUsed", tool: toolName, actionId: toolId, status: "error", description: reason });
    resultByToolId.set(toolId, reason);
    return true;
  }

  private async runTaskTool(
    tc: any,
    turn: number,
    resultByToolId: Map<string, string>,
  ): Promise<void> {
    // A `task` the run's tool allowlist does not name starts nothing: it would
    // open a sandbox for the sub-agent before anything else could object. It
    // counts as no started call, so it is turned away ahead of the increment
    // below, which only a call that really begins may make.
    if (await this.refuseUnlisted("task", tc.id as string, resultByToolId)) return;
    if (this.answerFromJournal(tc.id as string, "task", resultByToolId)) return;
    // FIRST, before any await. A sibling in the same `Promise.all` batch must
    // be visible to a check made while this one is still suspended -- see
    // `toolsStarted`.
    this.toolsStarted++;
      const toolId = tc.id as string;
      const toolInput = (tc.input || {}) as Record<string, unknown>;
      const subagentId = `sub-${randomUUID().slice(0, 8)}`;
      const subagentType: SubagentType = (SUBAGENT_TYPES as readonly string[]).includes(toolInput.subagent_type as string)
        ? (toolInput.subagent_type as SubagentType)
        : "generalPurpose";

      // Skill-read sub-agent guard. Opus persistently wraps multi-file
      // `read`s of skill content in explore sub-agents which (a) adds 4-7
      // wasted LLM turns each, (b) truncates the merged final_text forcing
      // re-dispatches. Validated regression: a session took 14 min
      // reading skill via 11 explore sub-agents vs ~2 min direct.
      if (BRAIN_BLOCK_SKILL_SUBAGENTS && !this.opts.actingReview) {
        const promptText = String((toolInput.prompt as string) || "")
          + " " + String((toolInput.description as string) || "");
        const skillPathHits = (promptText.match(
          /\/\.skills\/|(?:^|[\s`"'/])SKILL\.md\b|\/actions\/[a-z_\-]+\.md|\/kernel-opt\/[a-z_\-]+\.md|\/modes\/[A-Za-z]+\.md/g,
        ) || []).length;
        const readVerb = /\b(read|cat|contents?|full contents?|simultaneously|in parallel)\b/i.test(promptText);
        if (skillPathHits >= 2 && readVerb) {
          // With `load_skill` on offer, a skill is read with it: `read` of a skill path is a sandbox call.
          const readWith = this.tools.some((t) => t.name === LOAD_SKILL_TOOL)
            ? `Use the \`${LOAD_SKILL_TOOL}\` tool directly (name, and file for a reference; it pages a long file with offset) — one call per file, no sandbox, no overhead.`
            : `Use the \`read\` tool directly — one call per file, no truncation, no overhead. See SKILL.md "How to Read This Skill".`;
          const errMsg = `Error: do not dispatch sub-agents to read skill files (${skillPathHits} skill paths detected in prompt). ${readWith} To override per-deployment set BRAIN_BLOCK_SKILL_SUBAGENTS=false.`;
        await this.onEvent({
            type: "toolUsed", tool: "task", actionId: toolId, status: "error",
            argumentsDetail: { task: { description: toolInput.description, subagent_type: subagentType, subagent_id: subagentId } },
            description: errMsg,
          });
        this.totalToolCalls++;
        this.toolCallsByName["task"] = (this.toolCallsByName["task"] || 0) + 1;
          logger.warn(
          { sessionId: this.sessionId, subagentId, subagentType, skillPathHits, promptPreview: this.preview(promptText, 200) },
            "task.blocked_skill_read",
          );
          resultByToolId.set(toolId, errMsg);
          return;
        }
      }

    await this.onEvent({
        type: "toolUsed", tool: "task", actionId: toolId, status: "start",
        argumentsDetail: { task: { description: toolInput.description, subagent_type: subagentType, subagent_id: subagentId } },
      });
    this.totalToolCalls++;
    this.toolCallsByName["task"] = (this.toolCallsByName["task"] || 0) + 1;

      const journalled = this.journalsCall("task");
      if (journalled) await this.journalStart(toolId);
      let resultText: string;
      try {
      if (this.depth >= SUB_AGENT_MAX_DEPTH) {
        throw new Error(`sub-agent nesting limit reached (depth=${this.depth}, max=${SUB_AGENT_MAX_DEPTH})`);
        }
      const picked = this.opts.subAgentsOnRunModel ? { model: this.model } : pickSubagentModel(toolInput.model, subagentType, this.model);
      if ("error" in picked) throw new Error(picked.error.replace(/^Error: /, ""));
      // A sub-agent gets its own router around the same sandbox, so the run
      // has to have one by now even if this turn's parent never used a tool.
      const subHands = this.opts.hands ?? await this.opts.attachHands?.();
      if (!subHands) {
          throw new Error("sub-agent requires HandsClient in LoopOptions");
        }
      this.opts.hands = subHands;
        const sub = await runSubagent({
          subagentId,
          description: String(toolInput.description || ""),
          prompt: String(toolInput.prompt || ""),
          subagentType,
          allowedTools: Array.isArray(toolInput.tools) ? (toolInput.tools as string[]) : undefined,
        parentSchemas: this.tools,
        hands: subHands,
        platformMcpClients: this.opts.platformMcpClients,
        sandboxValues: this.opts.sandboxValues,
        mcpServerNames: { all: this.mcpServers, sandbox: this.sandboxServers },
          // Register sub's router as a child of the parent's so an in-flight
          // sandbox rebuild also swaps the sub's HandsClient transparently.
        parentRouter: this.router,
        onEvent: this.onEvent,
        signal: this.signal,
        model: picked.model, fallbackModel: picked.fallback, apiUrl: this.apiUrl, apiKey: this.apiKey, effort: this.opts.effort,
        rollingCacheTtl: this.opts.rollingCacheTtl,
        maxTurns: subAgentTurnCap(this.opts.subAgentMaxTurns, this.maxTurns),
        userId: this.userId, sessionId: this.sessionId,
        depth: this.depth + 1,
        hooks: this.opts.hooks,
        hitl: this.opts.hitl,
        runIdentity: this.opts.runIdentity,
        webToolServices: this.router.getWebToolServices?.(),
        // Forwarded, never re-derived: a sub-agent is no way around the list.
        toolAllowlist: this.opts.toolAllowlist,
        // Nor around the check of a cited report it delivers.
        citeCheck: this.router.citeCheck,
        ...(this.opts.turnPool ? { turnPool: this.opts.turnPool } : {}),
        });
        resultText = sub.finalText || "(sub-agent produced no final text)";
      } catch (err: any) {
        // Same question as the ordinary tool path, and the same answer: a
        // `task` whose sandbox never opened did not run a sub-agent, and the
        // open is reached from here too (`attachHands` above) for a turn whose
        // first tool is a `task`.
        if (this.mayRethrowOpenFailure(err, false)) {
          if (journalled) await this.journalForget(toolId);
          throw err.cause;
        }
        resultText = `Error: ${err?.message || String(err)}`;
      this.errorCount++;
      logger.warn({ err, subagentId, depth: this.depth, sessionId: this.sessionId }, "sub-agent.failed");
      }

      // A sub-agent the abort cut short may have done part of its work: what
      // it returned is not the whole answer, so it stays recorded as started.
      if (journalled) await this.journalDone(toolId, resultText, this.signal?.aborted === true);
    await this.onEvent({
        type: "toolUsed", tool: "task", actionId: toolId, status: "success",
        description: resultText.slice(0, 2000),
      });
      resultByToolId.set(toolId, resultText);
  }
}

/**
 * Generic agent loop: LLM call → tool_use → route to Hands/MCP → tool_result → repeat.
 * All state is local (per-request safe for multi-user Brain).
 */
export async function agentLoop(
  messages: Message[],
  tools: ToolSchema[],
  opts: LoopOptions,
): Promise<LoopResult> {
  return new AgentLoopRunner(messages, tools, opts).run();
}
