// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Taking over a conversation that already exists on this machine.
 *
 * Which sessions exist is the adapter's own answer (`session/list`), and continuing one is `session/resume`: both
 * are the adapter's official surface. What no one provides is a guard against a second writer. A session that is
 * still open in a terminal and is resumed again has two processes appending to one transcript; the two lines of
 * history fork and the next resume follows only one of them, so a turn typed on the phone silently disappears.
 * This file is that guard, and it fails closed: an answer that cannot be had is a refusal, never a yes.
 *
 * Who holds a session open is read, first, from the rows the installed `SessionStart`/`SessionEnd` hooks keep for
 * terminal sessions (terminals.ts; a session that was opened before the hooks were installed is not in them), then from
 * Claude Code's own `claude agents --json` (it lists the live processes with their session ids and ignores the stale
 * files a killed process leaves) and from the registry it keeps, `$CLAUDE_CONFIG_DIR/sessions/<pid>.json`, directly.
 * The hook rows can only add a refusal: what they do not know is still decided by the rest. Each local registry row is checked against the process it
 * names (same start time), so a file left behind by a crash is not a twin. A row from another host or container
 * that shares the directory cannot be checked, and the command does not report it either (it asks whether the pid
 * is alive in this pid namespace): such a row counts as open whatever the command says. If the command is not
 * there or does not answer, the registry alone is the answer.
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { AdapterProcess, type AdapterHooks } from "./adapter.js";
import type { Audit } from "./audit.js";
import { isAlive, processStart, type ChildRegistry } from "./children.js";
import type { AgentConfig } from "./config.js";
import { hooksStatus } from "./hooks.js";
import { PromptRewinds, type RewindEntry } from "./prompt-rewind.js";
import { REMOTE_AGENT_LIMITS } from "./protocol.js";
import { redactText } from "./redact.js";
import { checkCwd, resolveCwd } from "./roots.js";
import { lookAtPane, ScreenWatch, type PaneLook } from "./screen-wait.js";
import { within } from "./statefile.js";
import { boxName, findPane, tmuxRunner, type PaneLookup } from "./terminal-input.js";
import { SESSION_ID_RE, localPidDomain, readTerminals, readTerminalsAsync, terminalsDir } from "./terminals.js";
import { errMessage, isObject, type Logger } from "./util.js";
import { pendingToolsIn, waitingOn } from "./pending-tool.js";

/** idle: nothing holds it open. live: a process (a terminal) does. attached: this connector holds it. unknown: the check could not be made. */
export type ResumableState = "idle" | "live" | "attached" | "unknown";

/** One entry of the list an attach agent reports to Claw. The `ref` is what `session.new` names to take it over. */
export interface Resumable {
  ref: string;
  title: string;
  cwd: string;
  /** Last activity, seconds since the epoch. */
  updated_at: number;
  state: ResumableState;
  /**
   * For a conversation a terminal holds open (`live`), what it is doing there, as Claude Code itself says it
   * (`claude agents --json` / its session registry): `working` on a turn, `waiting` for the person at that terminal, or
   * `idle`. Absent when it does not say.
   */
  activity?: LiveActivity;
  /** With `waiting`: what it waits for, in Claude Code's words ("input needed"), short and scrubbed. */
  waiting_for?: string;
  /**
   * With `waiting` on tool calls: which (`Run: rm -rf ...`, as a phone card says it; several are joined by "; "; short and scrubbed),
   * from the end of its transcript (pending-tool.ts); Claude Code's own words say only "permission prompt". Absent when no call is
   * unanswered.
   */
  waiting_on?: string;
  /**
   * For a `live` one: `terminal` when the terminal that has it open is a tmux pane of this user's, so a message sent to it is
   * typed there (terminal-input.ts) instead of being refused. Absent: it can only be watched (or taken over).
   */
  input?: "terminal";
  /** For a `live` one that no terminal has open: a run of a single prompt (`claude -p`, a program using the SDK) or a background session. */
  one_shot?: true;
}

export type LiveActivity = "working" | "waiting" | "idle";

interface Listed {
  ref: string;
  title: string;
  /** The canonical directory, already inside the agent's roots. */
  cwd: string;
  /** Milliseconds since the epoch. */
  updatedAt: number;
}

export interface LiveEntry {
  pid: number;
  sessionId: string;
  status: string | null;
  /** What a `waiting` session waits for, as Claude Code says it. */
  waitingFor?: string | null;
  /** The directory the process registered (the registry only). */
  cwd?: string | null;
  /** The name the person gave the session (the registry only; the names Claude Code makes up itself are left out). */
  name?: string;
  /** The process has no terminal, by its own row (the registry only): see {@link Resumable.one_shot}. */
  oneShot?: true;
  /** Registered by a process this machine cannot see (another host or container sharing the directory): not provably gone. */
  foreign: boolean;
  /**
   * When a foreign row of Claude Code's registry was last written, in milliseconds since the epoch: what Claude Code wrote in it
   * (`updatedAt`) or, when it says none, the file's modification time. Claude Code rewrites its row whenever a turn starts or ends,
   * which is what lets {@link occupants} tell a row of a pod that is gone from one that may still be there. Absent for every other
   * row, a terminal hook's included: that one is written once, when the session starts, and says nothing of what the terminal did since.
   */
  at?: number;
  /**
   * `hook`: read from the rows the terminal hooks keep, not from Claude Code's own registry. `blind`: a process whose registry row
   * cannot be read, proven to hold it by what it has open ({@link provenBlindHold}); Claude Code says nothing of what it is doing.
   */
  via?: "hook" | "blind";
}

/**
 * A row of Claude Code's registry of another pid domain that has not been written for this long no longer says that a process holds the session. The rows of a
 * Claude config directory on a shared disk outlive their pod (Claude Code never got to remove them), and nothing here can tell such
 * a row from the row of a terminal on another machine, which Claude Code rewrites whenever a turn starts or ends: a terminal that
 * says nothing for this long is not one that a task is waiting on.
 */
export const FOREIGN_ROW_MAX_AGE_MS = 6 * 3_600_000;
/**
 * How much later than an idle foreign row its conversation's transcript may have been written and the row still be the last word of the
 * process (a turn that ends writes its row and the last lines of its transcript within a second or two of each other).
 */
const FOREIGN_ROW_SLACK_MS = 30_000;

/**
 * Which of the processes that hold a conversation open say what it is doing: the ones of this machine, when there is one (a row it
 * can check, its process there), and then only they. Without one, the rows of other pid domains, each unless it cannot be the word of a
 * process that is still at the conversation. That is a row of Claude Code's registry (one that has an age: {@link LiveEntry.at}; one that
 * has none, a terminal hook's, always counts) that is older than {@link FOREIGN_ROW_MAX_AGE_MS}, or that says its terminal is idle
 * (`idle`, `shell`) and is older than the last write of the conversation's transcript (`writtenAt`) by more than
 * {@link FOREIGN_ROW_SLACK_MS}: whoever wrote that row was done when it did, and is not the one that has written to the conversation
 * since. A row that says `busy` or `waiting` is not judged by the transcript: a terminal that works writes its transcript all through
 * its turn, which began when the row was written, so a row that is still true is older than the last write. When the transcript's last write
 * is not known (null: it cannot be found, or the disk did not answer in time) a row is judged by its age alone.
 * A terminal here that is at its prompt is idle, whatever a row left by a pod that was deleted says: such a row said `busy` for two days,
 * and everything handed to the terminal waited for a turn that was not running.
 * Only what the heartbeat reports is judged so: a takeover still refuses on any row of another domain, however old ({@link AttachSupport.check}).
 */
export function occupants(holders: LiveEntry[], now: number, writtenAt: number | null): LiveEntry[] {
  const here = holders.filter((e) => !e.foreign);
  if (here.length > 0) return here;
  return holders.filter((e) => {
    if (e.at === undefined) return true;
    if (now - e.at > FOREIGN_ROW_MAX_AGE_MS) return false;
    return writtenAt === null || !isIdleStatus(e.status) || e.at + FOREIGN_ROW_SLACK_MS >= writtenAt;
  });
}

export type Verdict =
  /** `waitedMs`: set when the check waited for the transcript's quiet (`waitQuiet`) before it said yes. */
  | { ok: true; waitedMs?: number }
  | { ok: false; reason: "session_live" | "twin_check_failed"; detail: string }
  /** `waitMs`: how long the transcript still has to be quiet (1 to `recentWriteMs`), as of the look. */
  | { ok: false; reason: "recently_written"; detail: string; waitMs: number };

export type EndVerdict =
  | { ok: true; ended: number[] }
  | { ok: false; reason: "session_live_elsewhere" | "takeover_not_permitted" | "takeover_failed" | "terminal_did_not_exit" | "twin_check_failed"; detail: string }
  | { ok: false; reason: "recently_written"; detail: string; waitMs: number };

/**
 * The seconds a person is told to wait for a transcript that `waitMs` more milliseconds of quiet would clear: whole seconds, rounded
 * up, at least one (`wait_s` of the refusal events and the number the hint and the phone's sentence name).
 */
export function waitSeconds(waitMs: number): number {
  return Math.max(1, Math.ceil(waitMs / 1000));
}

/**
 * What a transcript gained since a mark, as {@link classifyAppended} reads it: `self`, only what Claude Code itself writes
 * between two prompts (`size` is where it ends; `tasks`, the background tasks started in it); `other`, something a person
 * or another program did; `partial`, the last entry is not complete yet.
 */
export type Appended = { by: "self"; size: number; tasks: string[] } | { by: "other"; why: string } | { by: "partial" };

/**
 * What the connector's own agent is known to have written: the program its turns name (`entrypoint`, `sdk-cli` for
 * claude-agent-acp 0.99.0; null until it has taken a turn) and the ids of the background tasks it started.
 */
export interface OwnWrites {
  entrypoint: string | null;
  tasks: ReadonlySet<string>;
}

/** How much of a transcript's growth between two prompts is read to tell who wrote it; more than this is not the agent's own. */
export const MAX_APPENDED_READ = 4 * 1024 * 1024;

/**
 * The prompt Claude Code writes for itself (measured on 2.1.312/2.1.319): a background task it started has finished
 * (`origin.kind: "task-notification"`, `promptSource: "system"`, the content naming `<task-id>`) and it takes a turn on its
 * own to answer it. A person's prompt says `human`, typed in a terminal (`promptSource: "typed"`) as well as sent through
 * the SDK (`"sdk"`).
 */
const TASK_NOTIFICATION = "task-notification";
const TASK_ID_RE = /<task-id>([^<\s]{1,200})<\/task-id>/g;
const INTERRUPTED = "[Request interrupted by user";

/**
 * Whether what was appended to a transcript between two prompts (`text`, starting at an entry boundary) can only be the
 * connector's own agent at work, with no person and no other program involved. It is `self` only when every entry
 * - names no program (`entrypoint`) other than the one the agent's own turns were written by (a terminal's say `cli`),
 *   and none at all may name one while that is not known;
 * - and is no prompt, unless it is Claude Code's notification that a background task finished which this agent started
 *   (its `<task-id>` was in the agent's own writes: another process of the same program cannot pass one of its own tasks
 *   off as the agent's), or Claude Code's own `[Request interrupted by user]` note. Any other prompt is someone else's turn.
 * Anything it cannot read is `other`. `end` is the byte offset `text` ends at.
 */
export function classifyAppended(text: string, own: OwnWrites, end: number): Appended {
  if (text.length && !text.endsWith("\n")) return { by: "partial" };
  const tasks = new Set(own.tasks);
  const started: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: unknown;
    try { o = JSON.parse(line); } catch { return { by: "other", why: "an entry that does not parse" }; }
    if (!isObject(o)) return { by: "other", why: "an entry that is not an object" };
    if (typeof o.entrypoint === "string" && (own.entrypoint === null || o.entrypoint !== own.entrypoint)) {
      return { by: "other", why: own.entrypoint === null ? "entries of a program, and which one is the agent's is not known yet" : "entries written by another program" };
    }
    if (o.type !== "user") continue;
    if (isPrompt(o)) {
      const kind = isObject(o.origin) && typeof o.origin.kind === "string" ? o.origin.kind : null;
      if (kind === TASK_NOTIFICATION) {
        const ids = notifiedTasks(o);
        if (!ids.length || !ids.every((id) => tasks.has(id))) return { by: "other", why: "a notification of a task this agent did not start" };
        continue;
      }
      if (kind === null && isInterruptedNote(o)) continue;
      return { by: "other", why: "a prompt this connector did not send" };
    }
    // The agent's own turn on a notification may start another background task: its notification is the agent's too.
    const id = backgroundTaskId(o);
    if (id !== null) { tasks.add(id); started.push(id); }
  }
  return { by: "self", size: end, tasks: started };
}

/**
 * What the complete entries of `text`, one turn of the agent's own, say about its writes: the one `entrypoint` they name
 * (null when none or more than one does) and the background tasks started in it.
 */
export function ownTurnOf(text: string): { entrypoint: string | null; tasks: string[] } {
  const seen = new Set<string>();
  const tasks: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: unknown;
    try { o = JSON.parse(line); } catch { continue; /* a line cut by the range: it says nothing */ }
    if (!isObject(o)) continue;
    if (typeof o.entrypoint === "string") seen.add(o.entrypoint);
    const id = backgroundTaskId(o);
    if (id !== null) tasks.push(id);
  }
  return { entrypoint: seen.size === 1 ? [...seen][0]! : null, tasks };
}

/** A `user` entry that carries something to answer: text or an image, not only the results of the agent's own tool calls. */
function isPrompt(o: Record<string, unknown>): boolean {
  const content = isObject(o.message) ? o.message.content : undefined;
  // A string, or anything not known to be only tool results (no content at all included), counts as a prompt.
  if (!Array.isArray(content)) return true;
  return content.some((b) => !isObject(b) || b.type !== "tool_result");
}

function isInterruptedNote(o: Record<string, unknown>): boolean {
  const content = isObject(o.message) ? o.message.content : undefined;
  if (typeof content === "string") return content.startsWith(INTERRUPTED);
  return Array.isArray(content) && content.length > 0
    && content.every((b) => isObject(b) && b.type === "text" && typeof b.text === "string" && b.text.startsWith(INTERRUPTED));
}

/** The `<task-id>`s a task notification names. */
function notifiedTasks(o: Record<string, unknown>): string[] {
  const content = isObject(o.message) ? o.message.content : undefined;
  const texts = typeof content === "string" ? [content]
    : Array.isArray(content) ? content.flatMap((b) => (isObject(b) && typeof b.text === "string" ? [b.text] : [])) : [];
  return texts.flatMap((t) => [...t.matchAll(TASK_ID_RE)].map((m) => m[1]!));
}

/** The background task a tool call started, as the result of a `run_in_background` call records it (`toolUseResult.backgroundTaskId`). */
function backgroundTaskId(o: Record<string, unknown>): string | null {
  const r = o.toolUseResult;
  return isObject(r) && typeof r.backgroundTaskId === "string" && r.backgroundTaskId ? r.backgroundTaskId : null;
}

/**
 * The same of any tool, by the id Claude Code's notifications name it with (measured on 2.1.358): a command (one moved to the background
 * too), a monitor or a workflow (`taskId`), an agent (`agentId`, with `isAsync`).
 */
function startedTask(o: Record<string, unknown>): string | null {
  const r = isObject(o.toolUseResult) ? o.toolUseResult : {};
  const id = backgroundTaskId(o) ?? r.taskId ?? (r.isAsync === true ? r.agentId : null);
  return typeof id === "string" && id ? id : null;
}

export type Resolved = { ok: true; item: Listed } | { ok: false; reason: "unknown_session" | "catalog_unavailable" };

/** The check could not be answered. Attaching is refused: not being able to read it is not "nothing is open". */
export class TwinCheckError extends Error {}

/** Claude Code names a session by a UUID; anything else is never used to build a path. */
export const SESSION_REF_RE = SESSION_ID_RE;
export { localPidDomain };

