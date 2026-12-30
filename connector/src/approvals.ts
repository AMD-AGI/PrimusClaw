// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Approvals asked in a terminal, answered from the phone.
 *
 * A Claude Code session that a person started in their own terminal asks them before it runs a command, edits a file, leaves
 * plan mode or puts a multiple-choice question (`AskUserQuestion`); in bypass mode only the hard prompts are left (a safety check,
 * a question), and they block the session just the same. With the approval hooks installed (`hooks install
 * --approvals`), Claude Code runs `approval-hook.js` at that moment (its `PermissionRequest` hook) and, measured on 2.1.322,
 * keeps showing its own dialog while the hook runs: whichever answers first, the terminal or the hook, decides, and a hook
 * that returns no decision changes nothing. The hook hands the request to this connector over a local socket; the connector
 * puts it to the owner as a card on a session of its own at Claw (origin `terminal_hook`, one per conversation) and gives the
 * owner's choice back to the hook.
 *
 * A subagent's request (its hook carries an `agent_id`) is the same where its dialog is up while the hook waits, as a workflow
 * agent's is (measured on 2.1.354 and 2.1.355): the hook is held, and its decision answers both. One the Agent tool started (known
 * by its `subagents/agent-<id>.meta.json`) is different: its dialog appears only once the hook has exited without a decision, and
 * what a hook that detached (`async`) prints later is ignored. So such an agent's `Bash` request whose terminal is a tmux pane the connector proved (with `terminal_answer` on) and large enough to show the dialog whole
 * (a cut one cannot be matched, so a key would never be pressed) is *released*: the card goes out, offering
 * only *Yes* and *No*, and the hook is answered at once with no decision, so the dialog opens in the terminal too. The request stays
 * pending without its hook; the first answer counts, and a card's answer is the one key pressed on that pane (terminal-answer.ts),
 * once the prompt is the one shown there and the input box is empty. Where it cannot be released (no tmux pane, the setting off,
 * another tool, a pane too small for the dialog, or the same command of another subagent still open on that pane, which a key could
 * not tell apart) the hook is held, and the request says `terminal_asks: "after_answer"`: the terminal asks only once the card is
 * answered or its time is up (why is in the audit log, `approval_held`). A request a subagent raised names its type (`asked_by`).
 *
 * In bypass mode a subagent's request does not get here: the hook refuses it itself (approval-skip.ts, `refusedAtOnce`) and only
 * says so, for the audit ({@link ApprovalBroker.refused}). A question to a person is not one of those.
 *
 * An answer given at the terminal is also seen on its screen. While a `Bash` request of Claude Code's with a known pane is pending,
 * the pane is read every 2 s: once its prompt has been seen there and then two reads at least a second apart show the input box and
 * no dialog, or the next dialog of the same queue (`1 of 2`, then another request's at `2 of 2`), the request is over (`moved_on`)
 * and its card withdrawn, without waiting for the call to finish. A screen that cannot be read, another view or any other dialog
 * settles nothing.
 *
 * Claude Code also ends a request by itself: a safety-check dialog that nobody answers is denied after two minutes (measured on
 * 2.1.354 and 2.1.355 for a workflow's agent, seen for a main conversation), with no `PermissionDenied` and no `PostToolUseFailure`. The `PostToolBatch` that
 * follows carries the denial as the call's result, and the request is over as `timeout`. That event waits for the whole batch,
 * and the agent's transcript has each call's result as soon as it ends: while a request is pending, or was allowed on its card and
 * has no result yet, what was appended to that transcript is read every 10 s (transcript-calls.ts), and the call's result there
 * ends the request as the event for it would. It is read at once when a card is allowed: a call the person had refused at the
 * terminal by then is said not to have been applied.
 *
 * Claude Code does not tell a waiting hook that the terminal answered first (it lets it run on, and ignores what it prints
 * later); it stops it (SIGTERM) when the answer interrupts the turn, and when the hook's own `timeout` is up, which leaves the dialog
 * on the screen and nobody having answered. So the same program also runs, without holding anything
 * up (`async`), on the events that follow an answer (`PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `Stop`,
 * `StopFailure`, `SubagentStop`, `SessionEnd`, and `PostToolBatch` for a denial of Claude Code's own): the first of those for the same call settles the request, the card is withdrawn
 * (`permission_resolved`) and the waiting hook is let go. A hook that goes away says nothing of an answer (Claude Code stops it for
 * its `timeout` as well, Codex's gives the question back to the terminal when someone types, and either may be killed): the
 * hook's `timeout` is longer than the card's time (hooks.ts), so the card's own timer ends it first, and one that goes away at the end of
 * that time all the same (an entry of an earlier release, equal to the card's time) is a time-out; any other is only "no longer waiting".
 *
 * Whose request it is matters. A subagent's hooks carry its `agent_id` (the main conversation's carry none), and a subagent that
 * runs in the background keeps its own permission dialog on screen across any number of the main conversation's turns. So a request
 * is settled only by an event of the agent that asked: the main conversation's new prompt or turn end settles the main
 * conversation's requests and leaves a subagent's alone; a subagent's request is settled by its own call's result, by its own
 * `SubagentStop`, or by the end of the conversation. Who ended a request says what is known: `terminal` only when the call's own
 * result shows that the call ran (someone allowed it at the terminal); `timeout` when the time was up, the card's or that of
 * Claude Code's own dialog; `moved_on` when it ended
 * without such a sign: the agent's turn went on, the call failed (which shows neither that someone allowed it nor that no one did), the hook went away;
 * `session_end` when the conversation ended. Claw tells the owner "answered in the terminal" for the first only.
 *
 * OpenAI Codex (the `codex` TUI, measured on 0.153.4) has the same `PermissionRequest` hook, for a command, a patch and an MCP
 * tool, but runs it before it shows its own prompt, not alongside it: while the hook waits, the terminal shows only that a hook
 * is running. So for Codex the hook puts the question on the phone only when nobody has typed in that terminal for a while
 * (its tty's access time, as `w` reads it), and gives the question back to the terminal as soon as someone types there
 * (approval-hook.ts); a card for Codex offers only *Yes* and *No*, the decisions Codex reads (it refuses a hook that returns
 * anything more).
 *
 * Nothing here can approve anything by itself: a request is answered only with an option the card offered, chosen by the owner
 * (a `decision` command from Claw), and a request that cannot be put on a card, or that meets a connector without Claw, is
 * left to the terminal at once. Claude Code's own deny and ask rules are still applied after a hook allows a call.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { autoDeniedCalls, neverAsksIn, SAFETY_DENIAL_RE } from "./approval-skip.js";
import {
  CURSOR_HOLD_DEFAULT_S, CURSOR_HOLD_MAX_S, CURSOR_HOLD_MIN_S, type CursorDecision, type CursorRules, cursorWouldAsk, loadCursorRules, mapCursorRequest,
  parseCursorEvent,
} from "./cursor-approvals.js";
import { lastInputMs as ttyLastInputMs } from "./codex-terminal.js";
import { boundedInput, type OfferedOption } from "./permissions.js";
import { REMOTE_EVENT_PERMISSION_RESOLVED, REMOTE_EVENT_TERMINAL_PROMPT, REMOTE_EVENT_TERMINAL_TURN_END, turnAsksPerson } from "./protocol.js";
import { redactDeep, redactText } from "./redact.js";
import { EDIT_TOOLS, oneLine, toolTitle } from "./tool-title.js";
import { type AnswerJob, type AnswerResult, parsePrompt, promptIs, type PromptRequest, type ScreenAnswer, WAIT_TIMING } from "./terminal-answer.js";
import { bashDialogFits, idleScreen, type PaneRef, type TmuxRunner } from "./terminal-input.js";
import { agentTranscript, canon, TranscriptCalls, type ToolResult } from "./transcript-calls.js";
import { turnOrigin, type TurnOrigin } from "./turn-origin.js";

export { toolTitle };

/** What a card's options say, in the order shown. */
export interface CardSpec {
  tool: string;
  kind: string;
  input: unknown;
  options: OfferedOption[];
  /** For a question put as several cards: which one, and of how many. */
  questionIndex?: number;
  questionCount?: number;
}

/** The decision a `PermissionRequest` hook prints (`hookSpecificOutput.decision`). */
export type HookDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: Array<Record<string, unknown>> }
  | { behavior: "deny"; message: string; interrupt?: boolean };

/** What a hook prints: Claude Code's `PermissionRequest` decision, or a Cursor before-hook's answer (cursor-approvals.ts). */
export type AnyDecision = HookDecision | CursorDecision;

/** How a request is put to the owner: one card or several (a question each), and how the choices become the hook's decision. */
export interface Mapping<D extends AnyDecision = AnyDecision> {
  cards: CardSpec[];
  /**
   * The decision for the options chosen, one per card in order; null when the choices make none (for Claude Code never expected;
   * for Cursor, "ask me at the terminal").
   */
  decide(chosen: string[]): D | null;
}

/** What Claude Code hands a `PermissionRequest` hook (measured on 2.1.322); everything else in it is ignored. */
export interface PermissionEvent {
  session_id: string;
  cwd: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  permission_mode?: string;
  permission_suggestions?: unknown[];
  transcript_path?: string;
  agent_id?: string;
  agent_type?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/**
 * Whether the asking subagent is one the Agent tool started, which shows no dialog while its hook waits: Claude Code keeps its
 * record directly under the conversation's `subagents` directory, a workflow agent's one level further (measured on 2.1.354 and
 * 2.1.355). False when that cannot be seen.
 */
function agentToolAgent(e: PermissionEvent): boolean {
  if (!e.transcript_path?.endsWith(".jsonl") || !e.agent_id || !/^[A-Za-z0-9_-]{1,128}$/.test(e.agent_id)) return false;
  return fs.existsSync(path.join(e.transcript_path.slice(0, -".jsonl".length), "subagents", `agent-${e.agent_id}.meta.json`));
}
/** The end of `s`, at most `max` characters (where an answer sums up), marked as cut when it is. */
const cutEnd = (s: string, max: number): string => (s.length > max ? `…${s.slice(-(max - 1))}` : s);

/** A question card offers at most this many answers: the chat shows at most four buttons on a card. */
export const MAX_QUESTION_OPTIONS = 4;
/**
 * The most of a request's input (as JSON, after masking credentials) a card carries. A request is approved from the phone only
 * when the card shows all of it: one that is longer is shown cut, with only the options that turn it down, and has to be
 * approved at the terminal, so nothing can be approved that the owner was not shown. Well inside one event's limit.
 */
export const CARD_INPUT_MAX = 12 * 1024;
/** The most of a subagent's type a request's `asked_by` carries. */
export const ASKED_BY_MAX = 80;
/** How often the panes of the pending requests are read for an answer given at the terminal. */
export const PANE_WATCH_MS = 2_000;
/**
 * A prompt answered at the terminal can be told as gone only once it was seen there, and a person may answer within a second: for
 * {@link PANE_WATCH_FAST_FOR_MS} after a card is put out or ends (the next prompt in a queue is drawn then), a pane whose prompt has
 * not been seen is read this often.
 */
export const PANE_WATCH_FAST_MS = 300;
export const PANE_WATCH_FAST_FOR_MS = 10_000;
/** How often the transcripts of the agents with a request open are read for its call's result: they may be on a network file system. */
export const TRANSCRIPT_WATCH_MS = 10_000;
/** How long after a request a call written to the transcript can still be the one that asked. */
const CALL_WRITTEN_SLACK_MS = 5_000;
/** How long before a request its call can have been written: it may wait behind the other calls of its batch. */
const CALL_WRITTEN_BEFORE_MS = 60 * 60_000;
/** How many requests' calls, and ids of calls that ended one, are remembered. */
const CALLS_MAX = 512;
/** The longest option name the wire carries whole (`OfferedOption.name`). */
export const OPTION_NAME_MAX = 200;
export const TOO_LONG_NOTE = "Too long to show in full here: it can only be turned down from the phone; approve it at the terminal.";
/** What Claude reads when the owner turns a request down from the phone. */
export const DENIED_MESSAGE = "The user declined this from their phone (Claw).";
export const PLAN_KEEP_MESSAGE = "The user asked to keep planning (answered from their phone via Claw); do not start yet.";

/** Parse what the hook was handed; null for anything that is not a permission request it can describe. */
export function parsePermissionEvent(raw: unknown): PermissionEvent | null {
  if (!isObject(raw) || raw.hook_event_name !== "PermissionRequest") return null;
  const { session_id: sid, cwd, tool_name: tool, tool_input: input } = raw;
  if (typeof sid !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(sid)) return null;
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || typeof tool !== "string" || tool === "" || !isObject(input)) return null;
  return {
    session_id: sid, cwd, tool_name: tool, tool_input: input,
    ...(typeof raw.permission_mode === "string" ? { permission_mode: raw.permission_mode } : {}),
    ...(Array.isArray(raw.permission_suggestions) ? { permission_suggestions: raw.permission_suggestions } : {}),
    ...(typeof raw.transcript_path === "string" ? { transcript_path: raw.transcript_path } : {}),
    ...(typeof raw.agent_id === "string" ? { agent_id: raw.agent_id } : {}),
    ...(typeof raw.agent_type === "string" ? { agent_type: raw.agent_type } : {}),
  };
}

/** The card kind (the ACP tool kinds the chat already knows) for a tool. */
export function toolKind(tool: string): string {
  if (tool === "Bash" || tool === "PowerShell") return "execute";
  if (EDIT_TOOLS.has(tool)) return "edit";
  if (tool === "AskUserQuestion") return "question";
  if (tool === "ExitPlanMode") return "switch_mode";
  if (tool.startsWith("mcp__")) return "mcp";
  if (tool === "WebFetch" || tool === "WebSearch") return "fetch";
  return "other";
}

/** The rule suggestions Claude Code offered that may be kept for this session only: allow rules, nothing that changes the mode. */
export function sessionRules(suggestions: unknown[] | undefined): Array<Record<string, unknown>> {
  if (!suggestions) return [];
  return suggestions
    .filter((s): s is Record<string, unknown> => isObject(s) && s.type === "addRules" && s.behavior === "allow" && Array.isArray(s.rules) && s.rules.length > 0)
    .map((s) => ({ type: "addRules", rules: s.rules, behavior: "allow", destination: "session" }));
}

const ruleText = (rules: Array<Record<string, unknown>>): string =>
  rules.flatMap((r) => (r.rules as unknown[])).filter(isObject)
    .map((r) => (typeof r.ruleContent === "string" ? `${r.toolName}(${r.ruleContent})` : String(r.toolName))).join(", ");

/**
 * How one request is put to the owner, or null when no card can carry it (the terminal answers it as before). Every option is
 * one the terminal also offers; none switches the session into a mode that stops asking (auto, accept edits, bypass), and an
 * "always" answer is kept for this session only.
 */
export function mapRequest(e: PermissionEvent): Mapping<HookDecision> | null {
  if (e.tool_name === "AskUserQuestion") return mapQuestions(e);
  if (e.tool_name === "ExitPlanMode") return mapPlan(e);
  const shown = shownInput(redactDeep(e.tool_input));
  // The rule an "always" answer adds is named in that option itself, in full (never added to the input, which is the request's own
  // and must show exactly what will run); a rule too long to name there is not offered.
  const always = `Always allow this session: ${ruleText(sessionRules(e.permission_suggestions))}`;
  const rules = always.length <= OPTION_NAME_MAX ? sessionRules(e.permission_suggestions) : [];
  const options: OfferedOption[] = [
    ...(shown.complete ? [{ optionId: "allow", name: "Yes", kind: "allow_once" }] : []),
    ...(shown.complete && rules.length ? [{ optionId: "allow-session", name: always, kind: "allow_always" }] : []),
    { optionId: "deny", name: "No", kind: "reject_once" },
    { optionId: "deny-stop", name: "No, and stop", kind: "reject_once" },
  ];
  return {
    cards: [{ tool: toolTitle(e), kind: toolKind(e.tool_name), input: shown.input, options }],
    decide([c]) {
      if (c === "allow" && shown.complete) return { behavior: "allow" };
      if (c === "allow-session" && shown.complete && rules.length) return { behavior: "allow", updatedPermissions: rules };
      if (c === "deny") return { behavior: "deny", message: DENIED_MESSAGE };
      if (c === "deny-stop") return { behavior: "deny", message: DENIED_MESSAGE, interrupt: true };
      return null;
    },
  };
}

/** The files a Codex patch (`apply_patch`) adds, changes or deletes, as its own headers name them. */
export function patchFiles(patch: unknown): string[] {
  if (typeof patch !== "string") return [];
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]!.trim()).filter((f) => f !== "");
}

/** A Codex card's title (measured on 0.153.4: `Bash` with `command`, `apply_patch` with the patch as `command`, `mcp__<server>__<tool>`). */
export function codexTitle(e: PermissionEvent): string {
  const i = e.tool_input;
  if (e.tool_name === "Bash") return oneLine(`Run: ${oneLine(i.command, 160)}`, 200);
  if (e.tool_name === "apply_patch") {
    const files = patchFiles(i.command);
    return oneLine(files.length ? `Edit ${files.join(", ")}` : "Apply a patch", 200);
  }
  if (e.tool_name.startsWith("mcp__")) return oneLine(`MCP tool ${oneLine(e.tool_name.slice(5).replace("__", " / "), 120)}`, 200);
  return oneLine(e.tool_name, 80);
}

/** The card kind for a Codex tool. */
export function codexKind(tool: string): string {
  if (tool === "Bash") return "execute";
  if (tool === "apply_patch") return "edit";
  if (tool.startsWith("mcp__")) return "mcp";
  return "other";
}

/**
 * How a Codex request is put to the owner: *Yes* or *No*. Codex 0.153.4 reads only `behavior` and `message` from a
 * `PermissionRequest` hook and treats `updatedInput`, `updatedPermissions` or `interrupt` as a failure (it refuses the call),
 * so there is no "always" and no "stop" here; those stay at the terminal.
 */
export function mapCodexRequest(e: PermissionEvent): Mapping {
  const shown = shownInput(redactDeep(e.tool_input));
  const options: OfferedOption[] = [
    ...(shown.complete ? [{ optionId: "allow", name: "Yes", kind: "allow_once" }] : []),
    { optionId: "deny", name: "No", kind: "reject_once" },
  ];
  return {
    cards: [{ tool: codexTitle(e), kind: codexKind(e.tool_name), input: shown.input, options }],
    decide([c]) {
      if (c === "allow" && shown.complete) return { behavior: "allow" };
      if (c === "deny") return { behavior: "deny", message: DENIED_MESSAGE };
      return null;
    },
  };
}

/** The input as the card carries it: whole when it fits, else cut and marked (`complete: false`). */
export function shownInput(masked: unknown): { input: unknown; complete: boolean } {
  const text = JSON.stringify(masked ?? null);
  if (Buffer.byteLength(text, "utf8") <= CARD_INPUT_MAX) return { input: masked ?? null, complete: true };
  return { input: { truncated: true, note: TOO_LONG_NOTE, shown: boundedInput(text, CARD_INPUT_MAX - 512) }, complete: false };
}

interface Question { question: string; header: string; labels: string[]; descriptions: string[] }

function mapQuestions(e: PermissionEvent): Mapping<HookDecision> | null {
  const raw = e.tool_input.questions;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return null;
  const qs: Question[] = [];
  for (const q of raw) {
    if (!isObject(q) || typeof q.question !== "string" || q.question === "" || q.multiSelect === true || !Array.isArray(q.options)) return null;
    const opts = q.options.filter(isObject);
    if (opts.length === 0 || opts.length > MAX_QUESTION_OPTIONS || opts.length !== q.options.length) return null;
    if (opts.some((o) => typeof o.label !== "string" || o.label === "")) return null;
    const labels = opts.map((o) => o.label as string);
    if (new Set(labels).size !== labels.length) return null;
    qs.push({ question: q.question, header: typeof q.header === "string" ? q.header : "", labels, descriptions: opts.map((o) => (typeof o.description === "string" ? o.description : "")) });
  }
  const cards: CardSpec[] = [];
  for (const [qi, q] of qs.entries()) {
    // The answers are the buttons (their labels, as the terminal shows them); what each means is in the card's body.
    const shown = shownInput(redactDeep({ header: q.header, question: q.question, options: q.labels.map((l, i) => ({ label: l, description: q.descriptions[i] })) }));
    if (!shown.complete) return null;
    cards.push({
      tool: oneLine(q.question, 200),
      kind: "question",
      input: shown.input,
      options: q.labels.map((l, i) => ({ optionId: `a${i}`, name: oneLine(l, 200), kind: "allow_once" })),
      ...(qs.length > 1 ? { questionIndex: qi, questionCount: qs.length } : {}),
    });
  }
  return {
    cards,
    decide(chosen) {
      if (chosen.length !== qs.length) return null;
      const answers: Record<string, string> = {};
      for (let i = 0; i < qs.length; i++) {
        const m = /^a(\d+)$/.exec(chosen[i]!);
        const label = m ? qs[i]!.labels[Number(m[1])] : undefined;
        if (label === undefined) return null;
        answers[qs[i]!.question] = label;
      }
      return { behavior: "allow", updatedInput: { ...e.tool_input, answers } };
    },
  };
}

function mapPlan(e: PermissionEvent): Mapping<HookDecision> {
  const plan = typeof e.tool_input.plan === "string" ? e.tool_input.plan : "";
  const heading = /^\s*#+\s*(.+)$/m.exec(plan)?.[1] ?? plan.split("\n").find((l) => l.trim() !== "") ?? "";
  const shown = shownInput(redactDeep({ plan, ...(typeof e.tool_input.planFilePath === "string" ? { planFilePath: e.tool_input.planFilePath } : {}) }));
  return {
    cards: [{
      tool: oneLine(`Plan: ${oneLine(heading, 150) || "ready to start"}`, 200),
      kind: "switch_mode",
      input: shown.input,
      options: [
        ...(shown.complete ? [{ optionId: "plan-approve", name: "Approve (ask before each edit)", kind: "allow_once" }] : []),
        { optionId: "plan-keep", name: "Keep planning", kind: "reject_once" },
      ],
    }],
    decide([c]) {
      // Approved with the mode set back to the one that asks: leaving it out would continue in `acceptEdits` (measured on 2.1.322),
      // a mode a phone may not choose.
      if (c === "plan-approve" && shown.complete) return { behavior: "allow", updatedInput: e.tool_input, updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }] };
      if (c === "plan-keep") return { behavior: "deny", message: PLAN_KEEP_MESSAGE };
      return null;
    },
  };
}

/** The hook's stdout for a decision. */
export function hookOutput(d: HookDecision): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: d } });
}

// --- the local socket ------------------------------------------------------------------

/** Where the hooks reach the connector. Its directory is the state directory, which only this user can enter. */
export const approvalSocketFile = (stateDir: string): string => path.join(stateDir, "approvals.sock");

/** One line each way: the hook's request, the connector's answer. */
export type HookMessage =
  | { v: 1; type: "ask"; event: Record<string, unknown>; agent?: HookAgent; hold_ms?: number; pid?: number }
  | { v: 1; type: "settled"; event: Record<string, unknown>; agent?: HookAgent; tty?: string };
export type ConnectorReply = { v: 1; decision: AnyDecision | null; why?: string };

/** Which coding agent's hooks a request came from. */
export type HookAgent = "claude" | "cursor" | "codex";

/** The largest line either side reads: a plan or a file written whole can be long. */
export const MAX_LINE_BYTES = 2 * 1024 * 1024;

/** What the broker needs from the running connector. */
export interface BrokerDeps {
  /** Open (or find) the Claw session for this conversation; null when Claw cannot or will not take it (the reason is returned). */
  openSession(p: { agent: HookAgent; configDir: string; ref: string; cwd: string; title: string }): Promise<{ sessionId: string } | { refused: string }>;
  /** `after`: the event is sent only once that has settled, e.g. a record the event depends on. */
  emit(sessionId: string, type: string, data: Record<string, unknown>, after?: Promise<unknown>): void;
  audit(event: string, detail: Record<string, unknown>): void;
  /** How long a card waits before it is withdrawn (the hook then leaves the question to the terminal). */
  ttlMs: number;
  /** The clock, in milliseconds (default `performance.now`, which a change of the wall clock does not move): how long a request has waited. */
  now?: () => number;
  /** Whether an event of this type of a Claw session still waits for Claw to acknowledge it (default: none does). */
  held?: (sessionId: string, type: string) => boolean;
  /** Cursor's rules for a Cursor config directory and the conversation's workspace roots (default: read from their files). */
  cursorRules?: (configDir: string, workspaceRoots: string[]) => CursorRules;
  /**
   * Whether a chat follows this conversation through a session of this connector (attached, watched or typed into from the phone):
   * that chat shows the turn's end itself, so it is not told again.
   */
  attached?: (ref: string) => boolean;
  /** Whether a chat shows this conversation now ({@link attached}, less an attach still under way and a chat that is not being sent what the terminal writes). */
  shown?: (ref: string) => boolean;
  /** How long a terminal must go without input after a turn ends before its owner is told (default {@link TURN_END_AWAY_MS}). */
  awayMs?: number;
  /** When a terminal last had input (default: its device's access time). */
  lastInputMs?: (tty: string) => number | null;
  /** How old a run of folded ends may get before it is told without waiting (default {@link TURN_END_RUN_MAX_MS}). */
  runMaxMs?: number;
  /**
   * A terminal's turn or conversation ended (Claude Code's `Stop`, `StopFailure` or `SessionEnd`, Codex's `Stop`), whether or not any
   * request or card was waiting on it: what a conversation then shows on the phone (a terminal in use, a turn running) may have changed.
   * `configDir` is the Claude config directory (or `CODEX_HOME`) the hook was installed for. Called inside the hook's socket handler:
   * it must not throw.
   */
  terminalEnded?: (e: { agent: HookAgent; configDir: string; ref: string; event: "Stop" | "StopFailure" | "SessionEnd" }) => void;
  /**
   * Answering the permission prompt that is still on the terminal's screen when its card is answered (terminal-answer.ts): `pane` finds
   * the tmux pane of the process that asked (the hook's `pid`, looked up while it waits), `answer` reads the screen and presses the one
   * key. Absent (or off by setting): the card's answer goes to the hook only, as before.
   */
  screenAnswer?: {
    pane(p: { configDir: string; pid: number }): AnswerJob["pane"];
    answer(job: AnswerJob): Promise<AnswerResult>;
  };
  /**
   * The cards that are out, kept on disk until they are answered or withdrawn: a connector that ends without doing either (it was
   * killed) leaves them to its next run to close (session-store.ts `takePending`). Only the session's and the card's ids.
   */
  remember?: {
    /** Settles once the record is on disk: the card is not sent before that. */
    add(sessionId: string, actionId: string): Promise<unknown> | void;
    remove(sessionId: string, actionId: string): void;
  };
  /** How often the panes are read (default {@link PANE_WATCH_MS}). */
  watchMs?: number;
  /** How often while a prompt just put out has not been seen yet (default {@link PANE_WATCH_FAST_MS}). */
  watchFastMs?: number;
  /** How often the transcripts are read (default {@link TRANSCRIPT_WATCH_MS}). */
  transcriptMs?: number;
}

/**
 * How long nobody may type in a terminal after a turn ended there before its owner is told it ended: the person who sent the
 * prompt and stayed sees the end themselves, and someone who walked away is told once a minute has passed, as Claw tells a wait.
 */
export const TURN_END_AWAY_MS = 60_000;
/** The most of the agent's last message an end carries (its end: where an answer sums up). Claw keeps less. */
export const TURN_END_MESSAGE_MAX = 2000;
/**
 * Turns started by something other than a person (another session's message, a scheduled prompt) that end one after another are
 * told as one end: at most this many of the earlier ones' last words go with the newest, each cut to {@link TURN_END_EARLIER_CHARS}.
 */
export const TURN_END_EARLIER_MAX = 5;
export const TURN_END_EARLIER_CHARS = 400;
/**
 * Such a run of ends is told once its first end is this old, without waiting for the terminal to be quiet after the newest one: a
 * conversation that works on its own without a minute's pause is still heard of.
 */
export const TURN_END_RUN_MAX_MS = 15 * 60_000;
/** What a hook names as the terminal a session runs in (codex-terminal.ts `terminalOf`). */
const TTY_RE = /^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9]+)$/;
/** The errors Claude Code names in `StopFailure` are words; anything else is cut to one. */
const ERROR_RE = /^[a-z_]{1,40}$/;

/** A turn that ended in a terminal, waiting to see whether anyone is there. */
interface Ending {
  ref: string;
  agent: HookAgent;
  configDir: string;
  cwd: string;
  tty: string;
  at: number;
  outcome: "done" | "error";
  error: string | null;
  message: string;
  /**
   * Who started the turn (turn-origin.ts), null when the transcript does not say: Claw then tells the end as it did before it
   * knew. A run of ends of turns nobody typed is folded into its newest (`turns`, `earlier`, `since`).
   */
  origin: TurnOrigin | null;
  /** How many turns' ends this one stands for (itself and the earlier ones folded into it). */
  turns: number;
  /** The last words of the earlier turns folded into it, oldest first, at most {@link TURN_END_EARLIER_MAX}. */
  earlier: string[];
  /** Whether each of `earlier` is the last words of a turn that failed (same order, same length). */
  earlierFailed: boolean[];
  /** How many of the earlier turns folded into it failed: a failure is never hidden behind a later turn that finished. */
  failedEarlier: number;
  /** How many of the earlier turns folded into it asked the person something, counted whether or not their words are kept. */
  askedEarlier: number;
  /** When the first of the folded ends came. */
  since: number;
  timer: NodeJS.Timeout;
  /**
   * Why the end was taken back, when that also decides what becomes of a session opened for it meanwhile: the conversation
   * ended (`closed` is the session the end of it closed, if one was known then), or the connector is stopping.
   */
  gone?: { ended: true; closed: string | undefined } | { stopped: true };
}

/**
 * Where a request's prompt can be on a screen: the tmux pane its hook's process runs in (`key`) once that is found; null when it is not
 * known (no process named, not in a tmux pane, the look failed), undefined while it is being looked up. A request whose pane is not known
 * may be in any pane.
 */
interface Spot { key: string | null | undefined }
const paneKey = (p: PaneRef): string => `${p.socket}\u0000${p.pane}`;
const sameSpot = (s: Spot, key: string): boolean => s.key === undefined || s.key === null || s.key === key;
/**
 * How much of a request's time may be left when its hook goes away for the hook still to be taken as stopped for the time: Claude Code
 * counts the hook's `timeout` from before the connector heard of the request. At most a tenth of the time (a short hold, Cursor's).
 */
const HOOK_TIME_SLACK_MS = 15_000;
/** How many asks are remembered to tell whether one came after a card was answered. */
const ASK_LOG_MAX = 512;
/** How many panes remember which conversation asked there last. */
const PANES_MAX = 256;
/** How many requests dropped with their prompt possibly still on a screen are remembered. */
const LINGERING_MAX = 256;

interface Card { actionId: string; spec: CardSpec; chosen: string | null }
interface Pending {
  id: string;
  ref: string;
  sessionId: string;
  tool: string;
  input: string;
  /** Cursor: the call's id, which its after-hooks name. */
  toolUseId: string | null;
  /** When the hook asked (the connector's clock), and how long the card may wait from then: what says why a hook that goes away did. */
  askedAt: number;
  waitMs: number;
  /**
   * Claude Code: the subagent that asked (its `agent_id`), null for the main conversation. Its events name the agent too, so a
   * request is settled only by an event of the same agent ({@link ApprovalBroker.settled}).
   */
  agentId: string | null;
  /** Claude Code's Bash request as a prompt on a screen is matched against (terminal-answer.ts); null for any other request. */
  promptReq: PromptRequest | null;
  /** The pane of the process that asked, looked up while its hook waited (a hook that named its process, the setting on); else null. */
  pane: AnswerJob["pane"] | null;
  /** Where its prompt can be, for the requests that may be mistaken for one another on a screen. */
  spot: Spot;
  /** The pane, once its lookup has found it: what is read for an answer given at the terminal. */
  found: { pane: PaneRef; tmux: TmuxRunner } | null;
  /** Whether its prompt was seen on that screen, and since when the normal screen has shown there since (null: it does not). */
  seen: boolean;
  /** Whether another dialog was seen on that screen while this request waited. */
  behind: boolean;
  normalSince: number | null;
  /** Its place in the terminal's queue of dialogs when it was last seen shown, and since when the queue has shown the next place. */
  queued: { at: number; of: number } | null;
  passedSince: number | null;
  /** Its hook was answered with no decision so that the terminal asks too: the hook's going says nothing, and only a key answers it. */
  released: boolean;
  /** An Agent tool subagent's: no dialog of it is on a screen until its hook is let go. */
  quiet: boolean;
  /** Claude Code: its call as the agent's transcript is to show it. */
  call: Call | null;
  mapping: Mapping;
  cards: Card[];
  /** False when the hook was no longer there to hear it. */
  reply: (r: ConnectorReply) => boolean;
  timer: NodeJS.Timeout;
}

/** Whether no dialog of a request can be on a screen: an Agent tool subagent's, its hook not released. */
const unseen = (p: { quiet: boolean; released: boolean }): boolean => p.quiet && !p.released;

/** One request's call, kept in the order asked: the transcript's call of the same agent, name and input that is this one (`use`). */
interface Call {
  ref: string;
  agentId: string | null;
  tool: string;
  input: string;
  /** The conversation's transcript, and the config directory it must lie in. */
  transcript: string;
  configDir: string;
  /** The wall clock, which the transcript's entries are stamped with. */
  askedWall: number;
  use: string | null;
}

/** A released request whose card was answered and whose key is still to be pressed: its events still end it. */
interface Waiting {
  ref: string;
  sessionId: string;
  actionId: string;
  answer: ScreenAnswer;
  agentId: string | null;
  tool: string;
  input: string;
  askedAt: number;
  call: Call | null;
  ended: boolean;
  /** Whether Claude Code denied the call by itself meanwhile: whatever became of the key, the answer did not decide it. */
  denied: boolean;
  /** Whether the person was told that the answer waits. */
  told: boolean;
  /** When an *allow* was given (the wall clock, as the transcript's); null for a *deny*. */
  allowedWall: number | null;
  /** Whether the person had refused the call at the terminal before the card allowed it. */
  refused: boolean;
}

/** A request allowed on its card, whose call has no result yet. */
interface Given { ref: string; sessionId: string; actionId: string; agentId: string | null; tool: string; input: string; askedAt: number; call: Call | null; allowedWall: number }
const GIVEN_MAX = 256;

/** A released request's card: *Yes* and *No* only, as a key can give them (no rule for the session, no stop). */
const releasedCards = (m: Mapping): Mapping => ({
  cards: m.cards.map((c) => ({ ...c, options: c.options.filter((o) => o.optionId === "allow" || o.optionId === "deny") })),
  decide: (chosen) => m.decide(chosen),
});

/** The tools whose input Claude Code changes between the request and the result (answers added, plan injected): matched by name. */
const MATCH_BY_NAME = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * Who ended a request that nobody answered at the phone, when the connector does not know that the terminal did: the agent's turn
 * went on (a new prompt, its end, its subagent's stop). Claw says "no longer waiting" for it, never "answered in the terminal".
 */
const SETTLED_MOVED_ON = "moved_on";

/** The subagent a Claude Code hook event is about (`agent_id`); null for the main conversation, whose hooks carry none. */
const agentIdOf = (raw: Record<string, unknown>): string | null => (typeof raw.agent_id === "string" && raw.agent_id !== "" ? raw.agent_id : null);

/**
 * Holds the requests the hooks are waiting on, one card (or one per question) each, and settles each exactly once: by the
 * owner's choice, by the terminal answering first, by the hook going away, or by the timeout.
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, Pending>();
  /**
   * Every ask, numbered, with where its prompt can be: one that came after a card was answered, from anything that may run in the pane
   * the key would go to, may be what the screen shows. (Not by conversation: after `/clear` or `/resume` another session shows its
   * prompts in the same pane.)
   */
  private askSeq = 0;
  private readonly askLog: Array<{ seq: number; spot: Spot }> = [];
  /** The conversation that asked last in each pane the connector found: a card of another conversation is not answered on that screen. */
  private readonly lastOnPane = new Map<string, { ref: string; seq: number }>();
  /**
   * Bash requests of Claude Code's whose card is not out yet (Claw is opening the session): their prompt can be the one on the screen,
   * so they count with the pending ones when a prompt is matched to the request that was answered.
   */
  private readonly inFlight = new Set<{ ref: string; req: PromptRequest; spot: Spot; quiet: boolean }>();
  /**
   * Bash requests whose card was answered and whose screen is still being answered (terminal-answer.ts): no longer pending, but their
   * prompt may still be on the screen, and another answer waiting its turn must not take that prompt for its own.
   */
  private readonly answering = new Set<{ ref: string; req: PromptRequest; spot: Spot }>();
  /**
   * Bash requests that were dropped (their time ran out, the hook went away, Claw closed the session) while their prompt may still be on
   * a screen: the hook let go, but Claude Code keeps its own dialog. They stay competitors for their pane, like any pending request, until
   * there is evidence the prompt is gone: that call's result, its agent's next prompt, turn's end or stop, the session's end, or a read of
   * the pane that shows no dialog at all.
   */
  private readonly lingering = new Set<{ ref: string; agentId: string | null; tool: string; input: string; req: PromptRequest; spot: Spot }>();
  private readonly byAction = new Map<string, Pending>();
  /** Released requests whose card was answered and whose key waits for its prompt (terminal-answer.ts). */
  private readonly waiting = new Set<Waiting>();
  /**
   * Requests allowed on their card, until something says what became of the call. An *allow* that comes after Claude Code denied the call by
   * itself does nothing, and the card is still out until that is known (`PostToolBatch` comes when the whole batch is over): the
   * denial is then said, for a hook that was held as well as for a released one.
   */
  private readonly given = new Set<Given>();
  /** The calls of the requests asked, ended or not, oldest first: the order tells the same call asked twice apart. */
  private readonly calls: Call[] = [];
  /** The ids of the calls whose result has ended a request, whichever of the transcript and the hook's event said it first. */
  private readonly consumed = new Set<string>();
  private readonly transcripts = new Map<string, TranscriptCalls>();
  private transcriptWatcher: NodeJS.Timeout | null = null;
  /** The look at the transcripts under way or done last, and the one to follow it (one at most: it sees all asked about by then). */
  private lastLook: Promise<void> = Promise.resolve();
  private nextLook: Promise<void> | null = null;
  private watcher: NodeJS.Timeout | null = null;
  private looking = false;
  /** Until when (the connector's clock) a prompt not yet seen is looked for often. */
  private fastUntil = 0;
  /** Claw sessions this connector opened for terminal conversations, by conversation id. */
  private readonly sessions = new Map<string, string>();
  private readonly owned = new Set<string>();
  /** Turns that ended in a terminal, one per conversation: told once the terminal has had no input for `awayMs`. */
  private readonly endings = new Map<string, Ending>();
  /**
   * Ends a new prompt came after before they were told, one per conversation: who started that prompt's turn is known only once
   * it ends. A turn a person started drops it (they are at the terminal); a turn nobody typed carries it on (`turnEnded`).
   */
  private readonly held = new Map<string, Ending>();
  /**
   * Ends whose session Claw is opening, taken back meanwhile or not: the end of the conversation or a stop in that time still
   * marks them gone, so a session that opens after the conversation ended is closed rather than kept.
   */
  private readonly opening = new Set<Ending>();

  constructor(private readonly d: BrokerDeps) {}

  private now(): number { return this.d.now ? this.d.now() : performance.now(); }

  /** Whether a Claw session is one of these (its commands come here, not to an agent). */
  owns(sessionId: string): boolean { return this.owned.has(sessionId); }

  get size(): number { return this.pending.size + [...this.waiting].filter((w) => !w.ended).length; }

  /**
   * A hook asks. `reply` is called exactly once (and returns false when the hook was no longer there to hear it). `configDir` is the Claude config directory (or, for Codex, `CODEX_HOME`) the hook
   * was installed for, which says which agent the conversation belongs to.
   */
  async ask(raw: Record<string, unknown>, configDir: string, reply: (r: ConnectorReply) => unknown, agent: "claude" | "codex" = "claude", pid?: number): Promise<() => void> {
    const askedAt = this.now();
    let done = false;
    const once = (r: ConnectorReply) => { if (done) return true; done = true; return reply(r) !== false; };
    const e = parsePermissionEvent(raw);
    if (!e) { once({ v: 1, decision: null, why: "not_a_permission_request" }); return () => {}; }
    // Where its prompt can be: for a Claude Code hook that named its process, the pane found now, while that process is alive (it is what
    // proves which pane it is); otherwise nowhere known. Registered before anything else can end the ask.
    const seq = ++this.askSeq;
    const lookup: AnswerJob["pane"] | null = agent === "claude" && this.d.screenAnswer && Number.isSafeInteger(pid) && pid! > 1
      ? this.d.screenAnswer.pane({ configDir, pid: pid! }).catch((err: unknown) => ({ ok: false as const, why: err instanceof Error ? err.message : String(err) }))
      : null;
    const spot: Spot = { key: lookup ? undefined : null };
    if (lookup) {
      void lookup.then((r) => {
        spot.key = r.ok ? paneKey(r.pane) : null;
        if (r.ok) this.onPane(paneKey(r.pane), e.session_id, seq);
      });
    }
    this.askLog.push({ seq, spot });
    if (this.askLog.length > ASK_LOG_MAX) this.askLog.shift();
    // The hook already leaves a session in such a mode alone (approval-skip.ts); this holds for a hook of another version too,
    // and for Codex, whose events carry the same `permission_mode` (`bypassPermissions` under approval policy `never`). Claude
    // Code's bypass mode is not one of them: the hard prompts it still raises there are carded.
    if (e.permission_mode !== undefined && neverAsksIn(agent, e.permission_mode)) {
      this.d.audit("approval_skipped", { ref: e.session_id, tool: e.tool_name, reason: "unattended_mode", mode: e.permission_mode });
      once({ v: 1, decision: null, why: "unattended_mode" });
      return () => {};
    }
    const mapping = agent === "codex" ? mapCodexRequest(e) : mapRequest(e);
    if (!mapping) {
      this.d.audit("approval_skipped", { ref: e.session_id, tool: e.tool_name, reason: "no_card_shape" });
      once({ v: 1, decision: null, why: "no_card_shape" });
      return () => {};
    }
    // A subagent is told apart by its `agent_id` for Claude Code only (the one agent whose hooks are measured to carry it).
    const agentId = agent === "claude" && e.agent_id ? e.agent_id : null;
    // A Bash request of Claude Code's has a prompt on the screen that can be matched to it, and, when the hook named its process, answered
    // with the card (answerScreen).
    const screen = agent === "claude" && e.tool_name === "Bash"
      ? { req: { tool: "Bash", input: e.tool_input, agentType: agentId ? (e.agent_type ?? null) : null, sub: agentId !== null }, pane: lookup, spot } : null;
    const askedBy = agentId && e.agent_type ? oneLine(redactText(e.agent_type).text, ASKED_BY_MAX) : "";
    const quiet = agentId !== null && agentToolAgent(e);
    const call: Call | null = agent === "claude" && e.transcript_path && path.isAbsolute(e.transcript_path) && e.transcript_path.endsWith(".jsonl")
      ? { ref: e.session_id, agentId, tool: e.tool_name, input: canon(e.tool_input), transcript: e.transcript_path, configDir, askedWall: Date.now(), use: null } : null;
    if (call && this.calls.push(call) > CALLS_MAX) this.calls.shift();
    return this.put({ agent, configDir, ref: e.session_id, cwd: e.cwd, tool: e.tool_name, input: canon(e.tool_input), toolUseId: null, agentId, quiet, call, askedBy, screen, mapping, askedAt, waitMs: this.d.ttlMs }, once, () => done);
  }

  /** The hook refused a subagent's request itself (approval-skip.ts): recorded, to be counted. */
  refused(raw: Record<string, unknown>): void {
    const text = (v: unknown) => (typeof v === "string" ? oneLine(v, 128) : undefined);
    this.d.audit("approval_refused_subagent", { ref: text(raw.session_id), tool: text(raw.tool_name), agent_id: text(raw.agent_id), agent_type: text(raw.agent_type) });
  }

  /**
   * A Cursor before-hook asks (cursor-approvals.ts). A call Cursor would not ask about is answered at once with no decision;
   * any other is put on the phone for up to `holdMs` (Cursor waits that long), then left to Cursor's own question.
   */
  async askCursor(raw: Record<string, unknown>, configDir: string, holdMs: number, reply: (r: ConnectorReply) => void): Promise<() => void> {
    const askedAt = this.now();
    let done = false;
    const once = (r: ConnectorReply) => { if (done) return true; done = true; reply(r); return true; };
    const e = parseCursorEvent(raw);
    if (!e) { once({ v: 1, decision: null, why: "not_a_cursor_request" }); return () => {}; }
    const rules = (this.d.cursorRules ?? loadCursorRules)(configDir, e.workspaceRoots);
    if (!cursorWouldAsk(e, rules)) { once({ v: 1, decision: null, why: "cursor_would_not_ask" }); return () => {}; }
    const mapping = mapCursorRequest(e);
    const tool = e.event === "beforeShellExecution" ? "Shell" : `MCP:${e.tool}`;
    const input = canon(e.event === "beforeShellExecution" ? e.command : e.args);
    // The hold the hook's entry names, within the bounds `hooks install --hold` takes (a value from the socket is never trusted further).
    const waitMs = holdMs >= CURSOR_HOLD_MIN_S * 1000 && holdMs <= CURSOR_HOLD_MAX_S * 1000
      ? Math.min(Math.round(holdMs), this.d.ttlMs)
      : Math.min(CURSOR_HOLD_DEFAULT_S * 1000, this.d.ttlMs);
    return this.put({ agent: "cursor", configDir, ref: e.ref, cwd: e.cwd, tool, input, toolUseId: e.toolUseId, agentId: null, quiet: false, call: null, askedBy: "", screen: null, mapping, askedAt, waitMs }, once, () => done);
  }

  /** Open (or find) the conversation's Claw session, put the request's cards on it and wait for them to be settled. */
  private async put(
    q: { agent: HookAgent; configDir: string; ref: string; cwd: string; tool: string; input: string; toolUseId: string | null; agentId: string | null; quiet: boolean; call: Call | null; askedBy: string; screen: { req: PromptRequest; pane: AnswerJob["pane"] | null; spot: Spot } | null; mapping: Mapping; askedAt: number; waitMs: number },
    once: (r: ConnectorReply) => boolean, isDone: () => boolean,
  ): Promise<() => void> {
    // The conversation is at work again (a background task woke it): an end said before is not the end any more.
    this.dropEnding(q.ref, "asked");
    const title = oneLine(path.basename(q.cwd), 80) || q.cwd;
    // (its prompt may be on the screen while Claw opens the session: it is counted from now until its card is pending)
    const flight = q.screen ? { ref: q.ref, req: q.screen.req, spot: q.screen.spot, quiet: q.quiet } : null;
    if (flight) this.inFlight.add(flight);
    const opened = await this.d.openSession({ agent: q.agent, configDir: q.configDir, ref: q.ref, cwd: q.cwd, title }).catch((err: unknown) => ({ refused: `open_failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200) }));
    // (an Agent tool subagent's pane is waited for, while the request still counts as in flight: it is released only with one that was
    // proved while its hook was alive)
    const found = q.quiet && q.screen?.pane && !("refused" in opened) && !isDone() ? await q.screen.pane : null;
    // (a dialog its pane cannot show whole could not be answered with a key: that request's hook stays held)
    const fits = found?.ok === true && await this.dialogFits(found.pane, found.tmux, q.screen!.req);
    if (flight) this.inFlight.delete(flight);
    if ("refused" in opened) {
      this.d.audit("approval_not_sent", { ref: q.ref, tool: q.tool, reason: opened.refused });
      once({ v: 1, decision: null, why: opened.refused });
      return () => {};
    }
    if (isDone()) return () => {};
    const sid = opened.sessionId;
    this.started(sid, q.ref, title, q.agent, q.cwd);
    // An Agent tool subagent's Bash request with a proven pane: the terminal is to ask it too, which it does only once the hook has
    // exited. Not while another's dialog that reads the same may be on that screen. (No `await` from here until `released` is set:
    // two such requests never both find the way free.)
    const twin = fits && found?.ok === true && this.twinOn(paneKey(found.pane), q.screen!.req);
    const release = q.quiet && fits && !twin;
    const mapping = release ? releasedCards(q.mapping) : q.mapping;
    const p: Pending = {
      id: randomUUID(), ref: q.ref, sessionId: sid, tool: q.tool, input: q.input, toolUseId: q.toolUseId, askedAt: q.askedAt, waitMs: q.waitMs, agentId: q.agentId, mapping,
      promptReq: q.screen?.req ?? null,
      pane: q.screen?.pane ?? null,
      spot: q.screen?.spot ?? { key: null },
      found: found?.ok ? { pane: found.pane, tmux: found.tmux } : null,
      seen: false,
      behind: false,
      normalSince: null,
      queued: null,
      passedSince: null,
      released: false,
      quiet: q.quiet,
      call: q.call,
      cards: mapping.cards.map((spec) => ({ actionId: randomUUID(), spec, chosen: null })),
      reply: once,
      // (the time counts from the hook's ask, not from here: Claw may have taken a while to open the session, and the hook's own clock
      // started with the ask)
      timer: setTimeout(() => this.settle(p, null, "timeout", true), Math.max(0, q.waitMs - (this.now() - q.askedAt))),
    };
    p.timer.unref?.();
    this.pending.set(p.id, p);
    if (!found) void q.screen?.pane?.then((r) => { if (r.ok) { p.found = { pane: r.pane, tmux: r.tmux }; this.watch(); } });
    for (const c of p.cards) {
      this.byAction.set(c.actionId, p);
      // (on disk before it is sent, so that a run that ends can never leave it answerable)
      const recorded = this.d.remember?.add(sid, c.actionId);
      this.d.emit(sid, "permissionRequest", {
        actionId: c.actionId, tool: c.spec.tool, kind: c.spec.kind, input: c.spec.input, toolCallId: null, options: c.spec.options,
        timeout_ms: q.waitMs, origin: "terminal_hook", cwd: q.cwd,
        // Cursor asks at the terminal only once the card is answered or its time is up (cursor-approvals.ts), not meanwhile.
        ...(q.agent === "cursor" ? { terminal_asks: "after_card" } : {}),
        // Codex shows its own prompt once the owner types at the terminal (approval-hook.ts), not as soon as it asks.
        ...(q.agent === "codex" ? { terminal_asks: "on_input" } : {}),
        // Claude Code shows an Agent tool subagent's dialog only once its hook has exited: a hook held for it keeps the terminal waiting.
        ...(q.quiet && !release ? { terminal_asks: "after_answer" } : {}),
        ...(q.askedBy ? { asked_by: q.askedBy } : {}),
        ...(c.spec.questionCount ? { question_index: c.spec.questionIndex, question_count: c.spec.questionCount } : {}),
      }, recorded || undefined);
    }
    this.d.audit("approval_requested", { session_id: sid, ref: q.ref, agent: q.agent, tool: q.tool, ...(q.agentId ? { agent_id: q.agentId } : {}), actions: p.cards.map((c) => c.actionId) });
    if (release) {
      p.released = true;
      if (once({ v: 1, decision: null, why: "released" })) {
        this.d.audit("approval_released", { session_id: sid, ref: q.ref, actions: p.cards.map((c) => c.actionId) });
      } else {
        // (the hook had gone before it could be told: nothing opened the dialog, and the card ends as any whose hook went)
        this.hookGone(p);
      }
    } else if (q.quiet) {
      const why = !q.screen ? "tool" : !this.d.screenAnswer ? "setting" : !found?.ok ? "no_pane" : twin ? "same_command" : "pane_too_small";
      this.d.audit("approval_held", { session_id: sid, ref: q.ref, why, actions: p.cards.map((c) => c.actionId) });
    }
    if (p.found) this.watch();
    if (p.call) this.watchTranscripts();
    // The hook went away: stopped by Claude Code (or Codex), or given back to the terminal. A released one was let go by us.
    return () => { if (!p.released) this.hookGone(p); };
  }

  /** Whether the dialog for `req` would be drawn whole on that pane; false when its size cannot be read. */
  private async dialogFits(pane: PaneRef, tmux: TmuxRunner, req: PromptRequest): Promise<boolean> {
    let out: string;
    try { out = await tmux.run(["display-message", "-p", "-t", pane.pane, "#{pane_width} #{pane_height}"]); } catch { return false; }
    const [columns, rows] = out.trim().split(" ").map(Number);
    return Number.isInteger(columns) && Number.isInteger(rows) && bashDialogFits({ columns: columns!, rows: rows! }, req.input, req.agentType);
  }

  /** Whether a request for the same command as `req`, asked by a subagent too, may have its dialog on that pane now. */
  private twinOn(key: string, req: PromptRequest): boolean {
    const command = (r: PromptRequest) => String(r.input.command ?? "").replace(/\s+/g, "");
    const same = (o: { req: PromptRequest; spot: Spot }) => sameSpot(o.spot, key) && o.req.sub === req.sub && command(o.req) === command(req);
    return [...this.pending.values()].some((o) => !unseen(o) && o.promptReq !== null && same({ req: o.promptReq, spot: o.spot }))
      || [...this.inFlight].some((o) => !o.quiet && same(o)) || [...this.answering].some(same) || [...this.lingering].some(same);
  }

  /** Read the transcripts of the open requests' agents every so often, while there are any. */
  private watchTranscripts(): void {
    if (this.transcriptWatcher) return;
    this.transcriptWatcher = setInterval(() => { void this.lookAtTranscripts(); }, this.d.transcriptMs ?? TRANSCRIPT_WATCH_MS);
    this.transcriptWatcher.unref?.();
  }

  private unwatchTranscripts(): void {
    if (this.transcriptWatcher) clearInterval(this.transcriptWatcher);
    this.transcriptWatcher = null;
    this.transcripts.clear();
  }

  /** The requests that have no result for their call yet: pending, or their card answered. */
  private openCalls(): Call[] {
    return [...this.pending.values(), ...[...this.waiting].filter((w) => !w.ended), ...this.given].flatMap((x) => (x.call ? [x.call] : []));
  }

  /**
   * One look for calls that are over: what was appended to each agent's transcript is read, each request is told which of its calls
   * is its own (the same call asked twice, in the order asked), and one whose call has its result ends as the event for it would end
   * it: `timeout` when Claude Code denied it by itself, `terminal` when it ran, and otherwise no longer waiting.
   */
  lookAtTranscripts(): Promise<void> {
    this.nextLook ??= this.lastLook = this.lastLook.then(() => { this.nextLook = null; return this.readTranscripts(); }).catch(() => {});
    return this.nextLook;
  }

  private async readTranscripts(): Promise<void> {
    const agents = new Map<string, Call>();
    for (const c of this.openCalls()) agents.set(`${c.transcript}\u0000${c.agentId ?? ""}`, c);
    if (!agents.size) { this.unwatchTranscripts(); return; }
    for (const [agent, c] of agents) {
      const file = await agentTranscript(c.transcript, c.agentId);
      if (!file) continue;
      const t = this.transcripts.get(agent) ?? new TranscriptCalls();
      this.transcripts.set(agent, t);
      await t.read(file, path.join(c.configDir, "projects"));
      this.endByTranscript(t, this.calls.filter((o) => o.transcript === c.transcript && o.agentId === c.agentId));
    }
  }

  private endByTranscript(t: TranscriptCalls, asked: Call[]): void {
    const taken = new Set(asked.flatMap((c) => (c.use ? [c.use] : [])));
    for (const c of asked) {
      if (c.use) continue;
      // Its call: of the same name and input, no other request's, written by the time it asked and not over before. The one written
      // closest to that time (an old one may have been left with no result by a crash), the first of those written together.
      const could = t.uses.filter((u) => u.name === c.tool && !taken.has(u.id) && !this.consumed.has(u.id)
        && u.at <= c.askedWall + CALL_WRITTEN_SLACK_MS && u.at >= c.askedWall - CALL_WRITTEN_BEFORE_MS
        && (MATCH_BY_NAME.has(u.name) || u.input === c.input) && !((t.results.get(u.id)?.at ?? Infinity) < c.askedWall));
      const latest = Math.max(...could.map((u) => u.at));
      const use = could.find((u) => u.at >= latest - CALL_WRITTEN_SLACK_MS);
      if (!use) continue;
      c.use = use.id;
      taken.add(use.id);
    }
    for (const c of asked) {
      const result = c.use ? t.results.get(c.use) : undefined;
      if (result && !this.consumed.has(c.use!)) this.endCall(c, result);
    }
  }

  private endCall(c: Call, result: ToolResult): void {
    const denied = SAFETY_DENIAL_RE.test(result.text);
    const p = [...this.pending.values()].find((o) => o.call === c);
    const answered = [...[...this.waiting].filter((w) => !w.ended), ...this.given].find((o) => o.call === c);
    if (!p && !answered) return;
    this.consume(c.use!);
    if (p) this.settle(p, null, denied ? "timeout" : result.failed ? SETTLED_MOVED_ON : "terminal", false, denied ? "auto_denied" : "transcript");
    else if (denied) this.deniedAfterAnswer(answered!);
    // (refused before the card allowed it: a later refusal of that kind is a call stopped while it ran)
    else if (result.failed && result.rejected && answered!.allowedWall !== null && result.at < answered!.allowedWall) this.refusedBeforeAnswer(answered!);
    else this.answeredOver(answered!);
    // (a dialog of this call that was left on a screen is gone with it)
    this.forgetLingering((l) => l.ref === c.ref && l.agentId === c.agentId && l.tool === c.tool && l.input === c.input, true);
  }

  private consume(use: string): void {
    this.consumed.add(use);
    if (this.consumed.size > CALLS_MAX) this.consumed.delete(this.consumed.values().next().value!);
  }

  /** A hook's event for call `use` ended this request: the transcript's result for that call is not another's. */
  private endedBy(x: { call: Call | null }, use: string | null): void {
    if (!use) return;
    if (x.call) x.call.use = use;
    this.consume(use);
  }

  /** Read the panes of the pending requests every so often, while there are any: often for a prompt just put out. */
  private watch(): void {
    if (!this.d.screenAnswer) return;
    this.fastUntil = this.now() + PANE_WATCH_FAST_FOR_MS;
    if (this.watcher) return;
    const every = this.d.watchMs ?? PANE_WATCH_MS;
    const tick = Math.min(every, this.d.watchFastMs ?? PANE_WATCH_FAST_MS);
    let waited = 0;
    this.watcher = setInterval(() => {
      waited += tick;
      const fresh = this.now() < this.fastUntil && [...this.pending.values()].some((p) => p.found && p.promptReq && !p.seen);
      if (!fresh && waited < every) return;
      waited = 0;
      void this.lookAtPanes();
    }, tick);
    this.watcher.unref?.();
  }

  private unwatch(): void {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
  }

  /**
   * One look for answers given at the terminal: each pane with a pending Bash request is read once. A request whose prompt was seen
   * there is over once two reads at least {@link WAIT_TIMING.goneMs} apart show either the normal screen with an empty input box, or
   * another request's dialog at the next place of the same queue: shown as `1 of 2`, then `2 of 2` for another. Only an answer
   * moves the queue on: a dialog that comes on top of a waiting one (the main conversation's over a subagent's, measured on
   * 2.1.354) takes its place number and raises the total. A released request whose prompt was never seen, only another's while it
   * waited, is over once the normal screen has shown for {@link WaitTiming.neverMs}: its subagent was stopped before its turn came.
   */
  async lookAtPanes(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      const panes = new Map<string, Pending[]>();
      for (const p of this.pending.values()) {
        if (!p.found || !p.promptReq || unseen(p)) continue;
        const key = paneKey(p.found.pane);
        panes.set(key, [...(panes.get(key) ?? []), p]);
      }
      if (!panes.size) { this.unwatch(); return; }
      await Promise.all([...panes.values()].map(async (requests) => {
        const { pane, tmux } = requests[0]!.found!;
        let screen: string;
        try { screen = await tmux.run(["capture-pane", "-p", "-e", "-J", "-t", pane.pane]); } catch { return; }
        const prompt = parsePrompt(screen);
        const normal = !prompt && idleScreen(screen);
        for (const p of requests) {
          if (this.pending.get(p.id) !== p) continue;
          const own = prompt !== null && promptIs(prompt, p.promptReq!).ok;
          if (own) { p.seen = true; p.queued = prompt.queue ?? null; }
          else if (prompt) p.behind = true;
          const passed = !own && !!prompt?.queue && !!p.queued && prompt.queue.of === p.queued.of && prompt.queue.at === p.queued.at + 1;
          if (!passed) p.passedSince = null;
          else if (p.passedSince === null) p.passedSince = this.now();
          else if (this.now() - p.passedSince >= WAIT_TIMING.goneMs) { this.settle(p, null, SETTLED_MOVED_ON, false, "queue_moved_on"); continue; }
          // (a held request that was never seen is told by its hook)
          if (!normal || !(p.seen || (p.released && p.behind))) p.normalSince = null;
          else if (p.normalSince === null) p.normalSince = this.now();
          else if (this.now() - p.normalSince >= (p.seen ? WAIT_TIMING.goneMs : WAIT_TIMING.neverMs)) this.settle(p, null, SETTLED_MOVED_ON, false, p.seen ? "screen_cleared" : "never_shown");
        }
      }));
    } finally {
      this.looking = false;
    }
  }

  /**
   * The hook that waits for a request is gone. That says nothing of an answer: Claude Code stops a hook when its `timeout` is up (which
   * answers nothing and leaves the dialog on the screen) and when the person's answer interrupts the turn, Codex's hook gives the question
   * back to the terminal when someone types there (and Codex shows its own prompt only then), and any of them may be killed. Only the time
   * can be told: a hook that had waited its whole time was stopped for it (`timeout`). Any other is told as no longer waiting
   * (`moved_on`); `terminal` is for a call that ran (`settled`). (The `timeout` the connector gives the hook is longer than the card's time,
   * so on a current install the card's own timer ends it first and the time is not reached here; it is for a hook given the earlier
   * release's `timeout`, equal to the card's time.) Either way its prompt may still be on the screen, for as long as nothing shows it gone.
   */
  private hookGone(p: Pending): void {
    const left = Math.min(HOOK_TIME_SLACK_MS, p.waitMs / 10);
    this.settle(p, null, this.now() - p.askedAt >= p.waitMs - left ? "timeout" : SETTLED_MOVED_ON, true, "hook_gone");
  }

  /**
   * Whether a card of this conversation (a request of the main conversation's or a subagent's) is out: one still waits for an answer, or
   * its end (`permission_resolved`) has not reached Claw yet. Until it has, Claw counts the card as unanswered, and a wait told then is
   * skipped for good (terminal-waits.ts).
   */
  cardOut(ref: string): boolean {
    const want = ref.toLowerCase();
    for (const p of this.pending.values()) if (p.ref.toLowerCase() === want) return true;
    // (a released request's answer still waiting for its prompt: the question on the screen is not news)
    for (const w of this.waiting) if (!w.ended && w.ref.toLowerCase() === want) return true;
    for (const [r, sid] of this.sessions) if (r.toLowerCase() === want && this.d.held?.(sid, REMOTE_EVENT_PERMISSION_RESOLVED)) return true;
    return false;
  }

  /** The conversation's Claw session is known to be `sid`: said once, as the session's start. */
  private started(sid: string, ref: string, title: string, agent: HookAgent, cwd: string): void {
    if (this.sessions.get(ref) === sid) return;
    this.sessions.set(ref, sid);
    this.owned.add(sid);
    // Not `read_only`: Claw refuses a decision on a read-only session. What makes it carry nothing but cards is its origin.
    this.d.emit(sid, "session_started", { origin: "terminal_hook", ref, title, agent, cwd });
  }

  /** The owner chose `optionId` on card `actionId`. False when no card waits under that id or the option was not offered. */
  decide(actionId: string, optionId: string, by: string | null): boolean {
    const p = this.byAction.get(actionId);
    const card = p?.cards.find((c) => c.actionId === actionId);
    if (!p || !card || card.chosen !== null || !card.spec.options.some((o) => o.optionId === optionId)) {
      this.d.audit("decision_refused", { action_id: actionId, option_id: optionId, reason: p ? "option_not_offered" : "unknown_action" });
      return false;
    }
    card.chosen = optionId;
    this.byAction.delete(actionId);
    this.d.emit(p.sessionId, "permission_resolved", { actionId, optionId, by: by ?? "phone" });
    this.d.remember?.remove(p.sessionId, actionId);
    this.d.audit("permission_resolved", { session_id: p.sessionId, action_id: actionId, option_id: optionId, by: by ?? "phone" });
    // A question asked as several cards is answered once all of them are.
    if (p.cards.some((c) => c.chosen === null)) return true;
    const decision = p.mapping.decide(p.cards.map((c) => c.chosen!));
    // An Agent tool subagent's request still held has no dialog: one that reads like it is another's.
    const dialogless = unseen(p);
    this.settle(p, decision, "phone");
    const allowed = p.cards.length === 1 && (optionId === "allow" || optionId === "allow-session");
    if (allowed) {
      this.given.add({ ref: p.ref, sessionId: p.sessionId, actionId, agentId: p.agentId, tool: p.tool, input: p.input, askedAt: p.askedAt, call: p.call, allowedWall: Date.now() });
      if (this.given.size > GIVEN_MAX) this.given.delete(this.given.values().next().value!);
    }
    if (!dialogless) this.answerScreen(p, optionId);
    // (refused at the terminal before this tap: the record says so already, and the agent's end may forget the request within seconds)
    if (allowed && p.call) void this.lookAtTranscripts();
    return true;
  }

  /**
   * The card was answered and the hook given the decision: if the permission prompt is still on the terminal's screen, press the one key
   * for the answer (terminal-answer.ts), and say what became of it on the conversation's session (`terminal_prompt`) unless the screen
   * simply cleared by itself. Never holds anything up: the hook has its answer.
   */
  private answerScreen(p: Pending, optionId: string): void {
    const screen = this.d.screenAnswer;
    if (!screen || !p.promptReq || !p.pane || p.cards.length !== 1) return;
    const answer: ScreenAnswer | null = optionId === "allow" || optionId === "allow-session" ? "allow" : optionId === "deny" || optionId === "deny-stop" ? "deny" : null;
    if (!answer) return;
    const { promptReq: req, pane } = p;
    const actionId = p.cards[0]!.actionId;
    const held: Waiting | null = p.released
      ? { ref: p.ref, sessionId: p.sessionId, actionId, answer, agentId: p.agentId, tool: p.tool, input: p.input, askedAt: p.askedAt, call: p.call, ended: false, denied: false, told: false, allowedWall: answer === "allow" ? Date.now() : null, refused: false }
      : null;
    if (held) this.waiting.add(held);
    const wait: AnswerJob["wait"] = held ? {
      over: () => (held.ended ? "ended" : this.now() - p.askedAt >= p.waitMs ? "expired" : null),
      seen: p.seen,
      behind: p.behind,
      waiting: (why) => { held.told = true; this.d.emit(p.sessionId, REMOTE_EVENT_TERMINAL_PROMPT, { actionId, answer, result: "waiting", why }); },
    } : undefined;
    // The other Bash requests of that conversation, pending or whose card is not out yet, whatever their hook named, read when the screen
    // is: another request's prompt is not this one's, and the same prompt for two of them cannot be told apart.
    const mine = { ref: p.ref, req, spot: p.spot };
    this.answering.add(mine);
    // Whatever conversation they belong to, and whatever their hook named: what counts is that the key goes to the pane their prompt may be in.
    const others = (at: PaneRef) => {
      const key = paneKey(at);
      return [
        ...[...this.pending.values()].filter((o) => o !== p && o.promptReq !== null && !unseen(o) && sameSpot(o.spot, key)).map((o) => o.promptReq!),
        ...[...this.inFlight].filter((o) => !o.quiet && sameSpot(o.spot, key)).map((o) => o.req),
        ...[...this.answering].filter((o) => o !== mine && sameSpot(o.spot, key)).map((o) => o.req),
        ...[...this.lingering].filter((o) => sameSpot(o.spot, key)).map((o) => o.req),
      ];
    };
    const at = this.askSeq;
    // A newer ask that may run in that pane since the card was answered, or another conversation being the last to have asked there (the
    // session was changed under the same terminal by `/clear` or `/resume`): the screen may show a prompt of someone else's.
    // (a released request's answer waits while others ask and are answered there: only another conversation holds it back, and a
    // prompt that cannot be told from this one's is found among the others)
    const changed = (pane: PaneRef) => (!held && this.askedSince(at, paneKey(pane))) || this.lastOn(paneKey(pane))?.ref !== p.ref;
    void screen.answer({ requestId: p.id, actionId, req, answer, others, changed, pane, ...(wait ? { wait } : {}) }).then((r) => {
      // A subagent's hook that was held has given Claude Code the decision, and its dialog is gone: one that reads the same, of a
      // request still open, is that one's, and nothing is to be said of this answer.
      if (!held && p.agentId !== null && r.result === "unsure" && r.why === "ambiguous") return;
      // A read of that pane that shows no dialog at all: no dropped request has its prompt there any more.
      if (r.result === "cleared") void pane.then((f) => { if (f.ok) this.forgetLingering((l) => l.spot.key === paneKey(f.pane)); });
      // An answer that left its prompt on the screen (not matched for sure, or pressed and still there, or a key that could not be sent): that
      // request is no longer pending, but its prompt is still a competitor for the next card answered in that pane.
      if (r.result === "unsure" || r.result === "still_showing" || r.result === "send_failed" || r.result === "not_applied") this.linger(p);
      // (a connector that stopped has said what became of a waiting answer already)
      if (held && !this.waiting.has(held)) return;
      // A wait that was said ends here with no key pressed: the request ended (its call ran, its turn went on) or its prompt went
      // (Esc, or answered in the terminal). That is said too; on a session that is closed by now, nothing is.
      // One that Claude Code denied by itself before the key was in is said even when no wait was: the card shows the answer that was
      // given, and an *allow* on it would be read as the call having run. (A *deny* came to the same.)
      const denied = !!held?.denied && (answer === "allow" || held.told);
      const dropped = (denied || !!held?.refused || (!!held?.told && (r.result === "ended" || r.result === "cleared"))) && this.owned.has(p.sessionId);
      if (!dropped && r.result !== "answered" && r.result !== "still_showing" && r.result !== "unsure" && r.result !== "send_failed" && r.result !== "not_applied") return;
      this.d.emit(p.sessionId, REMOTE_EVENT_TERMINAL_PROMPT, {
        actionId, answer, result: dropped ? "not_applied" : r.result,
        ...(denied ? { why: "auto_denied" } : held?.refused ? {} : { ...("label" in r ? { option: r.label } : {}), ...("why" in r ? { why: r.why } : {}) }),
      });
      // (said once: the record's result, read later, has nothing to add)
      if (dropped) this.forgetGiven((g) => g.actionId === actionId);
    }, (err: unknown) => {
      this.d.audit("terminal_answer_error", { request: p.id, action_id: actionId, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
    }).finally(() => { this.answering.delete(mine); if (held) this.waiting.delete(held); });
  }

  /** The conversation that asked last in a pane, when it is a different one from the next ask's there: it is remembered, newest by number. */
  private onPane(key: string, ref: string, seq: number): void {
    const last = this.lastOnPane.get(key);
    if (last && last.seq > seq) return;
    this.lastOnPane.delete(key);
    this.lastOnPane.set(key, { ref, seq });
    if (this.lastOnPane.size > PANES_MAX) this.lastOnPane.delete(this.lastOnPane.keys().next().value!);
  }

  private lastOn(key: string): { ref: string; seq: number } | undefined { return this.lastOnPane.get(key); }

  /** Remember a Bash request whose prompt may still be on a screen, until there is a sign that it is gone. */
  private linger(p: Pending): void {
    if (!p.promptReq) return;
    this.lingering.add({ ref: p.ref, agentId: p.agentId, tool: p.tool, input: p.input, req: p.promptReq, spot: p.spot });
    if (this.lingering.size > LINGERING_MAX) this.lingering.delete(this.lingering.values().next().value!);
  }

  /** Forget the dropped requests that `gone` says their prompt is gone for (one match only when `once`). */
  private forgetLingering(gone: (l: { ref: string; agentId: string | null; tool: string; input: string; spot: Spot }) => boolean, once = false): void {
    for (const l of [...this.lingering]) {
      if (!gone(l)) continue;
      this.lingering.delete(l);
      if (once) return;
    }
  }

  /** Whether any ask that may run in that pane came after number `at` (or the asks since are no longer all remembered). */
  private askedSince(at: number, key: string): boolean {
    if (this.askSeq === at) return false;
    const first = this.askLog[0];
    if (!first || first.seq > at + 1) return true;
    return this.askLog.some((a) => a.seq > at && sameSpot(a.spot, key));
  }

  /**
   * A subagent was stopped by the conversation (`TaskStop`, whose `task_id` is the subagent's `agent_id`; one stopped by its name has it
   * in the result): Claude Code drops what it was asking, closes the dialog and runs no `SubagentStop` (measured on 2.1.355), so this
   * call's result is what tells it.
   */
  private agentStopped(ref: string, mine: Pending[], ...told: unknown[]): void {
    const ids = told.flatMap((o) => (isObject(o) && typeof o.task_id === "string" ? [o.task_id] : []));
    const stopped = (agentId: string | null) => agentId !== null && ids.includes(agentId);
    for (const p of mine) if (stopped(p.agentId)) this.settle(p, null, SETTLED_MOVED_ON, false, "agent_stopped");
    this.endWaiting((w) => w.ref === ref && stopped(w.agentId));
    this.forgetGiven((g) => g.ref === ref && stopped(g.agentId));
    this.forgetLingering((l) => l.ref === ref && stopped(l.agentId));
  }

  /**
   * An event that follows an answer in the terminal. It settles only the requests of the agent it is about: a subagent's events name
   * it (`agent_id`), the main conversation's do not, and a request is the main conversation's or one subagent's. A tool's result
   * settles the waiting request for the same call (answered at the terminal); a new prompt or a turn's end settles that agent's
   * requests (its turn went on, so none of them waits any more); a batch with a call Claude Code denied by itself settles that
   * call's request as timed out; a subagent's stop settles that subagent's; the session's end
   * settles every request of the conversation.
   */
  settled(raw: Record<string, unknown>, from: { agent?: HookAgent; configDir?: string; tty?: unknown } = {}): void {
    if (!isObject(raw)) return;
    if (typeof raw.conversation_id === "string") { this.settledCursor(raw); return; }
    if (typeof raw.session_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw.session_id)) return;
    const ref = raw.session_id;
    const event = raw.hook_event_name;
    const mine = [...this.pending.values()].filter((p) => p.ref === ref);
    // Whose event it is (Claude Code only, as for the request: put()). Null is the main conversation, and then only its own requests count.
    const who = (from.agent ?? "claude") === "claude" ? agentIdOf(raw) : null;
    const own = mine.filter((p) => p.agentId === who);
    if (event === "PostToolUse" || event === "PostToolUseFailure" || event === "PermissionDenied") {
      const tool = typeof raw.tool_name === "string" ? raw.tool_name : "";
      if (tool === "TaskStop" && event === "PostToolUse") this.agentStopped(ref, mine, raw.tool_input, raw.tool_response);
      const input = canon(raw.tool_input);
      const use = typeof raw.tool_use_id === "string" ? raw.tool_use_id : null;
      // (the transcript said it first: it is over, and is no other request's)
      if (use && this.consumed.has(use)) return;
      const bound = use ? own.find((p) => p.call?.use === use) : undefined;
      const boundAnswered = use ? [...[...this.waiting].filter((w) => !w.ended), ...this.given].find((x) => x.call?.use === use) : undefined;
      const hit = bound ?? (boundAnswered ? undefined : own.find((p) => p.tool === tool && p.input === input) ?? (MATCH_BY_NAME.has(tool) ? own.find((p) => p.tool === tool) : undefined));
      // The call ran: someone allowed it at the terminal. A call's failure or refusal does not show that anyone answered (it may have been allowed
      // there and failed after, or failed or been refused by a rule or the auto mode classifier without anyone being asked, and the event does not
      // tell which), so only its success is told as an answer: the card says no more than that it no longer waits.
      // (of the same call asked twice, the one asked first has its result first, whether its card still waits or was answered)
      const answered = bound ? undefined : boundAnswered ?? this.firstAnswered((x) => x.ref === ref && x.agentId === who && x.tool === tool && (x.input === input || MATCH_BY_NAME.has(tool)));
      if (hit && !(answered && answered.askedAt <= hit.askedAt)) { this.endedBy(hit, use); this.settle(hit, null, event === "PostToolUse" ? "terminal" : SETTLED_MOVED_ON); }
      else if (answered) { this.endedBy(answered, use); this.answeredOver(answered); }
      // (a call's result, when no pending request is its: that of one dropped earlier, whose prompt is gone with it)
      else this.forgetLingering((l) => l.ref === ref && l.agentId === who && l.tool === tool && l.input === input, true);
    } else if (event === "PostToolBatch") {
      // Claude Code denied the call itself because nobody answered its dialog: the request's time was up, and no answer was given
      // anywhere, or it came too late. The event names the call by its id and the request does not have it, so each denial ends one
      // request for that call: the one asked first, whether its card still waits or was answered.
      for (const c of autoDeniedCalls(raw.tool_calls)) {
        const input = canon(c.tool_input);
        const same = (x: { ref: string; agentId: string | null; tool: string; input: string }) =>
          x.ref === ref && x.agentId === who && x.tool === c.tool_name && x.input === input;
        const use = c.tool_use_id ?? null;
        if (use && this.consumed.has(use)) continue;
        const bound = use ? own.find((x) => this.pending.has(x.id) && x.call?.use === use) : undefined;
        const boundAnswered = use ? [...[...this.waiting].filter((w) => !w.ended), ...this.given].find((x) => x.call?.use === use) : undefined;
        const p = bound ?? (boundAnswered ? undefined : own.find((x) => this.pending.has(x.id) && same(x)));
        const answered = bound ? undefined : boundAnswered ?? this.firstAnswered(same);
        if (p && !(answered && answered.askedAt <= p.askedAt)) { this.endedBy(p, use); this.settle(p, null, "timeout", false, "auto_denied"); }
        else if (answered) { this.endedBy(answered, use); this.deniedAfterAnswer(answered); }
        this.forgetLingering(same, true);
      }
    } else if (event === "UserPromptSubmit" || event === "Stop" || event === "StopFailure") {
      for (const p of own) this.settle(p, null, SETTLED_MOVED_ON);
      this.endWaiting((w) => w.ref === ref && w.agentId === who);
      this.forgetGiven((g) => g.ref === ref && g.agentId === who);
      this.forgetLingering((l) => l.ref === ref && l.agentId === who);
    } else if (event === "SubagentStop") {
      // Only a subagent's own request: the event of a stop that names none settles nothing.
      if (who !== null) for (const p of own) this.settle(p, null, SETTLED_MOVED_ON);
      if (who !== null) this.endWaiting((w) => w.ref === ref && w.agentId === who);
      if (who !== null) this.forgetGiven((g) => g.ref === ref && g.agentId === who);
      if (who !== null) this.forgetLingering((l) => l.ref === ref && l.agentId === who);
    } else if (event === "SessionEnd") {
      for (const p of mine) this.settle(p, null, "session_end");
      this.endWaiting((w) => w.ref === ref);
      this.forgetGiven((g) => g.ref === ref);
      this.forgetLingering((l) => l.ref === ref);
    }
    if (event === "Stop" || event === "StopFailure" || event === "SessionEnd") {
      try { this.d.terminalEnded?.({ agent: from.agent ?? "claude", configDir: from.configDir ?? "", ref, event }); } catch { /* a report of the end never costs the hook its answer */ }
    }
    // A new prompt or the end of the conversation: someone is at the terminal, and an end not yet told is not news to them.
    if (event === "SessionEnd") {
      const gone = { ended: true as const, closed: this.sessions.get(ref) };
      const e = this.endings.get(ref);
      if (e && !e.gone) e.gone = gone;
      for (const o of this.opening) if (o.ref === ref && !o.gone) o.gone = gone;
    }
    if (event === "SessionEnd") { this.dropEnding(ref, "terminal_active"); this.dropHeld(ref, "terminal_active"); }
    if (event === "UserPromptSubmit") this.holdEnding(ref);
    if (event === "Stop" || event === "StopFailure") this.turnEnded(raw, ref, from);
    if (event === "SessionEnd") this.ended(ref);
  }

  /**
   * A turn ended in a terminal (Claude Code's `Stop` or `StopFailure`, Codex's `Stop`). Its owner is told (a `terminal_turn_end`
   * event on the conversation's Claw session, which Claw puts to them) only once the terminal has had no input for `awayMs` since:
   * someone who stayed at it saw the end there. Not told at all when the hook could not name the terminal (nobody can tell whether a
   * person is at it), when a chat shows the conversation at the end or follows it when the time is up (it shows the end itself),
   * when a newer turn a person started ended (that one is told instead), or when a new prompt a person typed or the end of the
   * conversation came first. A `Stop` that leaves background work running is not an end, unless it asks the person something: Claude
   * Code wakes the conversation again when that work finishes, but a question waits for the person, not for the work.
   *
   * The end says who started the turn (`origin`, from the transcript; turn-origin.ts), so Claw pushes only the ends of turns a
   * person started (or that ask the person something) and gathers the others into a summary. The end of a turn nobody typed
   * carries the ends before it that were not told yet (folded: `turns`, `earlier`), so the summary misses none of them.
   */
  private turnEnded(raw: Record<string, unknown>, ref: string, from: { agent?: HookAgent; configDir?: string; tty?: unknown }): void {
    const agent = from.agent ?? "claude";
    const failed = raw.hook_event_name === "StopFailure";
    const skip = (reason: string) => { this.d.audit("turn_end_not_sent", { ref, agent, reason }); };
    if (agent === "cursor") { this.dropEnding(ref, "superseded"); this.dropHeld(ref, "superseded"); return; }
    const origin = agent === "claude" && from.configDir ? turnOrigin(raw.transcript_path, from.configDir, ref) : null;
    const said = typeof raw.last_assistant_message === "string" ? raw.last_assistant_message : "";
    // Background work still runs: the turn goes on when it finishes, and what waits to be told waits for that end. Not when the turn
    // ended asking the person something (`turnAsksPerson`, the test Claw uses to decide what to push): it waits for their answer, not for that work.
    if (!failed && Array.isArray(raw.background_tasks) && raw.background_tasks.length > 0 && !turnAsksPerson(said)) { this.holdEnding(ref); skip("background_tasks"); return; }
    // A chat that shows the conversation now shows this end itself, so it is not told later either, when that chat has left by then.
    if (this.d.shown?.(ref)) { this.dropEnding(ref, "superseded"); this.dropHeld(ref, "superseded"); skip("attached"); return; }
    const prev = this.endings.get(ref) ?? this.held.get(ref);
    const fold = origin === "automation" && prev !== undefined && !prev.gone;
    if (fold) {
      clearTimeout(prev.timer);
      if (this.endings.get(ref) === prev) this.endings.delete(ref);
      this.held.delete(ref);
      this.d.audit("turn_end_not_sent", { ref, agent: prev.agent, reason: "folded" });
    } else {
      this.dropEnding(ref, "superseded");
      this.dropHeld(ref, "terminal_active");
    }
    const tty = typeof from.tty === "string" && TTY_RE.test(from.tty) ? from.tty : null;
    if (!tty) { skip("no_terminal"); return; }
    const cwd = typeof raw.cwd === "string" && path.isAbsolute(raw.cwd) ? raw.cwd : null;
    if (!cwd || !from.configDir) { skip("no_folder"); return; }
    const error = failed ? (typeof raw.error === "string" && ERROR_RE.test(raw.error) ? raw.error : "unknown") : null;
    const at = Date.now();
    const earlier = fold ? [...prev.earlier, ...(prev.message ? [cutEnd(prev.message, TURN_END_EARLIER_CHARS)] : [])].slice(-TURN_END_EARLIER_MAX) : [];
    const earlierFailed = fold ? [...prev.earlierFailed, ...(prev.message ? [prev.outcome === "error"] : [])].slice(-TURN_END_EARLIER_MAX) : [];
    const since = fold ? prev.since : at;
    // A run that started with a person's turn stays theirs: that turn's end is in it, and it is told as theirs.
    const runOrigin: TurnOrigin | null = fold && prev.origin !== "automation" ? "person" : origin;
    const wait = at - since >= (this.d.runMaxMs ?? TURN_END_RUN_MAX_MS) ? 0 : this.d.awayMs ?? TURN_END_AWAY_MS;
    const e: Ending = {
      ref, agent, configDir: from.configDir, cwd, tty, at, outcome: failed ? "error" : "done", error,
      message: cutEnd(said, TURN_END_MESSAGE_MAX), origin: runOrigin, turns: fold ? prev.turns + 1 : 1, earlier, earlierFailed, since,
      failedEarlier: fold ? prev.failedEarlier + (prev.outcome === "error" ? 1 : 0) : 0,
      askedEarlier: fold ? prev.askedEarlier + (prev.outcome !== "error" && turnAsksPerson(prev.message) ? 1 : 0) : 0,
      timer: setTimeout(() => { void this.tellEnding(e); }, wait),
    };
    e.timer.unref?.();
    this.endings.set(ref, e);
  }

  /** A new prompt (or background work) came before the end was told: it waits for the end of that turn (`turnEnded`). */
  private holdEnding(ref: string): void {
    const e = this.endings.get(ref);
    if (!e) return;
    clearTimeout(e.timer);
    this.endings.delete(ref);
    this.dropHeld(ref, "superseded");
    this.held.set(ref, e);
    this.d.audit("turn_end_held", { ref, agent: e.agent });
  }

  private dropHeld(ref: string, reason: string): void {
    const e = this.held.get(ref);
    if (!e) return;
    this.held.delete(ref);
    this.d.audit("turn_end_not_sent", { ref, agent: e.agent, reason });
  }

  private dropEnding(ref: string, reason: string): void {
    const e = this.endings.get(ref);
    if (!e) return;
    clearTimeout(e.timer);
    this.endings.delete(ref);
    this.d.audit("turn_end_not_sent", { ref, agent: e.agent, reason });
  }

  /**
   * The time is up for a turn's end: told, unless someone typed in that terminal since, or a chat follows the conversation now.
   * The end stays listed while Claw opens the session, so a new prompt, a newer end, a question or a stop in that time still takes
   * it back; and the terminal and the chat are looked at again once the session is open, just before it is told.
   */
  private async tellEnding(e: Ending): Promise<void> {
    if (this.endings.get(e.ref) !== e) return;
    const skip = (reason: string) => {
      if (this.endings.get(e.ref) === e) this.endings.delete(e.ref);
      this.d.audit("turn_end_not_sent", { ref: e.ref, agent: e.agent, reason });
    };
    /** Why nobody is to be told now, or the terminal's last input when the owner is still away. */
    const away = (): { last: number } | { not: string } => {
      const last = (this.d.lastInputMs ?? ttyLastInputMs)(e.tty);
      // (a terminal that is gone was closed: by its person, who is not away)
      if (last === null) return { not: "terminal_gone" };
      if (last > e.at) return { not: "terminal_input" };
      if (this.d.attached?.(e.ref)) return { not: "attached" };
      return { last };
    };
    const before = away();
    if ("not" in before) { skip(before.not); return; }
    const title = oneLine(path.basename(e.cwd), 80) || e.cwd;
    this.opening.add(e);
    const opened = await this.d.openSession({ agent: e.agent, configDir: e.configDir, ref: e.ref, cwd: e.cwd, title })
      .catch((err: unknown) => ({ refused: `open_failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200) }))
      .finally(() => { this.opening.delete(e); });
    // Taken back while the session was opening (dropEnding said why), or forgotten by a stop: nothing is told.
    if (this.endings.get(e.ref) !== e) { if (!("refused" in opened)) this.unused(e, opened.sessionId, title); return; }
    if ("refused" in opened) { skip(opened.refused); return; }
    const now = away();
    if ("not" in now) { skip(now.not); this.unused(e, opened.sessionId, title); return; }
    this.endings.delete(e.ref);
    this.started(opened.sessionId, e.ref, title, e.agent, e.cwd);
    this.d.emit(opened.sessionId, REMOTE_EVENT_TERMINAL_TURN_END, {
      ref: e.ref, outcome: e.outcome, ...(e.error ? { error: e.error } : {}), message: e.message, agent: e.agent, cwd: e.cwd,
      ended_at: new Date(e.at).toISOString(), away_ms: Math.max(0, Date.now() - now.last),
      ...(e.origin ? { origin: e.origin } : {}),
      ...(e.turns > 1 ? { turns: e.turns, earlier: e.earlier, since: new Date(e.since).toISOString() } : {}),
      ...(e.failedEarlier > 0 ? { failed_earlier: e.failedEarlier } : {}),
      // Which of `earlier` are the words of a turn that failed (their positions), so Claw can quote the failure itself.
      ...(e.turns > 1 && e.earlierFailed.some(Boolean) ? { earlier_failed: e.earlierFailed.flatMap((f, i) => (f ? [i] : [])) } : {}),
      ...(e.askedEarlier > 0 ? { asked_earlier: e.askedEarlier } : {}),
    });
    this.d.audit("turn_end_sent", { session_id: opened.sessionId, ref: e.ref, agent: e.agent, outcome: e.outcome });
  }

  /**
   * A session Claw opened for an end that is not told after all is not left open with nobody to close it: when the
   * conversation has ended meanwhile it is closed (unless the end of the conversation closed it already); otherwise it is the
   * conversation's session from now on, so its end closes it, and a later question finds it rather than opening another.
   * A connector that is stopping says nothing more.
   */
  private unused(e: Ending, sid: string, title: string): void {
    if (e.gone && "stopped" in e.gone) return;
    if (e.gone && "ended" in e.gone) {
      if (e.gone.closed !== sid) this.d.emit(sid, "session_closed", { reason: "terminal_ended" });
      return;
    }
    this.started(sid, e.ref, title, e.agent, e.cwd);
  }

  /**
   * A Cursor event after a call or a turn: the call's result (or failure) settles the request for that call (answered in the terminal
   * only when the call ran, as for Claude Code); a new prompt or the turn's end (Ctrl-C at the terminal ends it while the hook still
   * waits) settles every request of the conversation as no longer waiting; the session's end also closes its Claw session.
   */
  private settledCursor(raw: Record<string, unknown>): void {
    const ref = String(raw.conversation_id);
    const event = raw.hook_event_name;
    const mine = [...this.pending.values()].filter((p) => p.ref === ref);
    if (event === "afterShellExecution" || event === "afterMCPExecution" || event === "postToolUseFailure") {
      const id = typeof raw.tool_use_id === "string" ? raw.tool_use_id : null;
      const hit = (id ? mine.find((p) => p.toolUseId === id) : undefined)
        ?? (event === "afterShellExecution" ? mine.find((p) => p.tool === "Shell" && p.input === canon(raw.command)) : undefined);
      // (as for Claude Code: a failure, which Cursor also reports for a call it refused, does not show that anyone answered)
      if (hit) this.settle(hit, null, event === "postToolUseFailure" ? SETTLED_MOVED_ON : "terminal");
    } else if (event === "beforeSubmitPrompt" || event === "stop") {
      // (Cursor holds the call before it shows its own question: a Ctrl-C or a new prompt during the hold answers nothing)
      for (const p of mine) this.settle(p, null, SETTLED_MOVED_ON);
    } else if (event === "sessionEnd") {
      for (const p of mine) this.settle(p, null, "session_end");
    }
    if (event === "sessionEnd") this.ended(ref);
  }

  /** The conversation ended in the terminal: its Claw session is closed. */
  private ended(ref: string): void {
    const sid = this.sessions.get(ref);
    if (!sid) return;
    this.sessions.delete(ref);
    this.owned.delete(sid);
    this.d.emit(sid, "session_closed", { reason: "terminal_ended" });
  }

  private endWaiting(which: (w: Waiting) => boolean): void {
    for (const w of this.waiting) if (which(w)) w.ended = true;
  }

  /** The request asked first of those whose card was answered and whose call has no result yet: its key is still to be pressed, or it was allowed. */
  private firstAnswered(same: (x: Waiting | Given) => boolean): Waiting | Given | undefined {
    // (a waiting one that was allowed is in both: the waiting record is taken, as its screen is still being answered)
    return [...[...this.waiting].filter((w) => !w.ended), ...this.given].filter(same).reduce<Waiting | Given | undefined>((a, x) => (a && a.askedAt <= x.askedAt ? a : x), undefined);
  }

  /** The call of a request whose card was answered has its result: nothing waits for it any more. */
  private answeredOver(x: Waiting | Given): void {
    this.forgetGiven((g) => g.actionId === x.actionId);
    if ("ended" in x) x.ended = true;
  }

  /** Claude Code denied a call by itself whose card was answered: that answer did not decide it. */
  private deniedAfterAnswer(x: Waiting | Given): void {
    this.answeredOver(x);
    // (its screen is still being answered: answerScreen says it, once the key is in or given up)
    if ("ended" in x) { x.denied = true; return; }
    if (this.owned.has(x.sessionId)) this.d.emit(x.sessionId, REMOTE_EVENT_TERMINAL_PROMPT, { actionId: x.actionId, answer: "allow", result: "not_applied", why: "auto_denied" });
  }

  /** A call allowed on its card that the person had already refused at the terminal: the *allow* did nothing. */
  private refusedBeforeAnswer(x: Waiting | Given): void {
    this.answeredOver(x);
    if ("ended" in x) { x.refused = true; return; }
    if (this.owned.has(x.sessionId)) this.d.emit(x.sessionId, REMOTE_EVENT_TERMINAL_PROMPT, { actionId: x.actionId, answer: "allow", result: "not_applied" });
  }

  /** Forget requests allowed on their card: the call has a result, or its agent went on (one match only when `once`). */
  private forgetGiven(over: (g: Given) => boolean, once = false): void {
    for (const g of [...this.given]) if (over(g)) { this.given.delete(g); if (once) return; }
  }

  /** A close from Claw: its waiting requests go back to the terminal, and the next request opens a session again. */
  close(sessionId: string): void {
    for (const p of [...this.pending.values()]) if (p.sessionId === sessionId) this.settle(p, null, "session_end", true);
    this.endWaiting((w) => w.sessionId === sessionId);
    this.forgetGiven((g) => g.sessionId === sessionId);
    for (const [ref, sid] of this.sessions) if (sid === sessionId) this.sessions.delete(ref);
    this.owned.delete(sessionId);
    this.d.emit(sessionId, "session_closed", { reason: "closed" });
  }

  /** The connector is stopping: every waiting hook is let go (the terminal still asks), every card withdrawn. */
  stopAll(): void {
    this.askLog.length = 0;
    this.lastOnPane.clear();
    this.lingering.clear();
    for (const p of [...this.pending.values()]) this.settle(p, null, "connector_restart");
    // An answer still waiting for its prompt is lost with this run: said now, while it can still be sent.
    for (const w of this.waiting) {
      if (!w.ended) this.d.emit(w.sessionId, REMOTE_EVENT_TERMINAL_PROMPT, { actionId: w.actionId, answer: w.answer, result: "not_applied" });
      w.ended = true;
    }
    this.waiting.clear();
    this.given.clear();
    this.calls.length = 0;
    this.unwatchTranscripts();
    this.unwatch();
    for (const e of this.endings.values()) { clearTimeout(e.timer); e.gone = { stopped: true }; }
    for (const e of this.opening) e.gone = { stopped: true };
    this.endings.clear();
    this.held.clear();
  }

  /** `lingers`: dropped without any sign that its prompt is gone (see {@link ApprovalBroker.lingering}). `cause`: what the audit says ended it, when not `by`. */
  private settle(p: Pending, decision: AnyDecision | null, by: string, lingers = false, cause?: string): void {
    if (this.pending.get(p.id) !== p) return;
    this.pending.delete(p.id);
    clearTimeout(p.timer);
    // (the prompt behind this one, if any, is drawn now)
    this.fastUntil = this.now() + PANE_WATCH_FAST_FOR_MS;
    if (lingers) this.linger(p);
    for (const c of p.cards) this.d.remember?.remove(p.sessionId, c.actionId);
    for (const c of p.cards) {
      if (c.chosen !== null) continue;
      this.byAction.delete(c.actionId);
      this.d.emit(p.sessionId, "permission_resolved", { actionId: c.actionId, optionId: null, outcome: "cancelled", by });
    }
    if (by !== "phone") this.d.audit("approval_withdrawn", { session_id: p.sessionId, by, ...(cause ? { cause } : {}), waited_ms: Math.max(0, Math.round(this.now() - p.askedAt)), actions: p.cards.map((c) => c.actionId) });
    p.reply({ v: 1, decision, ...(decision ? {} : { why: by }) });
  }
}

/**
 * Serve the hooks on a unix socket in `stateDir`. Only this user can enter the state directory (it is created 0700 and
 * checked), and the socket is 0600. Returns a function that closes it.
 */
export async function serveApprovals(stateDir: string, broker: ApprovalBroker, configDirOf: (raw: Record<string, unknown>) => string, log: (msg: string, detail?: Record<string, unknown>) => void): Promise<() => Promise<void>> {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(stateDir);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${stateDir} is not owned by this user`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(stateDir, st.mode & 0o700);
  const file = approvalSocketFile(stateDir);
  fs.rmSync(file, { force: true });
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => sock.destroy());
    let buf = "";
    let handled = false;
    let gone: (() => void) | null = null;
    sock.on("close", () => { gone?.(); });
    sock.on("data", (chunk) => {
      if (handled) return;
      buf += chunk.toString("utf8");
      if (Buffer.byteLength(buf) > MAX_LINE_BYTES) { handled = true; sock.destroy(); return; }
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      handled = true;
      let msg: unknown;
      try { msg = JSON.parse(buf.slice(0, nl)); } catch { sock.destroy(); return; }
      if (!isObject(msg) || msg.v !== 1 || !isObject(msg.event)) { sock.destroy(); return; }
      const event = msg.event;
      if (msg.type === "settled") {
        const agent = msg.agent === "codex" ? "codex" : msg.agent === "cursor" ? "cursor" : "claude";
        broker.settled(event, { agent, configDir: configDirOf(msg as Record<string, unknown>), tty: msg.tty });
        sock.end();
        return;
      }
      if (msg.type === "refused") { broker.refused(event); sock.end(); return; }
      if (msg.type !== "ask") { sock.destroy(); return; }
      const onReply = (r: ConnectorReply) => {
        gone = null;
        if (sock.destroyed || !sock.writable) return false;
        sock.end(`${JSON.stringify(r)}\n`);
        return true;
      };
      const asked = msg.agent === "cursor"
        ? broker.askCursor(event, configDirOf(msg as Record<string, unknown>), Number(msg.hold_ms), onReply)
        : broker.ask(event, configDirOf(msg as Record<string, unknown>), onReply, msg.agent === "codex" ? "codex" : "claude", typeof msg.pid === "number" ? msg.pid : undefined);
      void asked.then((cancel) => {
        if (sock.destroyed) cancel(); else gone = cancel;
      }, (err: unknown) => {
        log("an approval request failed", { error: err instanceof Error ? err.message : String(err) });
        if (!sock.destroyed) sock.end(`${JSON.stringify({ v: 1, decision: null, why: "error" })}\n`);
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, () => { server.off("error", reject); resolve(); });
  });
  fs.chmodSync(file, 0o600);
  return async () => {
    broker.stopAll();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(file, { force: true });
  };
}