/** Most entries of the list that goes into the heartbeat. */
export const MAX_REPORTED = 12;
const MAX_LIST_PAGES = 8;
const MAX_TITLE = 80;
const MAX_WAITING_FOR = 60;
/** A conversation the list does not know yet is listed again at most this often (it starts an adapter). */
const UNKNOWN_RELIST_MS = 20_000;
/** Project folders looked at by {@link AttachSupport.poll}. */
const MAX_WATCHED_PROJECT_DIRS = 200;
const MAX_SCANNED_PROJECT_DIRS = 2000;
/** A registry file that does not parse is ignored once it is this old; a younger one may be mid-write. */
const UNREADABLE_GRACE_MS = 60_000;
/** How long a check or a poll waits for the unreadable-row scan (`blindHolders`) before it counts as no answer. */
const BLIND_CHECK_MS = 5_000;
/**
 * What a look at the conversations' holders found: the processes (and rows) that hold them, the summary taken just before, and whether that
 * summary stands for the report: no row of the registry was written while the look was made (`clean`).
 */
type LookResult = { live: LiveEntry[]; summary: string; clean: boolean };
/** How long a heartbeat waits for the look at what holds the conversations before it says them `unknown` (see {@link AttachSupport.resumable}). */
const LOOK_CAP_MS = 3_000;
/**
 * What `reported` says when it stands for nothing the phone was told (a look that failed, or during which a row of the registry was written): no
 * summary of the registry equals it, so the next `poll` asks for another heartbeat, which makes the look again. Only the first look of a run
 * of such looks is made again that way ({@link AttachSupport.noteFailure}, {@link AttachSupport.noteAnswer}): one that keeps failing, on a
 * machine too loaded to make it, is not a heartbeat for every poll.
 */
const UNSETTLED = "\0unsettled";
/** A look that answered after the heartbeat gave up on it is still what the next heartbeat reports for this long. */
const LATE_LOOK_MAX_AGE_MS = 10_000;
/** How long the look at a transcript's last write ({@link AttachSupport.foreignWrites}) waits for the disk. */
const TRANSCRIPT_STAT_MS = 2_000;
/**
 * A check that waits for a transcript's quiet ({@link AttachSupport.check} with `waitQuiet`) gives up this long after the quiet it
 * was waiting for would have been over: a writer that is still at it by then is a refusal, not a longer wait.
 */
const QUIET_SLACK_MS = 2_000;
/** What a wait for the transcript's quiet adds to the moment the quiet is due, so that the look after it is not a hair early. */
const QUIET_MARGIN_MS = 50;

export interface AttachDeps {
  registry: ChildRegistry;
  audit: Audit;
  log: Logger;
  logDir: string;
  version: string;
  env: NodeJS.ProcessEnv;
  /** The adapter's list is reused this long. */
  catalogMs: number;
  /** How long `claude agents --json` may take. */
  cliTimeoutMs: number;
  /** A transcript written to this recently is still being written by someone. */
  recentWriteMs: number;
  /** The session ids this connector itself holds open. */
  attachedRefs: () => ReadonlySet<string>;
  now?: () => number;
  /** How long a check or a poll waits for the unreadable-row scan (default BLIND_CHECK_MS; tests). */
  blindCheckMs?: number;
  /** What a process's own pane shows as its conversation's name (default: read with the agent's tmux; tests). */
  screenName?: (pid: number) => Promise<string | null>;
  /** Called when a file of the session registry changes (see {@link AttachSupport.close}); it must not throw. */
  onRegistryChange?: () => void;
  /** How long a heartbeat waits for the look at what holds the conversations (default LOOK_CAP_MS; tests). */
  lookCapMs?: number;
  /** Called when a look the last heartbeat gave up on has answered, so that the next heartbeat tells the phone what it found; it must not throw. */
  onLateLook?: () => void;
  /** Whether a card of this conversation waits on the phone (approvals.ts): while one does, a question on its screen is not reported as a wait. */
  cardOut?: (ref: string) => boolean;
  /** What the pane of a process shows of a question (default: read with the agent's tmux; tests). */
  screenLook?: (pid: number) => Promise<PaneLook>;
}

const NO_HOOKS: AdapterHooks = {
  onUpdate() {},
  onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  onExtension: async (method) => { throw new Error(`unsupported extension ${method}`); },
  onNotification() {},
  onStderr() {},
  onExit() {},
};

export class AttachSupport {
  readonly configDir: string;
  private listed: Listed[] = [];
  private listedAt = 0;
  private listError: string | null = null;
  private refreshing: Promise<void> | null = null;
  private waitedOnce = false;
  /** Where each conversation's transcript was found, so that it is not searched for again on every prompt. */
  private readonly transcripts = new Map<string, string>();
  private readonly localDomain = localPidDomain();

  /** What the screens of the processes that hold conversations show of a question left on them (screen-wait.ts). */
  private readonly screens: ScreenWatch;
  /** What {@link screens} said was told, when the conversations were last described: a difference is a reason for a report. */
  private screenPrint = "";

  constructor(readonly agent: AgentConfig, private readonly d: AttachDeps) {
    this.configDir = path.resolve(agent.env.CLAUDE_CONFIG_DIR ?? d.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"));
    this.screens = new ScreenWatch({
      now: () => this.now(),
      look: (pid) => (d.screenLook ? d.screenLook(pid) : lookAtPane(pid, this.agent.attach?.tmux ?? "tmux")),
      cardOut: (ref) => d.cardOut?.(ref) ?? false,
    });
  }

  private now(): number { return this.d.now ? this.d.now() : Date.now(); }

  private hookNote = false;
  private lastHookError = "";

  /** Once: say whether the terminal hooks are in this agent's Claude config, so a missing one is not a mystery. */
  private noteHooks(): void {
    if (this.hookNote) return;
    this.hookNote = true;
    const st = hooksStatus(this.configDir);
    if (!st.installed) this.d.log.info("the terminal hooks are not installed in this Claude config directory; sessions open in a terminal are found by listing processes only (the connector adds them at its next start unless they were taken out)", { agent: this.agent.id, dir: this.configDir });
    else if (!st.healthy) this.d.log.warn("an installed terminal hook points at a file that is gone", { agent: this.agent.id, problem: st.problem });
  }

  /**
   * The sessions the terminal hooks say are open. This source only ever adds: when it cannot be read it answers
   * nothing (and says so once), because the sources behind it decide everything it does not know.
   */
  private terminalRows(): LiveEntry[] {
    try {
      this.lastHookError = "";
      return readTerminals(this.configDir, this.localDomain, this.now());
    } catch (e) {
      return this.terminalRowsFailed(e);
    }
  }

  /** {@link terminalRows}, off the event loop (the heartbeat's look). */
  private async terminalRowsAsync(): Promise<LiveEntry[]> {
    try {
      const rows = await readTerminalsAsync(this.configDir, this.localDomain, this.now());
      this.lastHookError = "";
      return rows;
    } catch (e) {
      return this.terminalRowsFailed(e);
    }
  }

  private terminalRowsFailed(e: unknown): LiveEntry[] {
    const msg = errMessage(e);
    if (msg !== this.lastHookError) this.d.log.warn("the terminal hook rows could not be read; the other checks decide", { agent: this.agent.id, error: msg });
    this.lastHookError = msg;
    return [];
  }

  // --- what exists -------------------------------------------------------------------

  /** Ask the adapter for the sessions on this machine and keep those whose directory is inside the roots. One adapter process, started and stopped here. */
  refreshCatalog(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  /** Where the listing adapter starts: the first root that is there now (a root may be missing), else the home directory. */
  private async listingDir(): Promise<string> {
    for (const r of this.agent.roots) {
      const v = await resolveCwd(r, [r], { home: os.homedir(), timeoutMs: 5_000 });
      if (v.ok) return v.real;
    }
    return os.homedir();
  }

  private async doRefresh(): Promise<void> {
    let adapter: AdapterProcess | null = null;
    this.noteHooks();
    try {
      adapter = await AdapterProcess.start({
        cfg: this.agent, registry: this.d.registry, sessionId: `list-${this.agent.id}`, cwd: await this.listingDir(),
        hooks: NO_HOOKS, logFile: path.join(this.d.logDir, `adapter-${this.agent.id}.log`), version: this.d.version, initTimeoutMs: 30_000,
      });
      const caps = adapter.caps.sessionCapabilities as Record<string, unknown> | undefined;
      if (!caps?.list) throw new Error("the adapter cannot list sessions");
      const found = new Map<string, Listed>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const res = await adapter.request("session/list", cursor ? { cursor } : {}, 30_000);
        for (const s of Array.isArray(res.sessions) ? res.sessions : []) {
          if (!isObject(s) || typeof s.sessionId !== "string" || !SESSION_REF_RE.test(s.sessionId) || typeof s.cwd !== "string") continue;
          // Absolute paths only (a listed session's own directory), looked at without blocking: a stalled mount skips it.
          if (!path.isAbsolute(s.cwd)) continue;
          const where = await resolveCwd(s.cwd, this.agent.roots, { home: os.homedir(), timeoutMs: 5_000 });
          if (!where.ok) continue;
          const at = typeof s.updatedAt === "string" ? Date.parse(s.updatedAt) : NaN;
          found.set(s.sessionId.toLowerCase(), {
            ref: s.sessionId.toLowerCase(), cwd: where.real, updatedAt: Number.isFinite(at) ? at : 0,
            title: cleanTitle(typeof s.title === "string" ? s.title : ""),
          });
        }
        cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
        if (!cursor) break;
      }
      this.listed = [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt);
      this.listedAt = this.now();
      this.listError = null;
    } catch (e) {
      this.listError = errMessage(e);
      this.d.log.warn("listing the sessions on this machine failed", { agent: this.agent.id, error: this.listError });
    } finally {
      if (adapter) await adapter.kill();
    }
  }

  /** The session `ref` names, from a fresh enough list; the directory it records is the one it will be resumed in. */
  async resolve(ref: string): Promise<Resolved> {
    const want = ref.toLowerCase();
    const have = () => this.listed.find((l) => l.ref === want);
    let hit = have();
    if (!hit || this.now() - this.listedAt > this.d.catalogMs) {
      await this.refreshCatalog();
      hit = have();
    }
    if (hit) return { ok: true, item: hit };
    return { ok: false, reason: this.listedAt === 0 || this.listError ? "catalog_unavailable" : "unknown_session" };
  }

  /**
   * What the heartbeat reports: the newest sessions with their state now. The list itself comes from the last
   * refresh (a new one starts in the background when it is old); the state is read fresh, but never holds the
   * heartbeat for more than `capMs`.
   */
  private looking: Promise<LookResult | null> | null = null;
  /**
   * The scan for Claude Code processes with an unreadable registry row (`blindHolders`), shared as `looking` is: one at a time, so
   * a scan stalled on a network disk holds one thread of the pool, never one more per heartbeat or per check (service.ts: once the
   * pool is used up, the next heartbeat's DNS lookup starves and the machine drops off Claw).
   */
  private blindScan: Promise<BlindHolder[]> | null = null;

  /** The conversation each proven blind holder has open, from the last scan (pid -> ref): what {@link holderStatus} reads. */
  private blindHeld = new Map<number, string>();

  private get blindCheckMs(): number {
    return this.d.blindCheckMs ?? BLIND_CHECK_MS;
  }

  private scanBlind(): Promise<BlindHolder[]> {
    const tmux = this.agent.attach?.tmux ?? "tmux";
    this.blindScan ??= blindHolders(this.configDir, "/proc", typeof process.getuid === "function" ? process.getuid() : null,
      this.d.screenName ?? ((pid) => paneBoxName(pid, tmux))).then((list) => {
      this.blindHeld = new Map(list.filter((b) => b.sessionId !== null).map((b) => [b.pid, b.sessionId!]));
      return list;
    }).finally(() => { this.blindScan = null; });
    return this.blindScan;
  }

  /**
   * A fresh look at the processes whose registry row cannot be read (what {@link holderStatus} then says of them). False when the
   * look did not answer in time (or failed): what {@link holderStatus} says of them is then not fresh.
   */
  async refreshBlind(): Promise<boolean> {
    // (a scan already under way may have started before the caller's wait ended: a new one is started after it, and a scan that
    // is stuck on a stalled disk is no answer either; codex r2)
    const prior = this.blindScan;
    if (prior && !(await within(prior.then(() => true, () => true), this.blindCheckMs, false))) {
      this.blindHeld = new Map();
      return false;
    }
    const fresh = await within(this.scanBlind().then(() => true, () => false), this.blindCheckMs, false);
    if (!fresh) this.blindHeld = new Map();   // (nothing proven, until a scan answers again)
    return fresh;
  }

  async resumable(capMs = this.d.lookCapMs ?? LOOK_CAP_MS): Promise<Resumable[]> {
    if (!this.waitedOnce) {
      // Only the very first report waits (briefly) for a list; a list that cannot be had must not slow every heartbeat.
      this.waitedOnce = true;
      await within(this.refreshCatalog().then(() => true), 5_000, false);
    } else if (this.now() - this.listedAt > this.d.catalogMs) void this.refreshCatalog();
    // A look the last heartbeat gave up on has answered since: that is what this one reports (see `answeredLate`).
    let look = this.takeLateLook();
    let failed = false;
    let gaveUpOn: Promise<LookResult | null> | null = null;
    if (look === null) {
      // One look at a time: a look still waiting on a stalled disk is shared, not started again by every heartbeat (each
      // would hold a thread of the pool until the disk answers).
      this.looking ??= this.lookAtLive().catch(() => null).finally(() => { this.looking = null; });
      const pending = this.looking;
      this.waitingOn = pending;
      let got: LookResult | null | undefined;
      try { got = await within<LookResult | null | undefined>(pending, capMs, undefined); } finally { this.waitingOn = null; }
      if (got === undefined) { this.watchLate(pending); gaveUpOn = pending; }
      look = got ?? null;
      failed = got === null;
    }
    const live = look?.live ?? null;
    // What this report describes, for `poll` to compare with. A look that did not answer in time says `unknown` of every conversation
    // whatever their state, so what the registry says now stands for it. A look that could not be made at all, or during which a row of the
    // registry was written, stands for nothing: the next `poll` finds a difference and asks for another heartbeat, rather than leaving the
    // phone with `unknown` (or with a turn that has ended as `working`) until the periodic one. That is done once for a run of such looks.
    if (look !== null) this.reported = this.noteAnswer(look.clean) ? UNSETTLED : look.summary;
    else if (failed) this.reported = this.noteFailure() ? UNSETTLED : await this.registrySummary(capMs);
    else {
      const registry = await this.registrySummary(capMs);
      // (the look it gave up on may have failed while that summary was taken: what that left in `reported` stands)
      if (this.lateUnsettled !== gaveUpOn) this.reported = registry;
    }
    const [scanned, writes] = await Promise.all([
      within(this.scanBlind().catch(() => null), capMs, null),
      within(this.foreignWrites(live), capMs, new Map<string, number>()),
    ]);
    await this.lookAtScreens(live, scanned, capMs);
    return this.describe(live, scanned, writes);
  }

  /**
   * Read the screens of the processes that hold a conversation open in a tmux pane and whose own word is not "waiting" (screen-wait.ts),
   * so that {@link describe} can say a question left on one. Not when typing into terminals is off for this agent (`terminal_input = false`):
   * its panes are not touched. A read that does not answer in `capMs` stands for nothing; the heartbeat does not wait for it.
   */
  private async lookAtScreens(live: LiveEntry[] | null, scanned: BlindHolder[] | null, capMs: number): Promise<void> {
    if (!this.typesIntoTerminals()) return;
    const panes = new Map<number, string>();
    for (const e of live ?? []) if (!e.foreign && e.status !== "waiting" && paneHint(e.pid)) panes.set(e.pid, e.sessionId.toLowerCase());
    for (const b of scanned ?? []) if (b.sessionId !== null && paneHint(b.pid)) panes.set(b.pid, b.sessionId.toLowerCase());
    await within(this.screens.look(panes), capMs, undefined);
  }

  /**
   * A look that a heartbeat gave up waiting for (`capMs`), once it has answered. That heartbeat told the phone `unknown` of every
   * conversation, and `reported` stands for what the registry says (so that a look that is slow every time is not a heartbeat for every
   * poll), so `poll` finds nothing to report and the phone would be left with `unknown` until the next heartbeat, a minute away or more,
   * however soon the look answered. Instead the answer is kept, and one more heartbeat is asked for the moment it comes (`onLateLook`)
   * and reports it: at most one for each look that was too slow, whatever its length, and a change since is what `poll` sees as usual.
   * A look that fails after the heartbeat gave up on it has nothing to report: `reported` is marked as standing for nothing ({@link UNSETTLED}),
   * so that the next `poll` asks for another heartbeat, which makes the look again (once for a run of failed looks, {@link noteFailure}).
   */
  private answeredLate: { look: LookResult; at: number } | null = null;
  /** The look the heartbeat that is building its report waits for: it gets the answer itself, and nothing is kept for the next one. */
  private waitingOn: Promise<unknown> | null = null;
  /** The look that is watched for an answer after a heartbeat gave up on it: one watch for each look, however many heartbeats give up on it. */
  private lateWatched: Promise<unknown> | null = null;

  /** Whether the last look that stood for a report failed ({@link noteFailure}), and whether the last one that answered was written to ({@link noteAnswer}). */
  private lookFailed = false;
  private lookWrittenTo = false;
  /** The look whose failure, after the heartbeat gave up on it, marked `reported` as standing for nothing: that heartbeat must not overwrite it. */
  private lateUnsettled: Promise<unknown> | null = null;

  /**
   * A look that failed is made again at once, unless the look before it failed too: one more look is a reason for one more heartbeat, but a
   * look that keeps failing, on a machine too loaded to make it, must not be a heartbeat for every poll (every `sessionsWatchMs`), which is
   * the load it fails on. A look that answers ends the run.
   */
  private noteFailure(): boolean {
    const again = !this.lookFailed;
    this.lookFailed = true;
    return again;
  }

  /**
   * A look that answered while a row of the registry was written (`clean` false) is made again at once, unless the look before it was written
   * to as well: a turn that began and ended during one look is made up for by one more, and when that one is written to too (rows written all
   * the time, by the terminals of a shared directory), the phone has what the heartbeat said until the next periodic one, as it did before
   * these looks were made again at all, rather than a look and a heartbeat for every poll. A look that answers ends a run of failures.
   */
  private noteAnswer(clean: boolean): boolean {
    this.lookFailed = false;
    const again = !clean && !this.lookWrittenTo;
    this.lookWrittenTo = !clean;
    return again;
  }

  /**
   * What `reported` becomes for a report that is not made again: what the registry says, or, when it cannot be read within `capMs` (the scan for
   * the unreadable rows may be stalled), what it was before. A report that stood for nothing ({@link UNSETTLED}) is not kept that way: that
   * look was made again once, and the next `poll` would find a difference for as long as the disk stalls. Nothing is then known of what the
   * phone was told (`null`), and `poll` reports a change since its last look, as it does before the first heartbeat.
   */
  private async registrySummary(capMs: number): Promise<string | null> {
    return (await within(this.summarize(), capMs, null)) ?? (this.reported === UNSETTLED ? null : this.reported);
  }

  private watchLate(pending: Promise<LookResult | null>): void {
    if (this.lateWatched === pending) return;
    this.lateWatched = pending;
    void pending.then((late) => {
      if (this.lateWatched === pending) this.lateWatched = null;
      // (a heartbeat that is waiting for it as it answers gets the answer itself)
      if (this.closed || this.waitingOn === pending) return;
      if (!late) {
        if (this.noteFailure()) { this.reported = UNSETTLED; this.lateUnsettled = pending; }
        return;
      }
      this.answeredLate = { look: late, at: this.now() };
      this.d.onLateLook?.();
    });
  }

  private takeLateLook(): LookResult | null {
    const late = this.answeredLate;
    this.answeredLate = null;
    return late !== null && this.now() - late.at <= LATE_LOOK_MAX_AGE_MS ? late.look : null;
  }

  /**
   * When the transcript of each conversation was last written, for the conversations that a row of another pid domain that says its
   * terminal is idle (written within {@link FOREIGN_ROW_MAX_AGE_MS}) says a terminal has open: what {@link occupants} compares such a row with. Read off the event loop
   * (the Claude config directory may be on a network disk), and only for these conversations. A conversation's look is shared by whoever
   * asks for it while it is under way (`writesLooks`, one at a time for each, as `looking` is for all: a look stalled on the disk holds
   * one thread of the pool, never one more per heartbeat), and each caller gets the conversations of the rows it passed. A transcript that
   * is not found, or a look that does not answer in time, leaves the conversation out of the answer (its rows are then judged by their age alone).
   */
  private readonly writesLooks = new Map<string, Promise<number | null>>();

  private async foreignWrites(live: LiveEntry[] | null): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!live) return out;
    const now = this.now();
    const wanted = this.listed.filter((l) =>
      live.some((e) => e.foreign && e.at !== undefined && isIdleStatus(e.status) && now - e.at <= FOREIGN_ROW_MAX_AGE_MS && e.sessionId.toLowerCase() === l.ref));
    await Promise.all(wanted.map(async (l) => {
      let look = this.writesLooks.get(l.ref);
      if (!look) {
        const mine: Promise<number | null> = this.transcriptWrittenAt(l).finally(() => { if (this.writesLooks.get(l.ref) === mine) this.writesLooks.delete(l.ref); });
        this.writesLooks.set(l.ref, mine);
        look = mine;
      }
      const at = await within(look, TRANSCRIPT_STAT_MS, null);
      if (at !== null) out.set(l.ref, at);
    }));
    return out;
  }

  /**
   * {@link transcriptFile}'s search, off the event loop, for when the transcript was last written: where it was found before, where the
   * conversation's folder says it is, else by name in the project folders (Claude Code names one after the working directory as it
   * knew it, which need not be the folder the list gives). Null when it is nowhere.
   */
  private async transcriptWrittenAt(l: Listed): Promise<number | null> {
    const projects = path.join(this.configDir, "projects");
    const at = async (file: string): Promise<number | null> => {
      try {
        const mtime = (await fsp.stat(file)).mtimeMs;
        this.transcripts.set(l.ref, file);
        return mtime;
      } catch {
        return null;
      }
    };
    const known = this.transcripts.get(l.ref);
    if (known) {
      const t = await at(known);
      if (t !== null) return t;
      this.transcripts.delete(l.ref);
    }
    const guessed = await at(path.join(projects, l.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${l.ref}.jsonl`));
    if (guessed !== null) return guessed;
    let dirs: string[];
    try { dirs = await fsp.readdir(projects); } catch { return null; }
    for (const dir of dirs.slice(0, MAX_SCANNED_PROJECT_DIRS)) {
      const t = await at(path.join(projects, dir, `${l.ref}.jsonl`));
      if (t !== null) return t;
    }
    return null;
  }

  /**
   * The conversations with their state, as the heartbeat says it: those a terminal has open or this connector holds, then the newest others,
   * and last the runs no terminal has, at most {@link MAX_REPORTED}, so that a terminal left alone for a day is not pushed out by the
   * conversations written since. From what holds them open: `live` (null: the list of the
   * processes could not be had) and `scanned` (the processes whose registry row cannot be read; null: the scan did not answer in
   * time, which is no evidence either way: every idle conversation is then "unknown", as it is when the live list cannot be had).
   * The one place that says it, so that what a look compares (`summarize`) is what a heartbeat reports.
   */
  private describe(live: LiveEntry[] | null, scanned: BlindHolder[] | null, writes: ReadonlyMap<string, number> = new Map()): Resumable[] {
    this.screenPrint = this.screens.print();
    // Its own adapters' processes (the groups this connector leads) are no holder.
    const own = new Set(this.d.registry.list().map((r) => r.pgid));
    const blind = scanned === null ? null : scanned.filter((b) => b.pgid === null || !own.has(b.pgid));
    const attached = this.d.attachedRefs();
    // (a process of a group this connector leads is the adapter of one of its own sessions, of any of its agents: asked once per pid)
    const groupOf = new Map<number, number | null>();
    const ownHolder = (e: LiveEntry): boolean => {
      if (e.foreign || own.size === 0) return false;
      if (!groupOf.has(e.pid)) groupOf.set(e.pid, processGroup(e.pid));
      const g = groupOf.get(e.pid);
      return g != null && own.has(g);
    };
    const judged = this.listed.map((l) => {
      const listedHolders = live?.filter((e) => e.sessionId.toLowerCase() === l.ref) ?? [];
      // This connector's own adapter is no terminal (a session started from the phone, by another agent of this connector that shares
      // the Claude config directory): reported as `live`, its permission card that waited a minute on the phone was said to be "waiting
      // in a terminal" (a guide re-check, 3 of 3).
      const holders = listedHolders.filter((e) => !ownHolder(e));
      // A process proven by this very scan to have it open holds it, whatever the live list (made from another scan) says
      // (#612: two scans that disagree must not make it free).
      for (const b of blind ?? []) {
        if (b.sessionId === l.ref && !holders.some((e) => e.pid === b.pid && !e.foreign)) {
          holders.push({ pid: b.pid, sessionId: b.sessionId, status: null, waitingFor: null, cwd: b.cwd, foreign: false, via: "blind" });
        }
      }
      // What says what it is doing, and whether it is open at all, is judged by {@link occupants}: the rows a deleted pod left in a shared
      // config directory neither make an idle terminal of this machine busy nor hold a conversation open for ever.
      const occupying = occupants(holders, this.now(), writes.get(l.ref) ?? null);
      // Held by its own adapter and by nothing else (that counts): this connector's, as an attached one is.
      const mine = occupying.length === 0 && listedHolders.some(ownHolder);
      let state: ResumableState = attached.has(l.ref) || mine ? "attached" : live === null ? "unknown" : occupying.length ? "live" : "idle";
      // A Claude Code process here whose registry row cannot be read may be the one that has it open: not "idle" (which a
      // client offers to take over, starting a second writer), but "unknown".
      // One proven to have a conversation open holds that one (it is among `live`) and no other.
      if (state === "idle" && (blind === null || blind.some((b) => b.sessionId === null && mayHold(b, l.cwd)))) state = "unknown";
      const oneShot = state === "live" && occupying.every((e) => e.oneShot);
      const rank = oneShot ? 2 : state === "live" || state === "attached" ? 0 : 1;
      return { l, holders, occupying, state, oneShot, rank };
    });
    return judged.sort((a, b) => a.rank - b.rank).slice(0, MAX_REPORTED).map(({ l, holders, occupying, state, oneShot }) => {
      const name = occupying.find((e) => e.name)?.name;
      const out: Resumable = { ref: l.ref, title: name ? cleanTitle(name) : l.title, cwd: l.cwd, updated_at: Math.floor(l.updatedAt / 1000), state };
      if (oneShot) out.one_shot = true;
      if (state === "live") {
        Object.assign(out, liveActivity(occupying));
        if (out.activity === "waiting") {
          const on = this.pendingCall(l.ref);
          if (on) out.waiting_on = on;
        } else {
          // A question left on the screen of a process whose registry row does not say that it waits (a subagent's dialog, a row that cannot
          // be read), once no card of it is out and it has stood for a while (screen-wait.ts): the screen is then the word.
          const dialog = occupying.filter((e) => !e.foreign).map((e) => this.screens.waiting(e.pid)).find((w) => w !== null);
          if (dialog) {
            out.activity = "waiting";
            out.waiting_for = dialog.permission ? "permission prompt" : "input needed";
            const on = dialog.summary ? cleanTitle(dialog.summary) : "";
            if (on) out.waiting_on = on;
          }
        }
        // (a row of another pid domain does not stop typing: see `terminalPane`)
        // (a run started from a terminal inherits its pane, which is not where the run takes its input)
        if (!oneShot && this.typesIntoTerminals() && holders.some((e) => !e.foreign && paneHint(e.pid))) out.input = "terminal";
      }
      return out;
    });
  }

  // --- noticing a change without starting anything ----------------------------------------

  private lastPrint: string | null = null;
  private lastUnknownList = 0;

  /**
   * A cheap look, with no process started: the names and modification times of Claude Code's session registry files (one
   * is written when a terminal opens a conversation, rewritten when it starts or finishes a turn or starts waiting, and
   * removed when it exits) and of its projects directory (a new working directory). True when what the phone is shown differs
   * from what the last heartbeat said, so that the caller reports at once rather than at the next heartbeat (not merely from
   * what the previous look saw: a conversation resumed and ended between two looks is a change too). A live conversation inside
   * the roots whose transcript exists but which the list does not have yet (a terminal just opened it), or a new transcript
   * in a project folder inside the roots (one a terminal ran and already ended), is listed again first, at most every
   * {@link UNKNOWN_RELIST_MS} (a change inside that time is listed when it is up). With no heartbeat yet to compare with, the first look only learns what is there.
   */
  poll(now = false): Promise<boolean> {
    // One look at a time (the periodic one and those a hook or a change in the registry asks for share what they learn).
    const run = this.looks.then(() => this.look(now), () => this.look(now));
    this.looks = run.catch(() => undefined);
    return run;
  }

  private looks: Promise<unknown> = Promise.resolve();

  /**
   * One look of {@link poll}. `now` skips the shortcut of the look that nothing written since the last one would make: a hook said a
   * turn or a conversation ended, or the registry changed, and the answer is wanted whatever the files' names and times say.
   */
  private async look(now: boolean): Promise<boolean> {
    await this.watchRegistry();
    // Read off the event loop (this runs every few seconds, and the Claude config directory may be on a network disk).
    const print = await this.fingerprint();
    // (a look asked for by a change in the registry leaves the projects directory to the periodic one: nothing there changes with it)
    const projects = now && this.lastProjects !== null ? this.lastProjects : await this.projectsPrint();
    // Nothing was written since the last look, and that look saw what the last heartbeat said. (A heartbeat can describe a state
    // between two looks, a conversation resumed and ended again: the files then read as they did at the look before it, and only
    // the comparison with what was reported shows it.)
    // The panes already known are read again (each at most every few seconds): a question that has stood long enough, or is gone, or whose card
    // ended, is a change of what the phone is shown though no file changed.
    await within(this.screens.again(), this.blindCheckMs, undefined);
    const screensChanged = this.screens.print() !== this.screenPrint;
    if (!now && !screensChanged && print === this.lastPrint && projects === this.lastProjects && !this.relistDue && this.lastSummary === this.reported) return false;
    const first = this.lastPrint === null;
    const looked = print !== this.lastPrint || projects !== this.lastProjects;
    // A new transcript in a project folder inside the roots: a conversation was started there (one a terminal ran and
    // already ended, `claude -p`, is in no registry). Appending to a transcript does not change its folder.
    const newTranscript = !first && projects !== this.lastProjects;
    this.lastPrint = print;
    this.lastProjects = projects;
    let rows: LiveEntry[] | null;
    try { rows = await readRegistryAsync(this.configDir, this.localDomain, this.now()); } catch { rows = null; }
    // Once per change: a list that still lacks the conversation afterwards is not asked again until something changes. The
    // first look asks too, for a terminal opened between the list made at start and this look.
    if (looked && (newTranscript || (rows !== null && await this.unlistedLive(rows)))) this.relistDue = true;
    let relisted = false;
    if (this.relistDue && this.now() - this.lastUnknownList >= UNKNOWN_RELIST_MS) {
      this.relistDue = false;
      this.lastUnknownList = this.now();
      relisted = await within(this.refreshCatalog().then(() => true), 60_000, false);
    }
    // Only a change in what the phone is shown is worth a report: a file rewritten with the same status is not.
    const summary = await this.summarize(rows);
    const before = this.lastSummary;
    this.lastSummary = summary;
    // A change is a difference from what the phone was last told, not from what the previous look saw. Until a heartbeat has
    // described the conversations there is nothing to compare with, and the first look only learns what is there.
    if (this.reported !== null) return summary !== this.reported;
    return summary !== before && (!first || relisted);
  }

  private watcher: fs.FSWatcher | null = null;
  private watchedDir: number | null = null;

  /**
   * Tell the owner (`onRegistryChange`) the moment a file of Claude Code's session registry changes, so that a conversation that
   * just ended (a `claude -p` that returned, or a terminal that exited: the row is removed) is looked at within a second instead of
   * at the next periodic look. Claude Code's hooks cannot say it for a `claude -p` (they leave sessions nobody sits at alone,
   * approval-skip.ts), the registry does. A directory that is not there yet (a machine where Claude Code has not run) is waited for by
   * watching the Claude config directory for its creation; one that was removed and made again is watched anew at the next look.
   * Where nothing can be watched (no room for one more watch) the periodic look is all there is, as before.
   */
  private async watchRegistry(): Promise<void> {
    const onChange = this.d.onRegistryChange;
    if (!onChange || this.closed) return;
    const dir = path.join(this.configDir, "sessions");
    let ino: number | null = null;
    try { ino = (await fsp.stat(dir)).ino; } catch { /* not there */ }
    if (this.closed) return;
    if (this.watcher && ino !== null && ino === this.watchedDir) return;
    this.watcher?.close();
    this.watcher = null;
    this.watchedDir = null;
    if (ino === null) { this.watchCreation(onChange); return; }
    this.parentWatcher?.close();
    this.parentWatcher = null;
    try {
      const w = fs.watch(dir, { persistent: false }, (_event, name) => {
        // (a row is `<pid>.json`; Claude Code's other files there say nothing the phone shows)
        if (name === null || String(name).endsWith(".json")) onChange();
      });
      w.on("error", () => { if (this.watcher === w) { this.watcher = null; this.watchedDir = null; } w.close(); });
      this.watcher = w;
      this.watchedDir = ino;
    } catch { /* no room for another watch: the periodic look covers it */ }
  }

  private parentWatcher: fs.FSWatcher | null = null;

  /** The registry directory is not there: wait for Claude Code to make it, then watch it and ask for a look at what is in it. */
  private watchCreation(onChange: () => void): void {
    if (this.parentWatcher) return;
    try {
      const w = fs.watch(this.configDir, { persistent: false }, (_event, name) => {
        if (name !== "sessions") return;
        w.close();
        if (this.parentWatcher === w) this.parentWatcher = null;
        void this.watchRegistry().then(() => { if (!this.closed) onChange(); }, () => undefined);
      });
      w.on("error", () => { if (this.parentWatcher === w) this.parentWatcher = null; w.close(); });
      this.parentWatcher = w;
    } catch { /* no Claude config directory yet either: the periodic look covers it */ }
  }

  private closed = false;

  /** Stop watching the registry (the connector's run ended); it is not watched again. */
  close(): void {
    this.closed = true;
    this.watcher?.close();
    this.parentWatcher?.close();
    this.watcher = null;
    this.parentWatcher = null;
    this.watchedDir = null;
  }

  /**
   * The summary taken just before the live list is read, so that it can be older than what the list says, never newer. It stands for the
   * heartbeat only if no row of the registry was written meanwhile (`clean`): a turn that began and ended while the processes were being listed
   * leaves a summary that is the registry's state again and a list that says `busy`, and `poll` would find nothing to report once the turn is over.
   */
  private async lookAtLive(): Promise<LookResult> {
    const rowsBefore = await this.fingerprint();
    const summary = await this.summarize();
    const live = await this.liveEntries();
    return { live, summary, clean: (await this.fingerprint()) === rowsBefore };
  }

  /**
   * What the phone is shown of the newest conversations, as far as a cheap look can tell (no process is started): each one's state
   * as {@link describe} says it from the registry, the terminals' hook rows and the scan for rows that cannot be read. Two summaries
   * are equal when nothing the phone shows differs: a conversation this connector's own adapter holds says `attached` and nothing
   * of what that process is doing. `rows` is the registry as read, or null when it cannot be read (the conversations are then
   * unknown, and are again when it can); not given, it is read here.
   */
  private async summarize(rows?: LiveEntry[] | null): Promise<string> {
    let registry = rows;
    if (registry === undefined) {
      try { registry = await readRegistryAsync(this.configDir, this.localDomain, this.now()); } catch { registry = null; }
    }
    const hooks = await this.terminalRowsAsync();
    const scanned = await within(this.scanBlind().catch(() => null), this.blindCheckMs, null);
    const all = registry === null ? null : [...hooks, ...registry];
    await this.lookAtScreens(all, scanned, this.blindCheckMs);
    const items = this.describe(all, scanned, await this.foreignWrites(all));
    return (registry === null ? "unreadable;" : "") + items.map((r) => [r.ref, r.state, r.activity ?? "", r.waiting_for ?? "", r.waiting_on ?? "", r.input ?? ""].join(":")).join(",");
  }

  /** The summary of what the last heartbeat described (taken before it read the conversations); null until one has. */
  private reported: string | null = null;
  private lastSummary = "";
  private lastProjects: string | null = null;
  /** A change asked for a new list that the rate limit has held back; the next look makes it. */
  private relistDue = false;

  /**
   * The project folders inside the roots (Claude Code names one after the working directory, every non-alphanumeric
   * turned into "-") with their modification times: one changes when a conversation is started in it. At most
   * {@link MAX_WATCHED_PROJECT_DIRS} of them, so a huge config directory is not walked every few seconds.
   */
  private async projectsPrint(): Promise<string> {
    const projects = path.join(this.configDir, "projects");
    const prefixes = this.agent.roots.map((r) => r.replace(/[^A-Za-z0-9]/g, "-"));
    const parts: string[] = [];
    try {
      parts.push(`projects:${(await fsp.stat(projects)).mtimeMs}`);
      for (const name of (await fsp.readdir(projects)).sort()) {
        if (!prefixes.some((p) => name.startsWith(p))) continue;
        if (parts.length > MAX_WATCHED_PROJECT_DIRS) break;
        try { parts.push(`${name}:${(await fsp.stat(path.join(projects, name))).mtimeMs}`); } catch { /* removed meanwhile */ }
      }
    } catch { parts.push("no-projects"); }
    return parts.join("|");
  }

  private async fingerprint(): Promise<string> {
    const parts: string[] = [];
    const dir = path.join(this.configDir, "sessions");
    try {
      for (const name of (await fsp.readdir(dir)).sort()) {
        if (!name.endsWith(".json")) continue;
        try { parts.push(`${name}:${(await fsp.stat(path.join(dir, name))).mtimeMs}`); } catch { /* removed meanwhile */ }
      }
    } catch { parts.push("no-sessions"); }
    return parts.join("|");
  }

  /** Whether a process holds open a conversation in the roots, with a transcript on disk, that the last list did not have. */
  private async unlistedLive(rows: LiveEntry[]): Promise<boolean> {
    for (const e of rows) {
      const ref = e.sessionId.toLowerCase();
      if (e.foreign || !SESSION_REF_RE.test(ref) || !e.cwd || this.listed.some((l) => l.ref === ref)) continue;
      if (!checkCwd(e.cwd, this.agent.roots).ok) continue;
      const transcript = path.join(this.configDir, "projects", e.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${ref}.jsonl`);
      if (await fsp.access(transcript).then(() => true, () => false)) return true;
    }
    return false;
  }

  // --- the twin check ----------------------------------------------------------------

  /**
   * May this session be opened (or prompted) now?
   * `ownPgid` is the process group of this connector's own adapter for it: that adapter's agent process is listed
   * too and is not a twin. `transcript` also refuses a session whose transcript was written within the last
   * moments, which covers a terminal that has only just exited and is still flushing; it is skipped while this
   * connector's own adapter is the one writing. With `waitQuiet` that refusal is waited out instead (see below), for the check that
   * starts an agent on the conversation; without it the refusal carries `waitMs`, the quiet still to come.
   */
  async check(ref: string, o: { ownPgid?: number | null; transcript: boolean; waitQuiet?: boolean; sleep?: (ms: number) => Promise<void> }): Promise<Verdict> {
    let verdict = await this.checkNow(ref, o);
    if (!o.waitQuiet || verdict.ok || verdict.reason !== "recently_written") return verdict;
    // The conversation is free (nothing holds it open) and only its transcript was written a moment ago: a terminal that has just
    // exited, or a `claude -p` that has just returned, wrote on its way out. That is no reason to send the person away for "a minute":
    // the rest of the quiet is waited for, and the whole check is made again after it (a process may have opened the conversation
    // meanwhile, and the writer may not have stopped). A writer still at it when the quiet and its slack are over is the refusal.
    const pause = o.sleep ?? ((ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
    const waitStart = this.now();
    const giveUpAt = waitStart + this.d.recentWriteMs + QUIET_SLACK_MS;
    while (!verdict.ok && verdict.reason === "recently_written") {
      const left = giveUpAt - this.now();
      if (left <= 0) break;
      await pause(Math.min(verdict.waitMs + QUIET_MARGIN_MS, left));
      verdict = await this.checkNow(ref, o);
    }
    return verdict.ok ? { ok: true, waitedMs: this.now() - waitStart } : verdict;
  }

  /** One check, as {@link check} describes it, with no waiting: a transcript written within `recentWriteMs` is refused at once. */
  private async checkNow(ref: string, o: { ownPgid?: number | null; transcript: boolean }): Promise<Verdict> {
    if (!SESSION_REF_RE.test(ref)) return { ok: false, reason: "twin_check_failed", detail: "not a session id" };
    const want = ref.toLowerCase();
    // The terminals' own rows first: they answer without starting anything, and a yes from them is final.
    const inTerminal = this.terminalRows().find((e) => isTwin(e, want, o.ownPgid));
    if (inTerminal) return { ok: false, reason: "session_live", detail: describeTwin(inTerminal) };
    let live: LiveEntry[];
    try {
      live = await this.liveEntries(o.ownPgid == null);   // (its own session: an unreadable row of another process does not stop it)
    } catch (e) {
      return { ok: false, reason: "twin_check_failed", detail: errMessage(e) };
    }
    const twin = live.find((e) => isTwin(e, want, o.ownPgid));
    if (twin) {
      return { ok: false, reason: "session_live", detail: describeTwin(twin) };
    }
    // Fails closed before a second writer would start (an attach, a takeover, a session whose adapter is gone resuming it): a local
    // Claude Code process whose registry row cannot be read, in the conversation's folder (or one whose folder cannot be read),
    // may have it open. Not for a session this connector holds with its own adapter (`ownPgid`), checked before each prompt:
    // another process's unreadable row is no reason to stop a session that is already the writer. A scan that does not answer
    // in time cannot tell either way, and refuses.
    if (o.ownPgid == null) {
      const cwd = this.listed.find((l) => l.ref === want)?.cwd ?? null;
      const own = new Set(this.d.registry.list().map((r) => r.pgid));
      const scanned = await within(this.scanBlind().catch(() => null), this.blindCheckMs, null);
      if (scanned === null) return { ok: false, reason: "twin_check_failed", detail: "the Claude Code session registry did not answer in time" };
      // One proven to hold this very conversation is its holder (decided on this scan, not on the one the live list came from);
      // one that cannot be proven may hold any conversation of its folder.
      const proven = scanned.find((b) => (b.pgid === null || !own.has(b.pgid)) && b.sessionId === want);
      if (proven) return { ok: false, reason: "session_live", detail: describeTwin({ pid: proven.pid, sessionId: want, status: null, foreign: false, via: "blind" }) };
      const blind = scanned.find((b) => (b.pgid === null || !own.has(b.pgid)) && b.sessionId === null && (cwd === null || mayHold(b, cwd)));
      if (blind) return { ok: false, reason: "twin_check_failed", detail: describeBlind(blind, this.configDir) };
    }
    if (o.transcript) {
      const file = this.transcriptFile(want);
      let age: number | null = null;
      try { if (file) age = this.now() - fs.statSync(file).mtimeMs; } catch { /* no transcript to look at */ }
      if (age !== null && age < this.d.recentWriteMs) {
        // (a modification time ahead of this machine's clock, a network disk's, is not waited for longer than the window itself)
        const waitMs = Math.min(this.d.recentWriteMs, Math.max(1, this.d.recentWriteMs - age));
        return { ok: false, reason: "recently_written", detail: `its transcript was written ${Math.max(0, Math.round(age / 1000))} s ago`, waitMs };
      }
    }
    return { ok: true };
  }

  /**
   * Taking over a conversation a terminal has open, after the person confirmed it on the phone: every local process that
   * holds `ref` open is asked to end (SIGTERM; Claude Code writes the end of its transcript, drops its registry row and
   * exits, measured on 2.1.319 in about a second), and this waits until none is left and the transcript has been quiet
   * for `recentWriteMs`, so that the resume that follows goes through the full check like any other. It fails closed: a
   * holder this machine cannot see (another host or container sharing the directory) cannot be ended, a process of
   * another user is not touched, and one that is still there after `waitMs` is a refusal, never a second writer.
   */
  async endHolders(ref: string, o: { ownPgid?: number | null; waitMs: number; sleep?: (ms: number) => Promise<void> }): Promise<EndVerdict> {
    if (!SESSION_REF_RE.test(ref)) return { ok: false, reason: "twin_check_failed", detail: "not a session id" };
    const want = ref.toLowerCase();
    const pause = o.sleep ?? ((ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
    let live: LiveEntry[];
    try {
      live = await this.liveEntries();
    } catch (e) {
      return { ok: false, reason: "twin_check_failed", detail: errMessage(e) };
    }
    const holders = live.filter((e) => isTwin(e, want, o.ownPgid));
    const foreign = holders.find((e) => e.foreign);
    if (foreign) return { ok: false, reason: "session_live_elsewhere", detail: describeTwin(foreign) };
    const pids = [...new Set(holders.map((e) => e.pid))].filter((pid) => pid > 1 && pid !== process.pid);
    // Only a process proven to be the local one that holds it is ever signalled: a pid read from a shared directory may
    // name another host's process, and the same number here is someone else's.
    const proven = await this.provenLocalHolders(want);
    const unproven = pids.find((pid) => !proven.has(pid));
    if (unproven !== undefined) {
      return { ok: false, reason: "takeover_failed", detail: `cannot tell that process ${unproven} on this machine is the one holding it` };
    }
    for (const pid of pids) {
      const owner = processUid(pid);
      if (owner !== null && typeof process.getuid === "function" && owner !== process.getuid()) {
        return { ok: false, reason: "takeover_not_permitted", detail: `process ${pid} belongs to another user` };
      }
    }
    for (const pid of pids) {
      try { process.kill(pid, "SIGTERM"); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ESRCH") continue;
        return { ok: false, reason: code === "EPERM" ? "takeover_not_permitted" : "takeover_failed", detail: `process ${pid}: ${errMessage(e)}` };
      }
    }
    // `waitMs` is for the processes to exit; the quiet the transcript then needs (`recentWriteMs`) is waited on top of it, so a
    // terminal that is slow to exit is not refused as `recently_written` once it has.
    const exitBy = this.now() + o.waitMs;
    let quietBy: number | null = null;
    // Gone, and the transcript quiet: the terminal may write its last lines on the way out.
    for (;;) {
      const left = pids.filter((pid) => isAlive(pid) && !isZombie(pid));
      const file = this.transcriptFile(want);
      let age = Infinity;
      try { if (file) age = this.now() - fs.statSync(file).mtimeMs; } catch { /* no transcript to look at */ }
      if (!left.length && age >= this.d.recentWriteMs) break;
      if (left.length && this.now() >= exitBy) {
        return { ok: false, reason: "terminal_did_not_exit", detail: `process ${left.join(", ")} did not exit within ${Math.round(o.waitMs / 1000)} s` };
      }
      if (!left.length) {
        quietBy ??= this.now() + this.d.recentWriteMs + QUIET_SLACK_MS;
        if (this.now() >= quietBy) {
          return { ok: false, reason: "recently_written", detail: "its transcript is still being written", waitMs: Math.min(this.d.recentWriteMs, Math.max(1, this.d.recentWriteMs - age)) };
        }
      }
      await pause(250);
    }
    return { ok: true, ended: pids };
  }

  /**
   * The local processes that provably hold `want` open: those Claude Code's own `claude agents --json` lists for it (it only
   * lists processes of this pid namespace that are alive), and those whose registry or hook row names this machine's pid
   * domain and the start time of the process that has that pid now. A row without either proof is not enough to signal a pid.
   */
  private async provenLocalHolders(want: string): Promise<Set<number>> {
    const proven = await this.provenHolderPids(want);
    // ... and only one that works inside this agent's roots: a takeover never reaches a process outside what it may touch.
    return new Set([...proven.keys()].filter((pid) => {
      let cwd = proven.get(pid) ?? null;
      if (process.platform === "linux") {
        try { cwd = fs.realpathSync(`/proc/${pid}/cwd`); } catch { cwd = null; }
      }
      return cwd !== null && checkCwd(cwd, this.agent.roots).ok;
    }));
  }

  /** The proven holders of `want` (see {@link provenLocalHolders}), each with the directory its row reports (null: none). */
  private async provenHolderPids(want: string): Promise<Map<number, string | null>> {
    const out = new Map<number, string | null>();
    const env = { ...this.d.env, ...this.agent.env, CLAUDE_CONFIG_DIR: this.configDir };
    try {
      for (const e of parseAgentsJson(await run(this.agent.attach?.cli ?? "claude", ["agents", "--json"], env, this.d.cliTimeoutMs))) {
        if (e.sessionId.toLowerCase() === want) out.set(e.pid, typeof e.cwd === "string" ? e.cwd : null);
      }
    } catch { /* the rows below may still prove it */ }
    // A process whose row cannot be read, proven to hold it by what it has open (`provenBlindHold`), with its own folder.
    for (const b of (await within(this.scanBlind().catch(() => [] as BlindHolder[]), this.blindCheckMs, null)) ?? []) {
      if (b.sessionId === want && !out.has(b.pid)) out.set(b.pid, b.cwd);
    }
    if (this.localDomain === null) return out;
    for (const dir of [path.join(this.configDir, "sessions"), terminalsDir(this.configDir)]) {
      let names: string[] = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        let doc: unknown;
        try { doc = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { continue; }
        if (!isObject(doc) || typeof doc.pid !== "number" || !Number.isInteger(doc.pid) || typeof doc.sessionId !== "string") continue;
        if (doc.sessionId.toLowerCase() !== want || doc.pidDomain !== this.localDomain) continue;
        if (typeof doc.procStart === "string" && doc.procStart && processStart(doc.pid) === doc.procStart) {
          out.set(doc.pid, typeof doc.cwd === "string" ? doc.cwd : out.get(doc.pid) ?? null);
        }
      }
    }
    return out;
  }

  /**
   * Every live process that holds a session open. Throws {@link TwinCheckError} when neither source can be read, or when the
   * processes whose registry row cannot be read could not be looked at in time (`blind`; `blind: false`, for a session this
   * connector already holds with its own adapter, which another process's unreadable row does not stop: they are left out).
   */
  async liveEntries(blind = true): Promise<LiveEntry[]> {
    const env = { ...this.d.env, ...this.agent.env, CLAUDE_CONFIG_DIR: this.configDir };
    let viaCli: LiveEntry[] | null = null;
    let cliError = "";
    try {
      viaCli = parseAgentsJson(await run(this.agent.attach?.cli ?? "claude", ["agents", "--json"], env, this.d.cliTimeoutMs));
    } catch (e) {
      cliError = errMessage(e).split("\n")[0]!;
    }
    let registry: LiveEntry[] = [];
    let registryError = "";
    try {
      registry = await readRegistryAsync(this.configDir, this.localDomain);
    } catch (e) {
      registryError = errMessage(e);
    }
    let out: LiveEntry[];
    if (viaCli) {
      // The command knows the processes of this pid namespace and nothing else, so the registry adds to its answer: a
      // local row it did not list (a duplicate by pid is dropped), and every foreign row. A foreign row's pid is a
      // number in a namespace this one does not share; it is neither matched against the command's pids nor dropped
      // because the command did not list it.
      const seen = new Set(viaCli.map((e) => e.pid));
      // (the name and the kind of program are the registry's to say, whichever of the two listed the process)
      const said = new Map(registry.filter((e) => !e.foreign).map((e) => [e.pid, e]));
      const rows = viaCli.map((e): LiveEntry => {
        const row = said.get(e.pid);
        return row?.sessionId === e.sessionId ? { ...e, ...(row.name ? { name: row.name } : {}), ...(row.oneShot ? { oneShot: true } : {}) } : e;
      });
      out = [...rows, ...registry.filter((e) => e.foreign || !seen.has(e.pid))];
    } else if (!registryError) {
      out = registry;
    } else {
      throw new TwinCheckError(`cannot tell which sessions are open: "${this.agent.attach?.cli ?? "claude"} agents --json" failed (${cliError}) and the session registry could not be read (${registryError})`);
    }
    // A process whose row cannot be read, proven to hold a conversation by what it has open, holds it as a row would say.
    const own = new Set(this.d.registry.list().map((r) => r.pgid));
    // A scan that does not answer in time (or fails) leaves unknown who holds what: no answer at all, never one without them
    // (#612: "[]" here let a conversation such a process holds look free).
    const scanned = await within(this.scanBlind().catch(() => null), this.blindCheckMs, null);
    if (scanned === null && blind) throw new TwinCheckError("the processes whose Claude Code registry row cannot be read could not be looked at in time");
    for (const b of scanned ?? []) {
      if (b.sessionId === null || (b.pgid !== null && own.has(b.pgid)) || out.some((e) => e.pid === b.pid && !e.foreign)) continue;
      out.push({ pid: b.pid, sessionId: b.sessionId, status: null, waitingFor: null, cwd: b.cwd, foreign: false, via: "blind" });
    }
    // The hook rows add to whatever the other two say (the same process may be in both, which changes nothing).
    return [...await this.terminalRowsAsync(), ...out];
  }

  /**
   * A look at the registry alone, with nothing started: is another process listed as holding `ref` open? It is cheap
   * enough to repeat every second while this connector's own agent is writing to the transcript, which is when a
   * terminal that opens the conversation and closes it again must not go unseen (see `Session.watchTwins`). Null when
   * the registry cannot be read; the full {@link check} made when the work ends is the one that has to answer.
   */
  peek(ref: string, ownPgid: number | null): { twin: LiveEntry | null } | null {
    if (!SESSION_REF_RE.test(ref)) return null;
    const want = ref.toLowerCase();
    const hook = this.terminalRows().find((e) => isTwin(e, want, ownPgid));
    try {
      return { twin: hook ?? readRegistry(this.configDir, this.localDomain, this.now()).find((e) => isTwin(e, want, ownPgid)) ?? null };
    } catch {
      return hook ? { twin: hook } : null;
    }
  }

  /** Whether this agent types a message into a conversation open in a tmux pane (`terminal_input`, on by default). */
  typesIntoTerminals(): boolean {
    return this.agent.attach !== null && this.agent.attach.tmux !== null;
  }

  /**
   * The tmux pane of the one local process of this user's, working inside the roots, that holds `ref` open: the terminal a
   * message to it is typed into. Not when more than one local process holds it (which one would get it?), or when it is not a
   * tmux pane that this user's tmux server proves runs it (terminal-input.ts `findPane`).
   *
   * A registry row of another pid domain does not stop it. Such a row is a process on another machine sharing this Claude
   * directory, or the leftover of a process that died with an earlier boot of this one (a dev container on a shared disk
   * restarts, and Claude Code never removes the rows of processes killed with it), and nothing here can tell which. For
   * typing it makes no difference: the message is typed into the local terminal, as the person at it would type it, so it adds
   * no writer to the conversation. (Ending holders for a takeover still refuses such a row: `endHolders`.)
   */
  async terminalPane(ref: string): Promise<PaneLookup> {
    if (!this.typesIntoTerminals()) return { ok: false, why: "typing into a terminal is turned off for this agent (terminal_input = false)" };
    if (!SESSION_REF_RE.test(ref)) return { ok: false, why: "not a session id" };
    const want = ref.toLowerCase();
    let live: LiveEntry[];
    try { live = await this.liveEntries(); } catch (e) { return { ok: false, why: errMessage(e) }; }
    const holders = live.filter((e) => e.sessionId.toLowerCase() === want && !e.foreign);
    const pids = [...new Set(holders.map((e) => e.pid))];
    if (pids.length !== 1) return { ok: false, why: pids.length ? `${pids.length} processes have it open` : "no process has it open" };
    // (a run started from a terminal inherits its pane, where a message would reach the session that started the run)
    if (holders.some((e) => e.oneShot)) return { ok: false, why: "it is a run of a single prompt, which no terminal has" };
    const pid = pids[0]!;
    if (!(await this.provenLocalHolders(want)).has(pid)) return { ok: false, why: `cannot tell that process ${pid} on this machine is the one holding it` };
    const owner = processUid(pid);
    if (owner === null || (typeof process.getuid === "function" && owner !== process.getuid())) return { ok: false, why: `process ${pid} belongs to another user` };
    return findPane(pid, this.agent.attach?.tmux ?? "tmux");
  }

  /**
   * Whether process `pid`'s registry row (`sessions/<pid>.json`) is there but cannot be read (empty, cut off: the doctor's
   * `claude_registry_row_unreadable`). Claude Code never writes such a row again, so for as long as that process runs what it holds is
   * only proven from its screen ({@link provenBlindHold}), which a question on it hides; a restart of it (`claude --resume`) writes a
   * new row. False when there is no row at all, or it reads.
   */
  rowUnreadable(pid: number): boolean {
    let text: string;
    try {
      text = fs.readFileSync(path.join(this.configDir, "sessions", `${pid}.json`), "utf8");
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "ENOENT";
    }
    try { JSON.parse(text); return false; } catch { return true; }
  }

  /**
   * What Claude Code's own registry says process `pid` is doing with `ref` (`idle`, `busy`, `waiting`); `other` when its row now
   * names another conversation (`/resume`, `/clear` in that terminal) or the pid is another process than the one proven
   * (`procStart`); null when the row cannot be read or does not say.
   */
  holderStatus(pid: number, ref: string, procStart: string | null): string | null {
    if (procStart !== null && processStart(pid) !== procStart) return "other";
    let doc: unknown;
    try {
      doc = JSON.parse(fs.readFileSync(path.join(this.configDir, "sessions", `${pid}.json`), "utf8"));
    } catch {
      // A row that cannot be read says nothing; a process proven to hold `ref` all the same (`provenBlindHold`) is `unread`: what it
      // is doing is then read from its screen. Proven to hold another one now: `other`.
      const held = this.blindHeld.get(pid);
      return held === undefined ? null : held === ref.toLowerCase() ? "unread" : "other";
    }
    try {
      if (!isObject(doc) || doc.pid !== pid) return null;
      if (typeof doc.sessionId !== "string" || doc.sessionId.toLowerCase() !== ref.toLowerCase()) return "other";
      return typeof doc.status === "string" ? doc.status : null;
    } catch {
      return null;
    }
  }


  /** The size of the conversation's transcript now, or null when there is none to look at. */
  transcriptSize(ref: string): number | null {
    const file = SESSION_REF_RE.test(ref) ? this.transcriptFile(ref.toLowerCase()) : null;
    try { return file ? fs.statSync(file).size : null; } catch { return null; }
  }

  /**
   * Who wrote what the transcript gained after byte `from` (see {@link classifyAppended}). `partial`: its last entry is still
   * being written. Null when there is no transcript, it shrank, or it grew by more than can be read here.
   */
  appendedSince(ref: string, from: number, own: OwnWrites): Appended | null {
    const file = SESSION_REF_RE.test(ref) ? this.transcriptFile(ref.toLowerCase()) : null;
    if (!file) return null;
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size;
      if (size < from || size - from > MAX_APPENDED_READ) return null;
      const buf = Buffer.alloc(size - from);
      let got = 0;
      while (got < buf.length) {
        const n = fs.readSync(fd, buf, got, buf.length - got, from + got);
        if (n === 0) break;
        got += n;
      }
      return classifyAppended(buf.subarray(0, got).toString("utf8"), own, from + got);
    } catch {
      return null;
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* already gone */ }
    }
  }

  /** What bytes [`from`, `to`) of the transcript, one turn of the agent's own, say about its writes ({@link ownTurnOf}); null when unreadable. */
  ownTurn(ref: string, from: number, to: number): { entrypoint: string | null; tasks: string[] } | null {
    const file = SESSION_REF_RE.test(ref) ? this.transcriptFile(ref.toLowerCase()) : null;
    if (!file || to <= from || to - from > MAX_APPENDED_READ) return null;
    try {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(to - from);
        const n = fs.readSync(fd, buf, 0, buf.length, from);
        return ownTurnOf(buf.subarray(0, n).toString("utf8"));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  /** The tool calls a conversation has no result for, as a card would say them, from the end of its transcript; null when none. */
  private pendingCall(ref: string): string | null {
    const file = this.transcriptPath(ref);
    const calls = file ? pendingToolsIn(file) : [];
    const on = calls.length ? cleanTitle(waitingOn(calls)) : "";
    return on || null;
  }

  /** Where the conversation's transcript is, or null when it cannot be found (yet). */
  transcriptPath(ref: string): string | null {
    const file = SESSION_REF_RE.test(ref) ? this.transcriptFile(ref.toLowerCase()) : null;
    if (!file) return null;
    // Read only what really is in this config directory's projects: a link that leads anywhere else is not followed.
    try {
      const root = fs.realpathSync(path.join(this.configDir, "projects"));
      const real = fs.realpathSync(file);
      return real.startsWith(root + path.sep) && real.endsWith(`${ref.toLowerCase()}.jsonl`) ? real : null;
    } catch {
      return null;
    }
  }

  /** `<config dir>/projects/<working directory with every non-alphanumeric turned into "-">/<id>.jsonl`, found by name when that guess misses. */
  private transcriptFile(ref: string): string | null {
    const cached = this.transcripts.get(ref);
    if (cached && fs.existsSync(cached)) return cached;
    this.transcripts.delete(ref);
    const projects = path.join(this.configDir, "projects");
    const remember = (f: string) => { this.transcripts.set(ref, f); return f; };
    const known = this.listed.find((l) => l.ref === ref);
    if (known) {
      const guess = path.join(projects, known.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${ref}.jsonl`);
      if (fs.existsSync(guess)) return remember(guess);
    }
    try {
      let n = 0;
      for (const dir of fs.readdirSync(projects)) {
        if (++n > MAX_SCANNED_PROJECT_DIRS) break;
        const f = path.join(projects, dir, `${ref}.jsonl`);
        if (fs.existsSync(f)) return remember(f);
      }
    } catch { /* no projects directory */ }
    return null;
  }
}

function describeTwin(e: LiveEntry): string {
  if (e.via === "blind") return `process ${e.pid} has it open (its registry row cannot be read; the conversation it has open is known from the task folder it holds)`;
  if (e.via === "hook") return e.foreign ? `open in a terminal, registered by a process this machine cannot see (pid ${e.pid})` : `open in a terminal (pid ${e.pid}, registered by its session hook)`;
  return e.foreign ? `registered by a process this machine cannot see (pid ${e.pid})` : `process ${e.pid} has it open (${e.status ?? "running"})`;
}

/**
 * Whether `e` is another process holding `want` open. This connector's own agent (a process of the group `ownPgid`) is
 * not. A foreign row is never excluded that way: its pid is a number in a namespace this machine does not share, and
 * the local process that happens to have the same number says nothing about it.
 */
function isTwin(e: LiveEntry, want: string, ownPgid: number | null | undefined): boolean {
  if (e.sessionId.toLowerCase() !== want) return false;
  return e.foreign || !(ownPgid != null && processGroup(e.pid) === ownPgid);
}

/** An exited process its parent has not reaped yet (Linux): it holds nothing open any more. */
function isZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return false;
  }
}

/** Whether a process was started inside tmux (its environment names a server and a pane); a hint for the list, proven only when used. */
function paneHint(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const env = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    return env.some((kv) => kv.startsWith("TMUX=/")) && env.some((kv) => /^TMUX_PANE=%\d+$/.test(kv));
  } catch {
    return false;
  }
}

/** The real user id of a process (Linux), or null where that cannot be read. */
function processUid(pid: number): number | null {
  if (process.platform !== "linux") return null;
  try {
    const m = /^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

// --- sources ---------------------------------------------------------------------------

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin?.end();
  });
}

/** `claude agents --json`: a JSON array of the live sessions. Rows without a pid and a session id are not sessions of ours to compare. */
export function parseAgentsJson(text: string): LiveEntry[] {
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error("the answer is not a list");
  const out: LiveEntry[] = [];
  for (const x of raw) {
    if (isObject(x) && typeof x.pid === "number" && Number.isInteger(x.pid) && typeof x.sessionId === "string") {
      out.push({ pid: x.pid, sessionId: x.sessionId, status: typeof x.status === "string" ? x.status : null, foreign: false,
        waitingFor: typeof x.waitingFor === "string" ? x.waitingFor : null, cwd: typeof x.cwd === "string" ? x.cwd : null });
    }
  }
  return out;
}

/** A local Claude Code process that is alive but whose registry row (`sessions/<pid>.json`) cannot be read. */
export interface BlindHolder {
  pid: number;
  /** Its process group (null when it cannot be read): a group this connector leads is its own adapter, never a holder. */
  pgid: number | null;
  /** Its working directory, or null when it cannot be read. */
  cwd: string | null;
  /**
   * The conversation it is proven to have open without its row ({@link provenBlindHold}), or null when that cannot be proven: then
   * any conversation of its folder may be the one.
   */
  sessionId: string | null;
}

/** Whether a process's arguments are Claude Code's: the `claude` program, or its npm package's cli.js run by node. */
export function isClaudeArgv(argv: string[]): boolean {
  return argv.some((a) => path.basename(a) === "claude" || /claude-code[\\/]cli\.js$/.test(a));
}

/**
 * The local Claude Code processes the registry cannot speak for: a row `sessions/<pid>.json` that is not valid JSON (empty,
 * cut off: a write that a full or stalled disk lost) for a pid that is alive here and runs Claude Code. Such a process has a
 * conversation open that no list says, so a conversation in its folder is not known to be free. Linux only (elsewhere a
 * process's arguments and folder are not read): none.
 */
export async function blindHolders(configDir: string, procRoot = "/proc", uid: number | null = typeof process.getuid === "function" ? process.getuid() : null,
  screenName: (pid: number) => Promise<string | null> = paneBoxName): Promise<BlindHolder[]> {
  if (process.platform !== "linux") return [];
  const dir = path.join(configDir, "sessions");
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (e) {
    // No registry at all: no row of anyone's, torn or not. One that cannot be read is no answer (codex r15): it throws.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const found: Array<Omit<BlindHolder, "sessionId">> = [];
  // The conversations a readable row says a live process has open (another process's, or one this machine cannot see).
  const held = new Set<string>();
  const domain = localPidDomain();
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    let doc: unknown;
    try { doc = JSON.parse(await fsp.readFile(path.join(dir, name), "utf8")); } catch { doc = undefined; }
    if (doc !== undefined) {
      const entry = registryEntry(doc, domain);
      if (entry) held.add(entry.sessionId.toLowerCase());
      continue;
    }
    // unreadable: whose is it?
    let argv: string[];
    try {
      argv = (await fsp.readFile(path.join(procRoot, String(pid), "cmdline"), "utf8")).split("\0").filter(Boolean);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;   // (no such process: it holds nothing)
      throw e;   // (a process that cannot be looked at may be one: no answer)
    }
    if (!isClaudeArgv(argv)) continue;
    let cwd: string | null = null;
    try { cwd = await fsp.readlink(path.join(procRoot, String(pid), "cwd")); } catch { /* not readable */ }
    found.push({ pid, pgid: processGroup(pid), cwd });
  }
  const out: BlindHolder[] = [];
  for (const b of found) {
    let sessionId: string | null = null;
    try { sessionId = await provenBlindHold(configDir, b, held, found.length, procRoot, uid, screenName); } catch { sessionId = null; }
    out.push({ ...b, sessionId });
  }
  return out;
}

/** A per-conversation folder Claude Code keeps open for that conversation's background tasks: `<tmp>/claude-<uid>/<project>/<session>/tasks`. */
const TASKS_DIR_RE = /\/claude-(\d+)\/([^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/tasks$/i;
/** How far before its process started a conversation's last write may be and still be the process's own (clock steps, rounding). */
const BLIND_START_SLACK_MS = 5_000;

/**
 * The conversation a Claude Code process whose registry row cannot be read has open, proven without that row; null when it cannot
 * be. Claude Code never writes a row again once it is torn (a status change reads the row first and gives up on one that does not
 * parse, measured on 2.1.321), so the row says nothing for as long as the process runs. What the process itself holds says it:
 *
 * - it keeps open the task folder of its conversation (`<tmp>/claude-<uid>/<project>/<session>/tasks`) once that conversation has
 *   run a background task: exactly one such conversation, of this user (the uid in the folder's name, the folder's owner and the
 *   process's owner all this connector's user: another person's process or folder proves nothing here), of the process's own folder;
 * - it was written since the process started, and the process's own screen shows it: its tmux pane names the conversation in the
 *   rule above its input box, and that name is the held conversation's (`customTitle`). A `/clear` or `/resume` leaves the old task
 *   folder open while the process is on another conversation, which is written at once (measured on 2.1.321); every other
 *   conversation of the folder written since the process started (or whose time cannot be told), whoever else wrote it, must be
 *   known not to share that name. An unnamed conversation is never proven this way. Any doubt anywhere is no proof. Only one such
 *   process may be in the folder (`blindCount`): with two, which one wrote what cannot be told.
 */
export async function provenBlindHold(configDir: string, b: { pid: number; cwd: string | null }, held: Set<string>, blindCount: number,
  procRoot = "/proc", uid: number | null = typeof process.getuid === "function" ? process.getuid() : null,
  screenName: (pid: number) => Promise<string | null> = paneBoxName): Promise<string | null> {
  if (uid === null || b.cwd === null || blindCount !== 1) return null;
  const status = await fsp.readFile(path.join(procRoot, String(b.pid), "status"), "utf8");
  const owner = /^Uid:\s+(\d+)/m.exec(status);
  if (!owner || Number(owner[1]) !== uid) return null;
  const project = b.cwd.replace(/[^A-Za-z0-9]/g, "-");
  const named = new Set<string>();
  const fdDir = path.join(procRoot, String(b.pid), "fd");
  for (const fd of await fsp.readdir(fdDir)) {
    let target: string;
    try {
      target = await fsp.readlink(path.join(fdDir, fd));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;   // (closed meanwhile: it holds nothing any more)
      return null;   // (an open file that cannot be named might be another conversation's task folder)
    }
    // Every task folder of this user's it holds counts, a deleted one or one that cannot be looked at too: any doubt is no proof.
    const m = TASKS_DIR_RE.exec(target.replace(/ \(deleted\)$/, ""));
    if (!m) continue;
    if (Number(m[1]) !== uid || m[2] !== project || target.endsWith(" (deleted)")) return null;
    try { if ((await fsp.stat(target)).uid !== uid) return null; } catch { return null; }
    named.add(m[3]!.toLowerCase());
  }
  if (named.size !== 1) return null;
  const ref = [...named][0]!;
  if (held.has(ref)) return null;   // (a live row names another holder of it: this process is not the one to say)
  const startedAt = processStartedAtMs(b.pid, procRoot);
  if (startedAt === null) return null;
  const dir = path.join(configDir, "projects", project);
  let own = false;
  const others: string[] = [];
  for (const name of await fsp.readdir(dir)) {
    const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name);
    if (!m) continue;
    const id = m[1]!.toLowerCase();
    const file = path.join(dir, name);
    let mtime: number | null;
    try { mtime = (await fsp.stat(file)).mtimeMs; } catch { mtime = null; }   // (when it was written cannot be told: it may be recent)
    if (mtime !== null && mtime < startedAt - BLIND_START_SLACK_MS) continue;
    if (id === ref) { if (mtime === null) return null; own = true; continue; }
    // Any other conversation written since (or whose time cannot be told) may be the one it moved to: whoever else wrote it, a
    // headless run or another process with a row (codex r5, r8), says nothing about this process not being on it too.
    others.push(file);
  }
  if (!own) return null;
  // Its own screen decides, always: the task folder alone cannot tell a conversation it moved to in a way that wrote nothing to this
  // folder. The name in the rule above its box is the held conversation's, and no other conversation written since may share it.
  const title = await lastCustomTitle(path.join(dir, `${ref}.jsonl`));
  if (!title) return null;
  for (const file of others) {
    const other = await lastCustomTitle(file, true);
    if (other === undefined || other === title) return null;
  }
  return (await screenName(b.pid)) === title ? ref : null;
}

/** How much of the end of a transcript is read for its name. */
const TITLE_TAIL_BYTES = 1024 * 1024;
/**
 * A candidate (`strict`) is read whole up to this size, so that one with no name is known to have none (example-devpod: an
 * interactive conversation of 1.09 MB without a name, written since its torn-row process started, kept the proof from being made).
 */
const TITLE_WHOLE_BYTES = 8 * 1024 * 1024;
/** What a transcript was found to be named, by its path, size and time: a heartbeat does not read it again while it is unchanged. */
const titleCache = new Map<string, { size: number; mtimeMs: number; strict: boolean; title: string | null | undefined }>();
const TITLE_CACHE_MAX = 512;

/**
 * The name a conversation was last given (`custom-title` entries), read line by line from the end of its transcript (each line parsed
 * as JSON). Null: none is found there. `strict` (a candidate that must be known not to share a name): undefined (not known) unless the
 * whole transcript was read and every line of it parsed, so a malformed or cut-off line, a file longer than what is read, or one that
 * cannot be read is never taken for a conversation without a name (codex r9).
 */
async function lastCustomTitle(file: string, strict = false): Promise<string | null | undefined> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(file, "r");
    const st = await fh.stat();
    const hit = titleCache.get(file);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.strict === strict) return hit.title;
    let title = await readCustomTitle(fh, st.size, strict, TITLE_TAIL_BYTES);
    // (a candidate not settled by its end is read whole, when it is not large)
    if (strict && title === undefined && st.size > TITLE_TAIL_BYTES && st.size <= TITLE_WHOLE_BYTES) {
      title = await readCustomTitle(fh, st.size, strict, TITLE_WHOLE_BYTES);
    }
    titleCache.delete(file);
    titleCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, strict, title });
    while (titleCache.size > TITLE_CACHE_MAX) titleCache.delete(titleCache.keys().next().value!);
    return title;
  } catch {
    return strict ? undefined : null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** {@link lastCustomTitle} on the last `max` bytes of a transcript of `size` bytes. */
async function readCustomTitle(fh: fsp.FileHandle, size: number, strict: boolean, max: number): Promise<string | null | undefined> {
  const len = Math.min(size, max);
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, size - len);
  if (bytesRead !== len) return strict ? undefined : null;
  const text = buf.toString("utf8");
  let lines = text.split("\n");
  if (size > len) lines = lines.slice(1);   // (the first line read is cut: it is not looked at)
  // The last line may still be being written (no newline yet): a cut line that cannot be a name entry says nothing.
  const open = text.endsWith("\n") ? null : lines.pop() ?? null;
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  let title: string | null = null;
  // Something after the last name read that may be a name of its own (a line that does not parse, a name entry with no name):
  // what it is named now is not known (codex r10).
  let doubt = size > len;
  for (const line of lines) {
    let doc: unknown;
    try { doc = JSON.parse(line); } catch { doubt = true; continue; }
    if (isObject(doc) && doc.type === "custom-title") {
      if (typeof doc.customTitle === "string") { title = doc.customTitle; doubt = false; } else doubt = true;
    }
  }
  if (open !== null) {
    let doc: unknown;
    try { doc = JSON.parse(open); } catch { doc = undefined; }
    if (doc === undefined ? mayBeNameEntry(open) : isObject(doc) && doc.type === "custom-title") {
      if (isObject(doc) && typeof doc.customTitle === "string") title = doc.customTitle;
      else return strict ? undefined : null;
    }
  }
  if (title !== null) return doubt && strict ? undefined : doubt ? null : title;
  return strict && doubt ? undefined : null;
}

/** Whether a line cut short while it is written may be the start of a name entry (`{"type":"custom-title",...`). */
function mayBeNameEntry(line: string): boolean {
  const flat = line.replace(/\s+/g, "");
  return flat.includes("custom-title") || '{"type":"custom-title"'.startsWith(flat.slice(0, 22));
}

/** The conversation name a Claude Code process's tmux pane shows in the rule above its input box (`──── name ─`); null for none. */
async function paneBoxName(pid: number, cli = "tmux"): Promise<string | null> {
  const pane = await findPane(pid, cli);
  if (!pane.ok) return null;
  try {
    return boxName(await tmuxRunner(cli, pane.pane.socket).run(["capture-pane", "-p", "-t", pane.pane.pane]));
  } catch {
    return null;
  }
}

/** When a process started, in milliseconds since the epoch (Linux: the boot time plus its start in clock ticks); null when unreadable. */
function processStartedAtMs(pid: number, procRoot: string): number | null {
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    const btime = Number(/^btime\s+(\d+)/m.exec(fs.readFileSync(path.join(procRoot, "stat"), "utf8"))?.[1]);
    if (!Number.isFinite(ticks) || !Number.isFinite(btime) || btime <= 0) return null;
    return btime * 1000 + (ticks / CLOCK_TICKS) * 1000;
  } catch {
    return null;
  }
}
/** `getconf CLK_TCK`: 100 on every Linux this runs on. */
const CLOCK_TICKS = 100;

/** Whether a blind holder may have a conversation of `cwd` open: its own folder is that folder, or its folder is not known. */
function mayHold(b: BlindHolder, cwd: string): boolean {
  return b.cwd === null || path.resolve(b.cwd) === path.resolve(cwd);
}

function describeBlind(b: BlindHolder, configDir: string): string {
  return `Claude Code process ${b.pid}${b.cwd ? ` (in ${b.cwd})` : ""} is running, but its registry row ${path.join(configDir, "sessions", `${b.pid}.json`)} cannot be read, so whether it has this conversation open cannot be told; restart that Claude Code (Claude Code never writes a torn row again)`;
}

/**
 * The registry Claude Code keeps itself. A row counts when the process it names is still the same process (same
 * start time on Linux, the only platform where that value is known to match); a row from another host or pid
 * namespace cannot be checked and counts, because "cannot tell" must not read as "gone".
 */
export function readRegistry(configDir: string, localDomain: string | null, now = Date.now()): LiveEntry[] {
  const dir = path.join(configDir, "sessions");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    throw new TwinCheckError(`${dir}: ${errMessage(e)}`);
  }
  const out: LiveEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    let doc: unknown;
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      // A file that is not valid JSON and is not old might be one being written right now: the answer is not known yet.
      let age = Infinity;
      try { age = now - fs.statSync(file).mtimeMs; } catch { /* gone meanwhile */ }
      if (age < UNREADABLE_GRACE_MS) throw new TwinCheckError(`${file} is unreadable (${errMessage(e).split("\n")[0]})`);
      continue;
    }
    let time: number | null = null;
    if (needsFileTime(doc, localDomain)) { try { time = fs.statSync(file).mtimeMs; } catch { /* gone meanwhile */ } }
    const entry = registryEntry(doc, localDomain, time);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * {@link readRegistry}, off the event loop: the heartbeat's look ({@link AttachSupport.liveEntries}) reads the Claude
 * config directory, which may be on a network disk that stalls, and a stalled read must not stop the heartbeat.
 */
export async function readRegistryAsync(configDir: string, localDomain: string | null, now = Date.now()): Promise<LiveEntry[]> {
  const dir = path.join(configDir, "sessions");
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (e) {
    throw new TwinCheckError(`${dir}: ${errMessage(e)}`);
  }
  const out: LiveEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    let doc: unknown;
    try {
      doc = JSON.parse(await fsp.readFile(file, "utf8"));
    } catch (e) {
      let age = Infinity;
      try { age = now - (await fsp.stat(file)).mtimeMs; } catch { /* gone meanwhile */ }
      if (age < UNREADABLE_GRACE_MS) throw new TwinCheckError(`${file} is unreadable (${errMessage(e).split("\n")[0]})`);
      continue;
    }
    let time: number | null = null;
    if (needsFileTime(doc, localDomain)) { try { time = (await fsp.stat(file)).mtimeMs; } catch { /* gone meanwhile */ } }
    const entry = registryEntry(doc, localDomain, time);
    if (entry) out.push(entry);
  }
  return out;
}

/** Whether a registry row is of another pid domain and does not date itself (`updatedAt`): its age is then the file's. */
function needsFileTime(doc: unknown, localDomain: string | null): boolean {
  return isObject(doc) && typeof doc.updatedAt !== "number" && typeof doc.pidDomain === "string" && localDomain !== null && doc.pidDomain !== localDomain;
}

/** One registry row, if it names a process that still holds the session (see {@link readRegistry}). */
function registryEntry(doc: unknown, localDomain: string | null, fileTime: number | null = null): LiveEntry | null {
  if (!isObject(doc) || typeof doc.pid !== "number" || !Number.isInteger(doc.pid) || typeof doc.sessionId !== "string") return null;
  const domain = typeof doc.pidDomain === "string" ? doc.pidDomain : null;
  const foreign = domain !== null && localDomain !== null && domain !== localDomain;
  if (!foreign) {
    if (!isAlive(doc.pid)) return null;
    if (process.platform === "linux" && typeof doc.procStart === "string" && processStart(doc.pid) !== doc.procStart) return null;
  }
  // Only a row of another domain is ever judged by its age (`occupants`): a row of this machine has its process to ask.
  const at = foreign ? (typeof doc.updatedAt === "number" && Number.isFinite(doc.updatedAt) ? doc.updatedAt : fileTime ?? undefined) : undefined;
  // `claude -p` and the SDKs say `sdk-cli`, `sdk-ts`, `sdk-py`; a background session is of kind `bg`.
  const oneShot = (typeof doc.entrypoint === "string" && doc.entrypoint.startsWith("sdk-")) || (typeof doc.kind === "string" && doc.kind !== "interactive");
  return { pid: doc.pid, sessionId: doc.sessionId, status: typeof doc.status === "string" ? doc.status : null, foreign,
    waitingFor: typeof doc.waitingFor === "string" ? doc.waitingFor : null, cwd: typeof doc.cwd === "string" ? doc.cwd : null,
    ...(doc.nameSource === "user" && typeof doc.name === "string" && doc.name.trim() ? { name: doc.name } : {}),
    ...(oneShot ? { oneShot } : {}), ...(at !== undefined ? { at } : {}) };
}

/** The process group of a process, or null when it cannot be read. */
export function processGroup(pid: number): number | null {
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) || null;
    }
    return Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()) || null;
  } catch {
    return null;
  }
}

/**
 * What the processes holding a conversation open say it is doing: waiting for the person wins over working, which wins
 * over idle (two holders: the one that needs someone is the one to show). Nothing when none of them says.
 */
export function liveActivity(holders: LiveEntry[]): { activity?: LiveActivity; waiting_for?: string } {
  const waiting = holders.find((e) => e.status === "waiting");
  if (waiting) {
    const why = waiting.waitingFor ? cleanTitle(waiting.waitingFor).slice(0, MAX_WAITING_FOR) : "";
    return why ? { activity: "waiting", waiting_for: why } : { activity: "waiting" };
  }
  if (holders.some((e) => e.status === "busy")) return { activity: "working" };
  // `shell`: idle at its prompt with background shells still running (Claude Code 2.1.32x), as free to type into as `idle`.
  if (holders.some((e) => isIdleStatus(e.status))) return { activity: "idle" };
  return {};
}


/** Whether Claude Code's status for a process says it waits at its prompt: `idle`, or `shell` (idle, background shells running). */
export function isIdleStatus(status: string | null | undefined): boolean {
  return status === "idle" || status === "shell";
}

/** A title that is safe to send: no credential shapes, no control characters, one line, short. */
export function cleanTitle(raw: string): string {
  const one = redactText(raw).text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return one.length > MAX_TITLE ? `${one.slice(0, MAX_TITLE - 1)}…` : one;
}

/**
 * The capabilities an attach agent reports, with as many of the sessions as fit under the limit Claw puts on
 * them. `base` is the rest of the capabilities; the list is cut from its end, and when not even an empty list
 * fits the key is left out, so that this never makes a heartbeat invalid that would have been valid without it.
 */
export function fitResumable(base: Record<string, unknown>, items: Resumable[], limit = REMOTE_AGENT_LIMITS.maxCapabilitiesBytes): Record<string, unknown> {
  let n = Math.min(items.length, MAX_REPORTED);
  const size = (c: Record<string, unknown>) => new TextEncoder().encode(JSON.stringify(c)).length;
  for (;;) {
    const caps = { ...base, resumable: items.slice(0, n) };
    if (size(caps) <= limit) return caps;
    if (n === 0) {
      // Not even an empty list fits. `watch_live` goes too when the rest fits without it: it only matters with a list, and
      // the heartbeat must stay as valid as it was before the flag existed.
      const { watch_live: _watch, terminal_input: _typed, ...rest } = base;
      return size(base) > limit && size(rest) < size(base) ? rest : base;
    }
    n--;
  }
}

// --- watching a conversation another process holds open --------------------------------------

/** One thing the transcript says happened, shaped as the ACP `session/update` an adapter would have sent for it. */
export interface TranscriptUpdate {
  /**
   * `turn_done`: the terminal finished a turn (Claude Code's `turn_duration` line); never sent on, it ends a typed prompt's turn.
   * `turn_interrupted`: Claude Code's own `[Request interrupted by user]` note; never sent on, it ends that turn as cancelled.
   * A prompt submitted while a turn runs is queued by Claude Code, and these say what became of it (never sent on either):
   * `queued` (`queue-operation` enqueue, `update.text` the prompt: it was taken, and waits), `queued_taken` (a `queued_command`
   * attachment, `update.text` the prompt: the running turn took it in), `queue_withdrawn` (`popAll`: the queue went back into the
   * terminal's box, to be edited there).
   * `user_message_retracted`: a prompt that was shown (`update.messageId`, the id its `user_message_chunk` carried) was taken back:
   * Claude Code put it back into the terminal's box (Esc before anything came back) and the person sent another prompt in its
   * place, so the conversation the terminal shows no longer has it ({@link PromptRewinds}). Sent on, so that a chat that showed it can
   * take it away. Never for a prompt Claude Code went on with.
   * `task_started`: a call put work in the background (`update.task`, its id). `task_notified`: Claude Code starts a turn by itself on a
   * notification of such work (`update.tasks`): it finished, or a monitor saw something. Never sent on either.
   */
  type: "user_message_chunk" | "agent_message_chunk" | "tool_call" | "tool_call_update" | "turn_done" | "turn_interrupted" | "queued" | "queued_taken" | "queue_withdrawn" | "user_message_retracted"
    | "task_started" | "task_notified";
  update: Record<string, unknown>;
  /**
   * When Claude Code wrote the entry (its `timestamp`, ms since the epoch), absent when the entry does not say. The event goes out
   * with it, so a step is dated when it happened, not when the transcript was next read.
   */
  at?: number;
}

const MAX_TOOL_TITLE = 200;
const MAX_TOOL_NAME = 64;

/** `promptSource` of a prompt a person gave (measured on Claude Code 2.1.285-2.1.319): typed at the terminal, a queued one
 * that came out of the queue, an accepted suggestion, or sent through the SDK. Claude Code's own say `system`. */
const PERSON_SOURCES: ReadonlySet<string> = new Set(["typed", "queued", "suggestion_accepted", "sdk"]);

/**
 * How the turns Claude Code writes for itself begin, for an entry that says nothing about where it came from (a Claude Code
 * older than `promptSource`/`origin`, or one of its lines that never carries them: a slash command's tags and output, a `!`
 * command's input and output, a compacted conversation's summary). Only the start of the text is looked at: a person's prompt
 * that mentions `<task-notification>` in a sentence is still theirs.
 */
const HARNESS_TEXT = new RegExp(
  "^(?:<(?:task-notification|cross-session-message|agent-message|system-reminder|local-command-|command-(?:name|message|args)>"
  + "|bash-(?:input|stdout|stderr)>|user-prompt-submit-hook)"
  + "|Another Claude session sent a message:|This session is being continued from a previous conversation"
  + "|\\[Request interrupted by user)",
);

/**
 * Whether the words of a `user` entry are a person's prompt, rather than a turn Claude Code wrote itself: a background task's
 * or a sub-agent's notification, a message from another session, a scheduled prompt, a reminder, a hook's or a command's
 * output, a compacted conversation's summary, a tool's result. What the entry says of itself decides (`isMeta`,
 * `isCompactSummary`, `toolUseResult`, `origin.kind`, `promptSource`); only an entry that says nothing is judged by how its
 * text begins ({@link HARNESS_TEXT}).
 */
export function isPersonPrompt(doc: Record<string, unknown>, text: string): boolean {
  if (doc.isMeta === true || doc.isCompactSummary === true || doc.isVisibleInTranscriptOnly === true || "toolUseResult" in doc) return false;
  const kind = isObject(doc.origin) && typeof doc.origin.kind === "string" ? doc.origin.kind : null;
  if (kind !== null) return kind === "human";
  if (typeof doc.promptSource === "string") return PERSON_SOURCES.has(doc.promptSource);
  return !HARNESS_TEXT.test(text.trimStart());
}

/**
 * A pasted block as Claude Code records it in a prompt (measured on 2.1.285-2.1.319): a paste of several lines shows in the box as
 * `[Pasted text #n +k lines]`, and the prompt, the queue and the transcript have that placeholder replaced by
 * `\n\n<pasted_content id="…">\n<the text>\n</pasted_content id="…">\n`.
 */
const PASTED_RE = /\n*<pasted_content id="([^"\s<>]{1,64})">\n([\s\S]*?)\n<\/pasted_content id="\1">\n*/g;

/**
 * `text` with each pasted block as the text that was pasted, on lines of its own: what the person (or the phone, whose message is
 * typed as one paste) gave, as it was given.
 */
export function unwrapPasted(text: string): string {
  if (!text.includes("<pasted_content ")) return text;
  return text.replace(PASTED_RE, (_m, _id: string, inner: string, at: number, whole: string) => {
    const end = at + _m.length;
    return `${at > 0 ? "\n" : ""}${inner}${end < whole.length ? "\n" : ""}`;
  });
}

/**
 * What one line of a Claude Code transcript shows a phone: the user's words, the agent's words, the steps it starts and how
 * they end. Thinking, sub-agent lines (`isSidechain`), lines Claude Code adds for itself (`isMeta`, summaries, snapshots),
 * user turns that are not a person's prompt ({@link isPersonPrompt}) and anything that does not parse are nothing. Read-only:
 * the line is never written back, and nothing here runs.
 */
export function transcriptUpdates(line: string): TranscriptUpdate[] {
  const doc = parseLine(line);
  return doc ? docUpdates(doc) : [];
}

function parseLine(line: string): Record<string, unknown> | null {
  let doc: unknown;
  try { doc = JSON.parse(line); } catch { return null; }
  return isObject(doc) ? doc : null;
}

/** When Claude Code wrote the entry (ms since the epoch), undefined when it does not say. */
function docTime(doc: Record<string, unknown>): number | undefined {
  const at = typeof doc.timestamp === "string" ? Date.parse(doc.timestamp) : NaN;
  return Number.isFinite(at) && at > 0 ? at : undefined;
}

function docUpdates(doc: Record<string, unknown>): TranscriptUpdate[] {
  const out = updatesOf(doc);
  const at = docTime(doc);
  if (at !== undefined) for (const u of out) u.at = at;
  return out;
}

/**
 * What an entry is to the watch for prompts that were taken back ({@link PromptRewinds}), null when it says nothing of where it
 * hangs: a line with no id, a sub-agent's, a kind of line that is no part of the conversation, or one with no `parentUuid` field.
 */
function rewindEntry(doc: Record<string, unknown>, updates: TranscriptUpdate[]): RewindEntry | null {
  if (doc.isSidechain === true || typeof doc.uuid !== "string" || !doc.uuid) return null;
  if (doc.type !== "user" && doc.type !== "assistant" && doc.type !== "attachment" && doc.type !== "system") return null;
  const parent = doc.parentUuid;
  if (parent !== null && typeof parent !== "string") return null;
  const kind = updates.some((u) => u.type === "user_message_chunk") ? "prompt" : doc.type === "attachment" ? "attachment" : "other";
  return { uuid: doc.uuid, parent, kind };
}

/**
 * What a transcript line too long to be read (a `prompt_snapshot` attachment can pass a megabyte) is to the watch for prompts taken back,
 * from its start (`{"parentUuid":…,"isSidechain":…,`) and its end (`…,"type":"attachment","uuid":"…","timestamp":…`), which is where
 * Claude Code writes them: an attachment under a prompt keeps the prompt waiting, and the prompt that follows the attachment is still
 * known to follow it. `null`: a sub-agent's line, or one whose place cannot be told (then what is waiting is let go, see the caller).
 */
function oversizedEntry(head: string, tail: string): RewindEntry | null | "unknown" {
  if (/"isSidechain":true/.test(head)) return null;
  const parent = /^\{"parentUuid":(?:null|"([^"]{1,64})")/.exec(head);
  const own = /"type":"(attachment|user|assistant|system)","uuid":"([^"]{1,64})"/.exec(tail);
  const uuid = own?.[2] ?? [...tail.matchAll(/"uuid":"([^"]{1,64})"/g)].at(-1)?.[1];
  if (!parent || !uuid) return "unknown";
  return { uuid, parent: parent[1] ?? null, kind: own?.[1] === "attachment" ? "attachment" : "other" };
}

/** Removes the updates of the prompt `id` from `updates` (all its blocks of text); whether there were any. */
function dropPrompt(updates: TranscriptUpdate[], id: string): boolean {
  let kept = 0;
  for (const u of updates) if (!(u.type === "user_message_chunk" && u.update.messageId === id)) updates[kept++] = u;
  const dropped = updates.length - kept;
  updates.length = kept;
  return dropped > 0;
}

function updatesOf(doc: Record<string, unknown>): TranscriptUpdate[] {
  if (doc.isSidechain === true || doc.isMeta === true) return [];
  if (doc.type === "system" && doc.subtype === "turn_duration") return [{ type: "turn_done", update: {} }];
  if (doc.type === "queue-operation") {
    if (doc.operation === "enqueue" && typeof doc.content === "string") return [{ type: "queued", update: { text: unwrapPasted(doc.content) } }];
    if (doc.operation === "popAll") return [{ type: "queue_withdrawn", update: {} }];
    return [];
  }
  if (doc.type === "attachment") {
    const a = isObject(doc.attachment) ? doc.attachment : null;
    if (a?.type === "queued_command" && typeof a.prompt === "string") return [{ type: "queued_taken", update: { text: unwrapPasted(a.prompt) } }];
    return [];
  }
  if (doc.type === "call-started") {
    // (one that does not say its call whole is left to the `tool_use` line of that call)
    const { toolUseId: id, name, input } = doc;
    return typeof id === "string" && id && typeof name === "string" && name && isObject(input) ? [toolCall(id, name, input)] : [];
  }
  if (doc.type !== "user" && doc.type !== "assistant") return [];
  const msg = isObject(doc.message) ? doc.message : null;
  if (!msg) return [];
  if (doc.type === "user" && isObject(doc.origin) && doc.origin.kind === TASK_NOTIFICATION) return [{ type: "task_notified", update: { tasks: notifiedTasks(doc) } }];
  const user = doc;
  const text = (type: "user_message_chunk" | "agent_message_chunk", t: string): TranscriptUpdate[] => {
    if (!t.trim()) return [];
    if (type === "user_message_chunk") {
      if (!isPersonPrompt(user, t)) return t.trimStart().startsWith(INTERRUPTED) ? [{ type: "turn_interrupted", update: {} }] : [];
      t = unwrapPasted(t);
    }
    // (a person's prompt carries its entry's id, so that a later `user_message_retracted` can name it)
    const messageId = type === "user_message_chunk" && typeof user.uuid === "string" && user.uuid ? { messageId: user.uuid } : {};
    return [{ type, update: { sessionUpdate: type, content: { type: "text", text: t }, ...messageId } }];
  };
  if (typeof msg.content === "string") return text(doc.type === "user" ? "user_message_chunk" : "agent_message_chunk", msg.content);
  if (!Array.isArray(msg.content)) return [];
  const out: TranscriptUpdate[] = [];
  for (const block of msg.content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      out.push(...text(doc.type === "user" ? "user_message_chunk" : "agent_message_chunk", block.text));
    } else if (doc.type === "assistant" && block.type === "tool_use" && typeof block.id === "string") {
      out.push(toolCall(block.id, block.name, block.input));
    } else if (doc.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
      const result = resultText(block.content);
      out.push({ type: "tool_call_update", update: {
        sessionUpdate: "tool_call_update", toolCallId: block.tool_use_id, status: block.is_error === true ? "failed" : "completed",
        ...(result ? { content: [{ type: "content", content: { type: "text", text: result } }] } : {}),
      } });
    }
  }
  const task = doc.type === "user" ? startedTask(doc) : null;
  if (task !== null) out.push({ type: "task_started", update: { task } });
  return out;
}

/** A step that starts, the same from either line that names its call (its `tool_use` block, its `call-started` line). */
function toolCall(id: string, name: unknown, input: unknown): TranscriptUpdate {
  // (`_meta.claudeCode.toolName`: where the Claude Code ACP adapter names the tool, so a phone counts the steps by tool alike)
  return { type: "tool_call", update: {
    sessionUpdate: "tool_call", toolCallId: id, title: toolTitle(name, input), kind: "other", status: "in_progress",
    rawInput: isObject(input) ? input : {}, _meta: { claudeCode: { toolName: toolName(name) } },
  } };
}

function toolName(name: unknown): string {
  return cleanTitleTo(typeof name === "string" && name ? name : "Tool", MAX_TOOL_NAME);
}

function toolTitle(name: unknown, input: unknown): string {
  const tool = typeof name === "string" && name ? name : "Tool";
  const i = isObject(input) ? input : {};
  const what = [i.description, i.command, i.file_path, i.path, i.pattern, i.url].find((v): v is string => typeof v === "string" && v.trim() !== "");
  return cleanTitleTo(what ? `${tool}: ${what}` : tool, MAX_TOOL_TITLE);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => isObject(c) && c.type === "text" && typeof c.text === "string").map((c) => (c as { text: string }).text).join("\n");
}

function cleanTitleTo(raw: string, max: number): string {
  const one = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** How much of the end of a transcript is read for what came just before a watcher arrived. */
const TAIL_BACKLOG_BYTES = 64 * 1024;
/** What one read takes at most; one look reads on, read after read, up to TAIL_LOOK_BYTES. */
const TAIL_READ_BYTES = 256 * 1024;
/**
 * What one look reads at most: everything new up to this, so that a large line Claude Code writes before a step (a `prompt_snapshot`
 * attachment is 0.2 MB and more) does not hold the step back a look per 256 KB (a tool_call came after its tool had ended, #505
 * acceptance). A burst larger than this is read over the next looks.
 */
const TAIL_LOOK_BYTES = 32 * 1024 * 1024;
/** A line longer than this (one huge tool result) is skipped rather than held. */
const TAIL_MAX_LINE = 1024 * 1024;
/** Of a line too long to hold, the start and the end are kept, to tell where it hangs in the conversation (see {@link oversizedEntry}). */
const SKIP_HEAD = 512;
const SKIP_TAIL = 1024;
/** How many of the last calls told are remembered: the two lines of a call are a few seconds apart. */
const TAIL_CALLS_KEPT = 1000;
/** How many of the backlog's updates are passed on. */
export const TAIL_BACKLOG_UPDATES = 20;
/**
 * How much of the end of a transcript a watch that starts again from its end reads, to know which prompts nothing has come of yet: the
 * attachments Claude Code writes under a prompt are large (a `prompt_snapshot` is 0.2 MB and more, and the first prompt of a
 * conversation has several), so the prompt can lie that far from the end by the time the prompt that replaces it is written.
 */
const TAIL_SEED_BYTES = 4 * 1024 * 1024;
/**
 * How much may have been written since a watch stopped, and how long ago it may have stopped, for the next one to read on from there
 * ({@link TailMark}): a restart takes seconds, an upgrade whose new version fails its trials a few minutes. What is more or older than
 * that is not poured into the chat as if it had just been said.
 */
const TAIL_GAP_BYTES = 4 * 1024 * 1024;
const TAIL_GAP_MS = 10 * 60_000;

/** Where a watch stopped reading its transcript: the end of the last whole line whose updates `poll()` gave out, and when (ms). */
export interface TailMark { file: string; offset: number; at: number }

/**
 * Follows a transcript another process is writing, from its end, by reading it: the file is opened read-only and nothing
 * is ever written to it or to anything next to it. `poll()` returns what was appended since the last look; `backlog()`
 * what was at the end of it before the first look. A file that is not there yet is looked for again; one that shrinks
 * (rewritten) is followed from its new end.
 */
export class TranscriptTail {
  private offset: number | null = null;
  /** The file last read, and where the last whole line read of it ends (`offset` can be inside the next one): what {@link mark} tells. */
  private file: string | null = null;
  private lineEnd = 0;
  private partial = "";
  private skipping = false;
  /** Of a line being skipped (too long to hold), its start and its end so far. */
  private skipHead = "";
  private skipTail = "";
  /** A read can end inside a character; the decoder keeps its first bytes for the next one. */
  private decoder = new StringDecoder("utf8");
  /** Which prompts Claude Code took back into the terminal's box, as the lines read so far say. */
  private readonly rewinds = new PromptRewinds();
  /**
   * The ids of the calls told, oldest first (at most {@link TAIL_CALLS_KEPT}). Claude Code names a call on two lines: `call-started` as it
   * starts, and the assistant's `tool_use`, which its auto mode writes seconds later (2.4-3.7 s on 2.1.358; at once in bypass mode, in
   * either order; an older one writes only the latter). The first to come tells the step, and the other does not tell it again.
   */
  private readonly calls = new Set<string>();
  /** The prompts taken back in what a watch that starts again read of the end (see {@link fromEnd}), told with the next look. */
  private carried: TranscriptUpdate[] = [];

  constructor(private readonly locate: () => string | null) {}

  /**
   * Appends to `out` the updates of whole transcript lines, in order. A prompt that a later line takes back ({@link PromptRewinds}) is
   * not sent when its update is already in `out` (the look's own, whichever read of it it came in: the chat is shown only the prompt that
   * stayed); one that went out in an earlier look is told as `user_message_retracted`, right before the line that took it back.
   */
  private fold(lines: readonly string[], out: TranscriptUpdate[], told = false): void {
    for (const line of lines) {
      const doc = line ? parseLine(line) : null;
      if (!doc) continue;
      const updates = docUpdates(doc);
      this.see(rewindEntry(doc, updates), out, docTime(doc), told);
      for (const u of updates) if (u.type !== "tool_call" || this.firstOf(String(u.update.toolCallId))) out.push(u);
    }
  }

  /** Whether no line read so far named this call. */
  private firstOf(call: string): boolean {
    if (this.calls.has(call)) return false;
    this.calls.add(call);
    for (const oldest of this.calls) {
      if (this.calls.size <= TAIL_CALLS_KEPT) break;
      this.calls.delete(oldest);
    }
    return true;
  }

  /**
   * The prompts `entry` takes back are dropped from `out` when their update is in it, and told as taken back unless they were dropped;
   * `told`: told all the same.
   */
  private see(entry: RewindEntry | null, out: TranscriptUpdate[], at: number | undefined, told = false): void {
    for (const id of entry ? this.rewinds.see(entry) : []) {
      // (dropped from `out` when it is there; `told`: told all the same, for a chat that may have shown the prompt in an earlier watch)
      if (dropPrompt(out, id) && !told) continue;
      out.push({ type: "user_message_retracted", update: { messageId: id }, ...(at !== undefined ? { at } : {}) });
    }
  }

  /** The last updates already in the transcript (at most {@link TAIL_BACKLOG_UPDATES}); from here on `poll()` reads what is new. */
  backlog(): TranscriptUpdate[] {
    const file = this.locate();
    if (!file) return [];
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - TAIL_BACKLOG_BYTES);
      const buf = Buffer.alloc(size - start);
      const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, start) : 0;
      this.offset = start + n;
      this.file = file;
      this.lineEnd = start + buf.subarray(0, n).lastIndexOf(0x0a) + 1;
      this.decoder = new StringDecoder("utf8");
      this.rewinds.reset();
      this.calls.clear();
      this.skipping = false;
      // Through the decoder: a read that ends inside a character keeps its first bytes for the next poll.
      let text = this.decoder.write(buf.subarray(0, n));
      // The first line is cut in the middle unless the read began at the start.
      if (start > 0) text = text.slice(text.indexOf("\n") + 1);
      const end = text.lastIndexOf("\n");
      this.partial = end === text.length - 1 ? "" : text.slice(end + 1);
      const updates: TranscriptUpdate[] = [];
      // (a prompt put back in what is read is told as taken back all the same: a chat that showed it in an earlier watch of this
      // conversation must take it away)
      this.fold(text.slice(0, end + 1).split("\n"), updates, true);
      const from = updates.length - TAIL_BACKLOG_UPDATES;
      return updates.filter((u, i) => i >= from || u.type === "user_message_retracted");
    } catch {
      return [];
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }

  /**
   * Where the next watch of this transcript reads on ({@link fromEnd}); null when nothing of it could be read, or when what this one
   * found taken back was not told yet (stopped before its first look): the next one finds it again.
   */
  mark(): TailMark | null {
    if (this.file === null || this.offset === null || this.carried.length > 0) return null;
    return { file: this.file, offset: this.lineEnd, at: Date.now() };
  }

  /**
   * For a watcher that was already following, after a restart: start where the watch before it stopped (`mark`), so that what was written
   * while the connector was down comes with the next look, as anything new does. Without a mark (the connector was killed), when the mark is
   * no longer the end of a line of this file (another file, a shorter or rewritten one), or when more or older than a restart leaves was
   * written since ({@link TAIL_GAP_BYTES}, {@link TAIL_GAP_MS}), start from the end (the end of the last whole line: one still being
   * written is read whole by the next look) without telling what is there.
   *
   * What lies before the start is read all the same, up to that very point, to know which prompts nothing has come of yet: one that a
   * prompt written after it takes back is still known. A call that started in it is known too: its other line, written after, does not
   * tell it again. From the end, the prompts taken back in what is read are told with the next look: a prompt shown before the restart that
   * a prompt written while the connector was down took back goes from the chat all the same (told twice for one that was told before,
   * which a chat takes no notice of). From a mark none is: each was told before the mark was made.
   */
  fromEnd(mark?: TailMark): void {
    const file = this.locate();
    this.partial = "";
    this.skipping = false;
    this.decoder = new StringDecoder("utf8");
    this.rewinds.reset();
    this.calls.clear();
    this.carried = [];
    this.offset = null;
    this.file = file;
    this.lineEnd = 0;
    if (!file) return;
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size;
      this.offset = this.lineEnd = size;
      const on = mark !== undefined && this.readsOn(mark, fd, file, size);
      this.offset = this.lineEnd = this.seed(fd, on ? mark.offset : size);
      if (on) this.carried = [];
    } catch {
      /* not there (or unread): from its start when it comes; a prompt shown before is then not taken back, as before */
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
    }
  }

  /** Whether `mark` is still the end of a line of `file`, with no more or older written since than a restart leaves. */
  private readsOn(mark: TailMark, fd: number, file: string, size: number): boolean {
    if (mark.file !== file || mark.offset > size || size - mark.offset > TAIL_GAP_BYTES || Date.now() - mark.at > TAIL_GAP_MS) return false;
    const last = Buffer.alloc(1);
    return mark.offset === 0 || (fs.readSync(fd, last, 0, 1, mark.offset - 1) === 1 && last[0] === 0x0a);
  }

  /**
   * Reads the last {@link TAIL_SEED_BYTES} of the first `size` bytes, whole lines only, for the watch of prompts taken back, and tells
   * where the whole lines end: a line still being written is left to the next look, which reads it from its start.
   */
  private seed(fd: number, size: number): number {
    const start = Math.max(0, size - TAIL_SEED_BYTES);
    const buf = Buffer.alloc(size - start);
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, start) : 0;
    const last = buf.subarray(0, n).lastIndexOf(0x0a);
    let text = new StringDecoder("utf8").write(buf.subarray(0, last + 1));
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);   // (the first line is cut in the middle unless the read began at the start)
    const seen: TranscriptUpdate[] = [];
    this.fold(text.split("\n"), seen, true);
    this.carried = seen.filter((u) => u.type === "user_message_retracted");
    // (no line end in what was read: nothing to go back to)
    return last >= 0 ? start + last + 1 : size;
  }

  /** What was appended since the last look, after the prompts a restarted watch found taken back (see {@link fromEnd}). */
  poll(): TranscriptUpdate[] {
    const carried = this.carried;
    this.carried = [];
    const got = this.look();
    return carried.length > 0 ? [...carried, ...got] : got;
  }

  private look(): TranscriptUpdate[] {
    const file = this.locate();
    if (!file) return [];
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size;
      this.file = file;
      if (this.offset === null) this.offset = 0;   // it did not exist when the watch began: all of it is new
      if (size < this.offset) { this.offset = this.lineEnd = size; this.partial = ""; this.skipping = false; this.decoder = new StringDecoder("utf8"); this.rewinds.reset(); return []; }
      if (size === this.offset) return [];
      const out: TranscriptUpdate[] = [];
      const until = Math.min(size, this.offset + TAIL_LOOK_BYTES);
      const buf = Buffer.alloc(Math.min(TAIL_READ_BYTES, until - this.offset));
      while (this.offset < until) {
        let n: number;
        // (a read that fails after others went through: what they gave is returned, and the next look reads on from there)
        try { n = fs.readSync(fd, buf, 0, Math.min(buf.length, until - this.offset), this.offset); } catch { break; }
        if (n <= 0) break;
        // (told in bytes: no byte of a character longer than one is a line end, and the end of a line being skipped is one as well)
        const end = buf.lastIndexOf(0x0a, n - 1);
        if (end >= 0) this.lineEnd = this.offset + end + 1;
        this.offset += n;
        this.take(this.decoder.write(buf.subarray(0, n)), out);
      }
      return out;
    } catch {
      return [];
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }

  private take(chunk: string, out: TranscriptUpdate[]): void {
    let more = chunk;
    if (this.skipping) {
      // (the rest of a line too long to hold: only its end is kept)
      const nl = more.indexOf("\n");
      if (nl < 0) { this.skipTail = (this.skipTail + more).slice(-SKIP_TAIL); return; }
      this.skipTail = (this.skipTail + more.slice(0, nl)).slice(-SKIP_TAIL);
      this.skipping = false;
      this.skipped(out);
      more = more.slice(nl + 1);
    }
    const text = this.partial + more;
    const end = text.lastIndexOf("\n");
    if (end < 0) {
      this.partial = text;
      if (this.partial.length > TAIL_MAX_LINE) this.startSkipping();
      return;
    }
    this.partial = text.slice(end + 1);
    const lines = text.slice(0, end).split("\n");
    if (this.partial.length > TAIL_MAX_LINE) this.startSkipping();
    this.fold(lines, out);
  }

  /** The line being held is too long: it is let go, but for its start and its end. */
  private startSkipping(): void {
    this.skipHead = this.partial.slice(0, SKIP_HEAD);
    this.skipTail = this.partial.slice(-SKIP_TAIL);
    this.partial = "";
    this.skipping = true;
  }

  /** A line too long to hold ended: it says nothing to show, but where it hangs matters to the watch for prompts taken back. */
  private skipped(out: TranscriptUpdate[]): void {
    const entry = oversizedEntry(this.skipHead, this.skipTail);
    // (a line whose place cannot be told may be anything under a prompt: what waits is let go rather than taken back wrongly)
    if (entry === "unknown") this.rewinds.reset();
    else this.see(entry, out, undefined);
    this.skipHead = "";
    this.skipTail = "";
  }
}
