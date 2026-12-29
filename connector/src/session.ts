// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * One remote session: an adapter process, the ACP session inside it, and every
 * rule the machine's owner put on it.
 *
 * Three guards live here and fail closed:
 *  - the working directory must be inside the agent's roots (checked by the caller before this runs);
 *  - the session is forced into the agent's ask mode and the mode is READ BACK from the adapter before any
 *    prompt runs. A user's own settings can start an adapter in a mode that never asks (bypass, full access),
 *    in which case it would not send a single permission request. A mode the adapter does not confirm, or a
 *    warning that its permission callback will not be invoked, closes the session instead of opening it;
 *  - a permission answer must be one of the options the adapter offered.
 *
 * The owner can opt an agent out of per-step approval (`approval = "never"`, or `allow_unsafe_modes`). Then the
 * unsafe modes may be used and an adapter's "will not ask" warning is accepted (audited) instead of closing the
 * session. Without that opt-in every one of these guards stays as it was. Whichever way a session runs, every
 * event that names its mode also says whether it is `unattended`, so a phone always shows it.
 */
import path from "node:path";
import { isPersonPrompt, TranscriptTail, isIdleStatus, unwrapPasted, waitSeconds, type AttachSupport, type TranscriptUpdate } from "./attach.js";
import type { Audit } from "./audit.js";
import { ECHO_WAIT_MS, TerminalInput, TerminalInputUnseen, TerminalNotSubmitted, actsAsCommand, cleanInput, tmuxRunner, type PaneRef, type Readiness } from "./terminal-input.js";
import { createHash } from "node:crypto";
import { AdapterProcess, AuthenticateFailed, isAuthRequiredError, type AcpParams, type AdapterHooks } from "./adapter.js";
import type { ChildRegistry } from "./children.js";
import type { AgentConfig, ConnectorConfig } from "./config.js";
import { claudeSessionMeta } from "./claude-mode.js";
import { hintFor, withHint } from "./hints.js";
import {
  PermissionBook, boundedInput, matchAutoAllow, normalizeOptions, type OfferedOption, type ParkPolicy,
} from "./permissions.js";
import { dropSessionFiles } from "./prompt-files.js";
import { PERMISSION_PARK_MAX_MS, REMOTE_EVENT_PERMISSION_PARKED } from "./protocol.js";
import { redactDeep } from "./redact.js";
import type { SessionStore } from "./session-store.js";
import { errMessage, isObject, sleep, truncateBytes, verdictOf, type Logger, type MayRun } from "./util.js";

/** `after`: the event is written (and posted) only once that has settled, e.g. the record it depends on is on disk. */
/** `at`: when it happened, ms since the epoch (a transcript entry's own time); absent, when it is emitted. */
export type Emit = (sessionId: string, type: string, data: Record<string, unknown>, after?: Promise<unknown>, at?: number) => void;

export interface SessionTiming {
  /** A session with no activity for this long loses its adapter process (the session itself stays and resumes on demand). */
  idleMs: number;
  /** A permission request nobody answers is answered `cancelled` after this long (unless its turn parks it: then it is said parked). */
  permissionTtlMs: number;
  /** A parked permission request (`prompt.park_permissions`) is answered `cancelled` this long after it was asked; PERMISSION_PARK_MAX_MS when absent. */
  permissionParkMaxMs?: number;
  /** How long to wait for an adapter to confirm a mode change by notification when it has no other way to be asked. */
  modeConfirmMs: number;
  /** An attach session reads the registry this often while its own agent is starting or running a turn, to see a terminal that opens the conversation meanwhile. */
  twinWatchMs: number;
  /** A read-only session (a conversation open in a terminal) reads its transcript for new lines this often. */
  spectateMs: number;
  /** ... and looks this often whether the terminal still has it open; once it has not, the read-only session ends. */
  spectateCheckMs: number;
  /** One look at a session's folder or root may take this long before it is `root_unavailable` (a stalled network mount). */
  rootCheckMs: number;
  /** How long a new session waits for an adapter that reports its sign-in to say which one it is. */
  authWaitMs: number;
  /** How long a takeover waits for the terminal it ended to exit (the transcript's quiet, `recentWriteMs`, is waited on top). */
  takeoverWaitMs: number;
  /**
   * A message for a terminal whose process cannot be told to hold the conversation still (its Claude Code says nothing of it), or
   * whose box holds someone's half-typed text, or whose screen is scrolled back, waits this long, then is refused
   * (`terminal_state_unknown`, `terminal_busy`). Whether that Claude Code is busy is never waited on, nor a question on its screen
   * (one in the pane it types into is waited out however long it is up, even while the question hides what proves a process whose
   * registry row is torn; one on a process nothing else proves is told, and waits this long).
   */
  terminalWaitMs: number;
  /** A message typed into a terminal must show up in its transcript within this long, or its turn ends `terminal_input_unconfirmed`. */
  terminalEchoMs: number;
  /** A typed message's turn also ends once the terminal has said it is idle for this long (a turn stopped with Esc writes no end). */
  terminalIdleMs: number;
  /**
   * A terminal whose Claude Code says it is idle but whose screen is not its input box (a screen this connector cannot read:
   * another program, a layout it does not know) is read again for this long, then the message is refused (`terminal_screen_unknown`)
   * instead of waiting `terminalWaitMs`. A Claude Code that says it is working or waiting, or whose word cannot be read, keeps that wait.
   */
  terminalScreenWaitMs: number;
  /**
   * How long a message pasted into a terminal's box may take to show there before it is given up (`terminal_input_unseen`): a busy
   * Claude Code draws a paste late. The phone is told it waits after ECHO_SLOW_MS (terminal-input.ts).
   */
  terminalShowMs: number;
  /**
   * A turn the agent takes by itself ({@link agentTurn}) ends once nothing has come from it for this long, when its agent says
   * nothing that ends it; `agentTurnToolQuietMs` instead while a tool call of it is still running.
   */
  agentTurnQuietMs: number;
  agentTurnToolQuietMs: number;
}

/**
 * How often a conversation open in a terminal has its transcript read for new lines: what the agent does there reaches the phone
 * within this (a read is one stat of the file when nothing was written, and only what is new otherwise).
 */
export const SPECTATE_MS = 250;

/**
 * When a transcript entry happened, for its event: the time Claude Code wrote on it, unless it has none or one that is later than
 * now (a clock that moved back): then the event is dated when it is sent, as every other event is.
 */
export function entryTime(at: number | undefined, now = Date.now()): number | undefined {
  return at !== undefined && Number.isFinite(at) && at > 0 && at <= now ? at : undefined;
}

export const DEFAULT_SESSION_TIMING: SessionTiming = {
  idleMs: 30 * 60_000, permissionTtlMs: 10 * 60_000, modeConfirmMs: 3_000, twinWatchMs: 1_000, spectateMs: SPECTATE_MS, spectateCheckMs: 5_000,
  rootCheckMs: 10_000, authWaitMs: 3_000, takeoverWaitMs: 15_000, terminalWaitMs: 10 * 60_000, terminalEchoMs: 20_000, terminalIdleMs: 5_000, terminalScreenWaitMs: 30_000,
  terminalShowMs: ECHO_WAIT_MS, agentTurnQuietMs: 2 * 60_000, agentTurnToolQuietMs: 30 * 60_000,
};

/**
 * The updates that make a turn the agent takes by itself (no prompt running): what it says, thinks or runs. The same updates Claw
 * reads as a turn under way when they come after the last `turn_end` (devenv-tools.ts `readSession`).
 */
const AGENT_TURN_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan", "user_message_chunk"]);

/**
 * Why a command to a read-only session is refused: the conversation is open in a terminal, and a second writer would fork
 * its transcript. The session shows what the terminal does and takes no input.
 */
export const READ_ONLY_REASON = "read_only_live_session";
/** Why a mode change or a decision for a conversation that is typed into in its terminal is refused: the terminal owns those. */
export const TERMINAL_OWNS_REASON = "terminal_session";
/** Why a `cancel` sent no Esc though a message submitted to the terminal is still to be handled there: the turn is not the phone's. */
export const NOT_INTERRUPTED_REASON = "terminal_not_interrupted";
/** How long a `cancel` waits for the transcript to show a message just submitted, or the mark of the turn it stopped. */
const STOP_MARK_MS = 2_000;
/** What a terminal that typed messages wait for is doing, as the queue notice says it. */
const WAIT_WHY: Record<Exclude<Readiness, { ready: true }>["why"] | "other" | "unknown", string> = {
  typing: "terminal_typing", screen: "terminal_screen", copy_mode: "terminal_scrolled", gone: "terminal_gone", dialog: "terminal_dialog", other: "terminal_switched",
  unknown: "terminal_state_unknown",
};

export interface SessionEnv {
  config: ConnectorConfig;
  audit: Audit;
  registry: ChildRegistry;
  emit: Emit;
  store: SessionStore;
  /** The takeover support of each attach agent, by agent id. */
  attach: ReadonlyMap<string, AttachSupport>;
  timing: SessionTiming;
  logDir: string;
  /** Where the files a prompt carries are saved (`prompt-files.ts`); absent, a prompt's files are not taken. */
  uploadDir?: string;
  version: string;
  log: Logger;
}

export interface ModeInfo { id: string; name?: string; description?: string }

/** A message for the terminal that was not typed yet. */
interface QueuedTyping {
  text: string; cmdId: string | null; cmdSeq: number | null; started: () => void; mayRun?: MayRun;
  /**
   * The reason the phone was last given for its wait, or `terminal_working` when it was sent behind another of the phone's the
   * terminal did not have yet (a chat says so by itself): once the terminal has it, the phone is told ({@link Session.tellThere}).
   */
  waits?: string;
}

/** A message typed (or being typed) into the terminal, until its `turn_end` has gone. */
interface TerminalTurn {
  cmdId: string | null; cmdSeq: number | null; text: string; sentAt: number; seen: boolean; idleSince: number | null;
  /** When its record was made. */
  startedAt: string;
  /** It is recorded (submitted or queued), or ended: the next message is typed. */
  done: () => void;
  /** How it ended, once it has: said when every message sent before it has been ({@link Session.flushTerminalTurns}). */
  end?: { stopReason: string; error?: string };
  /** It never ran and was refused by name at once: what that refusal says besides its reason, said by its end too. */
  refused?: Record<string, unknown>;
  /** A phone's own turn was running when its Enter went: the turn that takes it in from Claude Code's queue is the phone's too. */
  behindOwn?: boolean;
  /** Claude Code took it into a turn already running: its words are not the prompt that turn started with. */
  absorbed?: boolean;
  /** It went into the turn of an earlier message of the phone's: its end says `folded`, as the reply is that message's. */
  folded?: boolean;
  /** A `cancel` pressed Esc on its turn: however its end then shows (the note, an idle terminal), it ends as `cancelled`. */
  halting?: boolean;
  /** Claude Code queued it (it was submitted while a turn ran): it is taken in at that turn's next step, or once the turn ends. */
  queued?: boolean;
  /** Its place in the order everything was queued in, the prompts of the person at the terminal included. */
  queuedNo?: number;
  /** The keys are being typed, Enter not yet gone (a question on the screen may hold it): the echo is not waited for yet. */
  typing?: boolean;
  /** Its text went into the box: only from then on can the transcript show it (the same words before are someone else's). */
  pasted?: boolean;
  /** An Enter went to the box after its text: from then on the next prompt the terminal records is taken as this message's. */
  entered?: boolean;
  /** A prompt the terminal recorded after the Enter in words that do not match: taken as this message's if none matches in time. */
  candidate?: boolean;
  /** How the turn of that prompt ended, when it ended before the prompt was taken as this message's. */
  candidateEnd?: "end_turn" | "cancelled";
  /**
   * Taken as this message's without its words matching what was typed (a prompt the terminal recorded after the Enter, and none that
   * matched by the echo wait's end): its turn is followed and ends as any other, said `input_unconfirmed` on its end, never as a failure.
   */
  uncertain?: boolean;
  /**
   * The turn it is in is the phone's, to stop with Esc: it was submitted straight at an idle prompt, or it went through Claude
   * Code's queue behind a turn of the phone's own with nothing of the person's queued. Any other that went through the queue
   * is not told apart from the person's for certain, and is left alone.
   */
  own?: boolean;
  /** The keys are going (or went) to the terminal: from here on it is the terminal's turn, which a withdraw leaves alone. */
  keys?: boolean;
  /** Counts its prompt as handled (idempotent): a withdraw that takes the turn back before its keys go calls it itself. */
  started?: () => void;
  /**
   * What the phone was told of the message waiting for the terminal's running turn (`terminal_working`): `slow` (the paste is
   * drawn late), then `held` once the terminal has it. Each is said at most once.
   */
  toldWorking?: "slow" | "held";
  /** Why the phone may believe it is not in the terminal yet ({@link QueuedTyping.waits}). */
  waits?: string;
}

/** A refusal that closes the session, with a stable reason a client can show. */
export class SessionRefusal extends Error {
  /** `waitS`: for `recently_written`, the seconds the transcript still has to be quiet; it travels in the event, for a client to say. */
  constructor(readonly reason: string, message?: string, readonly waitS?: number) { super(message ?? reason); }
}

/** Why a prompt that asks for an answer only is refused: its session types into a terminal, whose turns no one here can hold to that. */
export const ANSWER_ONLY_UNSUPPORTED = "answer_only_unsupported";
/** Why a prompt that asks for an answer only is refused: a turn runs in its session, or prompts wait there. */
export const ANSWER_ONLY_BUSY = "answer_only_busy";

/** Why Claude Code leaves `bypassPermissions` out of its modes, for the log line of a refused session (claude-mode.ts). */
const BYPASS_HINT = ` (Claude Code offers it to root only with IS_SANDBOX set, and never when permissions.disableBypassPermissionsMode is "disable"; "claw-connector doctor" names the fix)`;

const MAX_TOOL_OUTPUT_BYTES = 8 * 1024;
const MAX_QUEUED_PROMPTS = 5;
/** How many of the background tasks a terminal's messages started are kept for a restart: the newest. */
const OWN_TASKS_KEPT = 100;
/** How long after the Esc that stopped a message's turn the box is watched for Claude Code to put the message back. */
const OWN_TAKE_BACK_MS = 3_000;
/** How long a prompt waits for an entry the agent is still writing to the transcript to be complete: 8 × 250 ms. */
const PARTIAL_ENTRY_TRIES = 8;
const PARTIAL_ENTRY_WAIT_MS = 250;
const PERMISSION_WARNING_RE = /canUseTool will not be invoked/i;

export class Session {
  cwd: string;
  acpId: string | null;
  adapter: AdapterProcess | null = null;
  currentMode: string | null = null;
  modes: ModeInfo[] = [];
  closed = false;
  /** The adapter warned that it will not ask for permission and the owner's opt-in accepted that. Per adapter process. */
  private noAskWarning = false;
  /** The phone already knows this session: a mode change is worth an event. */
  private announced: boolean;
  private modeConfigId: string | null = null;
  private targetMode: string;
  private enforcing = false;
  private modeSeen: string[] = [];
  private replaying = false;
  /**
   * An attached session starts in the mode its transcript last had, which is often one that never asks, and the
   * adapter says so on stderr while it sets the session up. That warning describes the mode about to be replaced,
   * so it is set aside until the ask mode is locked and read back; one that comes later closes the session as ever.
   */
  private inheritedWarningOk = false;
  /** The transcript's size when this connector last left it (see {@link preflight}). */
  private transcriptMark: number | null = null;
  /**
   * The program (`entrypoint`) the transcript names for what this connector's own agent wrote in its last turn, so that
   * what the same agent writes on its own between turns is told from a terminal's (see {@link preflight}). Null until
   * the agent has taken a turn, and again when it is discarded.
   */
  private ownWriter: string | null = null;
  /**
   * The background tasks the agent started (their ids), so that only their notifications count as its own. Of a conversation typed into
   * its terminal: those started in the turns of what was sent from here ({@link noteTask}).
   */
  private ownTasks = new Set<string>();
  /**
   * Another process was seen holding the conversation open while this connector's own agent was running a turn on
   * it. That agent's memory then lacks whatever the process wrote, and the transcript's size cannot say so (see
   * {@link watchTwins}): the agent is discarded before the next prompt. Cleared when an agent is started afresh.
   */
  private twinSeen = false;
  private turnRunning = false;
  /**
   * A turn the agent took by itself, with no prompt of Claw's running: Claude Code answers a command it put in the background once
   * that command finishes, and claude-agent-acp streams that turn as session updates with no prompt whose response would end it. It
   * opens with its first update and ends with a `turn_end` that names no prompt (`cmd_seq: null`, `agent_initiated: true`): at the
   * usage the agent reports at the end of every model turn (a `usage_update` with its cost), else once it has been quiet for
   * `agentTurnQuietMs` (`agentTurnToolQuietMs` while a tool call of it runs; never while a permission request waits), and when a prompt
   * starts or the agent exits. Without it Claw reads the session as working for good, and the seat's queue never goes on.
   * In a conversation typed into its terminal it is read from the transcript instead ({@link noteTask}): it opens with the notification
   * and ends as a typed message's turn does, by the end the transcript records or an idle terminal (`idleSince`).
   */
  private agentTurn: { timer: NodeJS.Timeout | undefined; tools: Set<string>; idleSince: number | null } | null = null;
  /**
   * The connector is going away (stopped, or restarted by its supervisor) and will come back. What this process cannot
   * finish is left recorded for the next run instead of being ended here: the running turn (no `turn_end`), its waiting
   * permission requests (still pending), and the prompts queued behind it (not counted as handled, so Claw delivers them
   * again). See {@link SessionManager.recover}.
   */
  private stopping = false;
  /**
   * Prompts that reached the agent and are not yet counted as handled or dropped ({@link handledOnceRecorded}, and the
   * terminal's equivalent). A stopping connector waits for them ({@link recorded}) before it writes connector.json for the
   * last time: counted after that write, a prompt whose turn is recorded would be both ended by the next run and sent to
   * it again.
   */
  private readonly recording = new Set<Promise<unknown>>();
  private queue: Array<{ text: string; cmdId: string | null; cmdSeq: number | null; started: () => void; mayRun?: MayRun; answerOnly?: boolean; park?: boolean }> = [];
  /**
   * The prompt whose turn runs on the agent now (`cmd_seq`, carried on its permission requests), and whether it parks them
   * (`prompt.park_permissions`): a request of such a turn is not cancelled when its timeout passes, it waits on (permissions.ts `ParkPolicy`).
   */
  private turnNow: { cmdSeq: number | null; park: boolean } | null = null;
  /** The turn running now only answers (`prompt.answer_only`): every permission its agent asks for is refused here, never put to anyone. */
  private answerOnlyTurn = false;
  /**
   * From the start of readying a turn that may only answer to the end of putting the session's mode back: the read-only mode it runs in
   * (`mode`, once switched to; never the session's own, `targetMode`, so a restart meanwhile comes back in the session's mode), and a
   * `set_mode` the user sent meanwhile (`deferred`), which stops that turn and is applied once it ended, never in it. `userPresent`: the
   * user sent a prompt or a mode meanwhile, so the turn gives way (never started, or stopped).
   */
  private answerOnlySpan: { mode: string | null; deferred: { modeId: string; cmdId: string | null } | null; userPresent: boolean } | null = null;
  private launching: Promise<void> | null = null;
  /** Settled once the last agent that went away is gone, with all it had started (see {@link clearDead}). */
  private leaving: Promise<void> = Promise.resolve();
  private idle: NodeJS.Timeout | undefined;
  /**
   * The conversation is open in a terminal: this session only reads its transcript and shows it (see {@link spectate}).
   * No adapter is ever started for it, and every command that would write is refused.
   */
  readOnly = false;
  /**
   * Set when the terminal that has the conversation open is a tmux pane of this user's: then a message sent to the session is
   * typed into that terminal (terminal-input.ts) and the reply is read from the transcript as for a watch. The session is
   * still {@link readOnly} here (no agent is started, nothing else writes), but not to Claw: it takes prompts.
   */
  private terminal: TerminalInput | null = null;
  private terminalQueue: QueuedTyping[] = [];
  /**
   * The messages typed (or being typed) into the terminal whose `turn_end` has not gone yet, in the order they were sent. Each
   * is typed once the one before it is recorded (submitted, or in Claude Code's queue), never after that one's turn ends, so
   * only the last can still be unrecorded. Their ends go out in this order: a chat reads one turn at a time and passes over
   * an end that names a later message.
   */
  private terminalTurns: TerminalTurn[] = [];
  /** A prompt the person at the terminal queued is (or may be) in Claude Code's queue: a turn taken from it may hold theirs. */
  private personQueued = false;
  /** Those prompts, until they come out of the queue; `no`: the place in the order everything was queued in. */
  private personWaiting: { text: string; no: number }[] = [];
  private queuedCount = 0;
  private terminalPumping = false;
  /** The box is being watched for a stopped message Claude Code may put back ({@link watchOwn}): nothing is typed meanwhile. */
  private takingBack: Promise<void> | null = null;
  /** Whether this session recorded once that its terminal's Claude Code version is not one measured for `busy` (it waits as before). */
  private terminalRestoring: Promise<void> | null = null;
  private tail: TranscriptTail | null = null;
  private tailHeld = false;
  /** {@link stopTail} was called: this object follows nothing (any more). */
  unfollowed = false;
  private tailTimer: NodeJS.Timeout | undefined;
  private lastTerminalCheck = 0;
  private checkingTerminal = false;
  private readonly book: PermissionBook;

  constructor(readonly id: string, readonly agent: AgentConfig, cwd: string, private readonly env: SessionEnv, acpId: string | null = null, mode: string | null = null) {
    this.cwd = cwd;
    this.acpId = acpId;
    this.announced = acpId !== null;
    this.targetMode = mode ?? agent.askMode;
    // The policy is read again after a restart: a mode the owner no longer allows is not brought back.
    if (!agent.safeModes.includes(this.targetMode) && !agent.allowUnsafeModes && this.targetMode !== agent.askMode) {
      this.env.audit.record("mode_reverted", { session_id: id, agent_id: agent.id, from: this.targetMode, to: agent.askMode, reason: "no_longer_allowed" });
      this.targetMode = agent.askMode;
    }
    this.book = new PermissionBook(env.timing.permissionTtlMs, (actionId, by) => {
      this.env.audit.record("permission_expired", { session_id: this.id, action_id: actionId, by });
      this.emit("permission_resolved", { actionId, optionId: null, outcome: "cancelled", by });
    });
  }

  // --- helpers -----------------------------------------------------------------

  private emit(type: string, data: Record<string, unknown>, after?: Promise<unknown>, at?: number): void {
    this.env.emit(this.id, type, data, after, at);
  }

  private audit(kind: string, detail: Record<string, unknown> = {}): void {
    this.env.audit.record(kind, { session_id: this.id, agent_id: this.agent.id, ...detail });
  }

  private touch(): void {
    clearTimeout(this.idle);
    if (this.closed) return;
    this.idle = setTimeout(() => void this.recycle(), this.env.timing.idleMs);
    this.idle.unref?.();
  }

  get pendingCount(): number { return this.book.size; }
  get busy(): boolean {
    return this.turnRunning || this.queue.length > 0 || this.book.size > 0 || this.terminalTurns.length > 0 || this.terminalQueue.length > 0
      || this.agentTurn !== null;
  }

  /**
   * Whether its chat shows what the conversation does now: it is open (on record since `session_started`, so no attach that may
   * still be refused), and one that watches a terminal does read what the terminal writes (not paused or stopped).
   */
  get showing(): boolean {
    return !this.closed && !(this.readOnly && this.tail === null) && this.env.store.get(this.id)?.status === "active";
  }

  /** Whether what is sent to this session is typed into the terminal that has it open. */
  get typesIntoTerminal(): boolean { return this.terminal !== null; }

  /** Whether `mode` may be selected from a phone. */
  modeAllowed(mode: string): boolean {
    return this.agent.safeModes.includes(mode) || (this.agent.allowUnsafeModes && (this.modes.length === 0 || this.modes.some((m) => m.id === mode)));
  }

  /** Whether this session runs without asking before every write and command: its mode is not a safe one, or its adapter said it will not ask. */
  get unattended(): boolean {
    return this.noAskWarning || (this.currentMode !== null && !this.agent.askingModes.includes(this.currentMode));
  }

  private shownModes(): Array<ModeInfo & { unattended: boolean }> {
    return this.modes.filter((m) => this.modeAllowed(m.id)).map((m) => ({ ...m, unattended: !this.agent.askingModes.includes(m.id), ...(this.agent.readOnlyModes.includes(m.id) ? { read_only: true } : {}) }));
  }

  // --- starting ----------------------------------------------------------------

  /** `session.new`: start the adapter, create the ACP session, lock the mode. A refusal closes the session with a reason. */
  async create(requestedMode: string | null): Promise<void> {
    if (requestedMode && !this.agent.safeModes.includes(requestedMode) && !this.agent.allowUnsafeModes) {
      return this.refuse(new SessionRefusal("mode_not_allowed", `mode ${requestedMode} needs approval = "never" for this agent (or allow_unsafe_modes) on this machine`));
    }
    if (requestedMode) this.targetMode = requestedMode;
    try {
      await this.launch("new");
    } catch (e) {
      return this.refuse(e);
    }
    if (this.closed) return;
    // `unused`: a new conversation of this connector's own making that no message has reached yet (see neverPrompted).
    this.env.store.put(this.id, { agent_id: this.agent.id, acp_session_id: this.acpId, cwd: this.cwd, status: "active", mode: this.currentMode, created_at: new Date().toISOString(), unused: true });
    this.audit("session_started", { cwd: this.cwd, mode: this.currentMode, unattended: this.unattended, acp_session_id: this.acpId });
    this.emit("session_started", { acp_session_id: this.acpId, agent_id: this.agent.id, kind: this.agent.kind, cwd: this.cwd, modes: this.shownModes(), currentMode: this.currentMode, unattended: this.unattended }, this.env.store.written());
    this.announced = true;
    this.touch();
  }

  /**
   * `session.new` that names a session which already exists: resume it in the ask mode. The twin check runs inside
   * the launch (so it also runs again whenever a recycled adapter comes back), and a refusal closes the session.
   */
  async attach(requestedMode: string | null, title: string, takeover = false): Promise<void> {
    if (requestedMode && !this.agent.safeModes.includes(requestedMode) && !this.agent.allowUnsafeModes) {
      return this.refuse(new SessionRefusal("mode_not_allowed", `mode ${requestedMode} needs approval = "never" for this agent (or allow_unsafe_modes) on this machine`));
    }
    // A conversation a terminal has open now is not taken over: it is watched, read-only, for as long as the terminal has
    // it. Unless the person confirmed a takeover: then the terminal's process is ended first (`AttachSupport.endHolders`).
    const support = this.env.attach.get(this.agent.id);
    let tookOver = false;
    if (support && this.acpId) {
      const verdict = await support.check(this.acpId, { transcript: false });
      if (!verdict.ok && verdict.reason === "session_live") {
        if (!takeover) return this.spectate(support, title, verdict.detail, await support.terminalPane(this.acpId));
        const ended = await support.endHolders(this.acpId, { waitMs: this.env.timing.takeoverWaitMs });
        if (!ended.ok) {
          this.audit("takeover_refused", { reason: ended.reason, detail: ended.detail.slice(0, 300) });
          return this.refuse(new SessionRefusal(ended.reason, ended.detail, ended.reason === "recently_written" ? waitSeconds(ended.waitMs) : undefined));
        }
        this.audit("terminal_ended", { acp_session_id: this.acpId, pids: ended.ended, detail: verdict.detail.slice(0, 300) });
        tookOver = true;
      }
    }
    if (requestedMode) this.targetMode = requestedMode;
    try {
      await this.launch("resume");
    } catch (e) {
      return this.refuse(e);
    }
    if (this.closed) return;
    this.env.store.put(this.id, { agent_id: this.agent.id, acp_session_id: this.acpId, cwd: this.cwd, status: "active", mode: this.currentMode, created_at: new Date().toISOString() });
    this.audit("session_attached", { cwd: this.cwd, mode: this.currentMode, unattended: this.unattended, acp_session_id: this.acpId });
    this.emit("session_started", { acp_session_id: this.acpId, agent_id: this.agent.id, kind: this.agent.kind, cwd: this.cwd, title, attached: true, ...(tookOver ? { took_over: true } : {}), modes: this.shownModes(), currentMode: this.currentMode, unattended: this.unattended }, this.env.store.written());
    this.touch();
  }

  // --- read-only: a conversation open in a terminal ------------------------------------

  /**
   * Show a conversation that a terminal has open without taking it over. Nothing is started: the transcript the terminal
   * writes is read from its end (`TranscriptTail`, read-only) and each new line goes out as the update an adapter would
   * have sent, scrubbed like every other event, marked `read_only`. What was there just before is sent first, marked
   * `replay`. Prompts, mode changes and decisions are refused (`read_only_live_session`) and never reach anything that
   * could write to the transcript. When the terminal no longer has the conversation open the session ends
   * (`terminal_closed`): taking it over then is a new session, through the full check.
   */
  private async spectate(support: AttachSupport, title: string, detail: string, pane: { ok: true; pane: PaneRef } | { ok: false; why: string }): Promise<void> {
    this.readOnly = true;
    if (pane.ok) this.terminal = new TerminalInput(pane.pane, tmuxRunner(this.agent.attach?.tmux ?? "tmux", pane.pane.socket), this.env.timing.terminalShowMs);
    // The terminal's permission mode now, as its footer names it (null when the screen does not say): the chat tells the person
    // when a message from the phone will run without asking (`MODES_THAT_DO_NOT_ASK`).
    let terminalMode: string | null = null;
    if (this.terminal) { try { const r = await this.terminal.readiness(); terminalMode = r.ready ? r.mode : null; } catch { /* unread */ } }
    if (this.closed) return;
    // Stopped or paused while this was looked up: the chat is recorded and said to be open, and nothing of the terminal is read
    // (`SessionManager.attachNew` has it followed later).
    if (!this.unfollowed) this.tail = new TranscriptTail(() => (this.acpId ? support.transcriptPath(this.acpId) : null));
    const backlog = this.tail?.backlog() ?? [];
    this.env.store.put(this.id, {
      agent_id: this.agent.id, acp_session_id: this.acpId, cwd: this.cwd, status: "active", mode: null, read_only: true,
      ...(pane.ok ? { terminal_input: true } : {}), created_at: new Date().toISOString(),
    });
    if (pane.ok) {
      this.audit("session_terminal_input", { cwd: this.cwd, acp_session_id: this.acpId, pid: pane.pane.pid, pane: pane.pane.pane, terminal_mode: terminalMode, detail: detail.slice(0, 300) });
      // Not read-only: what is sent is typed into the terminal. The terminal keeps its own mode; it is not the phone's to set.
      // (a process whose registry row cannot be read is known to hold the conversation only while its screen shows the box: said, so
      // the chat can say once that a restart of it makes it known again)
      const unreadable = support.rowUnreadable(pane.pane.pid);
      this.emit("session_started", {
        acp_session_id: this.acpId, agent_id: this.agent.id, kind: this.agent.kind, cwd: this.cwd, title, attached: true,
        live_terminal: true, input: "terminal", modes: [], currentMode: null, terminal_mode: terminalMode,
        ...(unreadable ? { registry_row_unreadable: true } : {}),
      });
    } else {
      this.audit("session_spectating", { cwd: this.cwd, acp_session_id: this.acpId, detail: detail.slice(0, 300), why_not_typed: pane.why.slice(0, 300) });
      this.emit("session_started", {
        acp_session_id: this.acpId, agent_id: this.agent.id, kind: this.agent.kind, cwd: this.cwd, title, attached: true,
        read_only: true, read_only_reason: "session_live", read_only_why: pane.why.slice(0, 200), modes: [], currentMode: null, unattended: false,
      });
    }
    this.announced = true;
    for (const u of backlog) this.emitTranscript(u, true);
    if (this.tail) this.followTail(support);
  }

  /**
   * After a restart: a session that was read-only is again, from where the last run stopped reading the transcript when it said so
   * ({@link shutdown}; used once), else from the transcript's end (what was sent before is not sent twice).
   */
  restoreSpectate(typed = false): void {
    this.readOnly = true;
    const support = this.env.attach.get(this.agent.id);
    if (!support) return;
    // One that typed into its terminal does again, once the pane is proven again; until then (or if it cannot be) a message is refused.
    if (typed && this.acpId) {
      this.terminalRestoring = support.terminalPane(this.acpId).then((pane) => {
        if (pane.ok && !this.closed) this.terminal = new TerminalInput(pane.pane, tmuxRunner(this.agent.attach?.tmux ?? "tmux", pane.pane.socket), this.env.timing.terminalShowMs);
        else if (!pane.ok) this.audit("terminal_input_lost", { why: pane.why.slice(0, 300) });
      }).finally(() => { this.terminalRestoring = null; });
      for (const id of this.env.store.get(this.id)?.own_tasks ?? []) this.ownTasks.add(id);
    }
    if (this.unfollowed) return;
    this.tail = new TranscriptTail(() => (this.acpId ? support.transcriptPath(this.acpId) : null));
    const mark = this.env.store.get(this.id)?.tail;
    this.tail.fromEnd(mark);
    if (!mark) { this.followTail(support); return; }
    // Used once: nothing is read from the mark on before the disk has it that the mark was taken, so a connector killed meanwhile never
    // leaves both it and what was read, and the next run does not tell that again. If the disk refuses it, the watch starts from the end.
    this.tailHeld = true;
    this.env.store.patch(this.id, { tail: undefined });
    void this.env.store.recordsWritten().then((taken) => {
      if (!this.tail) return;   // stopped or closed meanwhile (a stop recorded the same place again)
      if (!taken) this.tail.fromEnd();
      this.tailHeld = false;
      this.followTail(support);
    });
  }

  private followTail(support: AttachSupport): void {
    this.lastTerminalCheck = Date.now();
    const tick = () => {
      if (this.closed || !this.tail) return;
      for (const u of this.tail.poll()) this.emitTranscript(u, false);
      this.watchTerminalTurn(support);
      if (!this.checkingTerminal && Date.now() - this.lastTerminalCheck >= this.env.timing.spectateCheckMs) void this.checkTerminal(support);
    };
    this.tailTimer = setInterval(tick, this.env.timing.spectateMs);
    this.tailTimer.unref?.();
  }

  /** Is the conversation still open somewhere else? The cheap look first; only a look that finds nothing asks every source. */
  private async checkTerminal(support: AttachSupport): Promise<void> {
    if (!this.acpId) return;
    this.checkingTerminal = true;
    try {
      this.lastTerminalCheck = Date.now();
      if (support.peek(this.acpId, null)?.twin) return;
      const verdict = await support.check(this.acpId, { transcript: false });
      // Only a clear "nobody has it" ends the watch: a check that could not be made is not one. (Stopping: nothing is read any more, so the
      // next run ends it, once it has told what the terminal wrote last.)
      if (verdict.ok && !this.closed && !this.stopping) {
        for (const u of this.tail?.poll() ?? []) this.emitTranscript(u, false);
        await this.close("terminal_closed");
      }
    } finally {
      this.checkingTerminal = false;
    }
  }

  private emitTranscript(u: TranscriptUpdate, replay: boolean): void {
    const open = replay ? [] : this.terminalTurns.filter((t) => !t.end);
    if (u.type === "task_started" || u.type === "task_notified") {
      if (!replay) this.noteTask(u, open.some((t) => t.seen));
      return;
    }
    if (u.type === "turn_done" || u.type === "turn_interrupted") {
      const how = u.type === "turn_done" ? "end_turn" : "cancelled";
      // (every message that turn took in ends with it; one still in Claude Code's queue does not)
      for (const t of open) {
        if (t.seen) this.endTerminalTurn(t, how);
        // (the turn of a prompt kept in mind ended before the echo wait did: if that prompt is taken as the message's, so is this end)
        else if (t.candidate) t.candidateEnd = how;
      }
      this.endAgentTurn("result", { stopReason: how });
      return;
    }
    // What Claude Code did with a message submitted while a turn ran: queued it (taken: the echo), took it into that turn (its start
    // here), or handed the queue back to the terminal's box (withdrawn there). Never sent on: the phone sees the turn's own lines.
    // Messages with the same words are matched in the order they were sent.
    if (u.type === "queued" || u.type === "queued_taken" || u.type === "queue_withdrawn") {
      const said = String(u.update.text ?? "");
      if (u.type === "queued") {
        const t = open.find((t) => t.pasted && !t.seen && !t.queued && echoOf(said, t.text));
        if (t) {
          t.queued = true;
          t.queuedNo = ++this.queuedCount;
          this.tellThere(t, "terminal_working");
          t.done();
        } else if (isPersonPrompt({}, said)) {
          // (one queued before the chat attached is ahead of the chat's as well, as far back as the backlog read then goes)
          this.personWaiting.push({ text: said, no: ++this.queuedCount });
          if (!replay) this.personQueued = true;
        }
      } else if (u.type === "queued_taken") {
        const t = open.find((t) => t.pasted && !t.seen && echoOf(said, t.text));
        if (!this.personsFirst(said, t) && t) this.takeInQueued(t, true);
      } else {
        this.personQueued = false;
        this.personWaiting = [];
        for (const t of open) if (!t.seen && t.queued) this.endTerminalTurn(t, "error", "terminal_input_withdrawn");
      }
      return;
    }
    const prompted = u.type === "user_message_chunk" ? String((u.update.content as { text?: unknown } | undefined)?.text ?? "") : null;
    // (a prompt starts a turn: one Claude Code took by itself that is still open failed, which leaves no end in the transcript)
    if (prompted !== null) this.endAgentTurn("prompt", { stopReason: "end_turn" });
    // (a prompt of the person's with no message of the phone's to be taken for: out of the queue, or typed at a prompt with nothing queued)
    if (prompted !== null && !open.length && !this.personsFirst(prompted, undefined) && isPersonPrompt({}, prompted)) this.personWaiting = [];
    if (prompted !== null && open.length) {
      const said = prompted;
      // The message typed for the phone comes back as the terminal's own prompt: it is that turn's start, not news.
      const echoed = open.find((t) => t.pasted && !t.seen && echoOf(said, t.text));
      const persons = this.personsFirst(said, echoed);
      if (echoed && !persons) {
        if (echoed.queued) return this.takeInQueued(echoed, false);
        this.personWaiting = [];
        this.personQueued = false;   // (submitted straight at a prompt: nothing was waiting in the queue)
        echoed.seen = true;
        echoed.own = true;
        this.tellThere(echoed);
        return echoed.done();
      }
      // (taken already, uncertain, for a prompt that came before it: this one, matching, is the message's after all)
      const late = persons ? undefined : open.find((t) => t.uncertain && echoOf(said, t.text));
      if (late) {
        late.uncertain = false;
        late.own = !late.queued;
        this.audit("terminal_input_confirmed_late", { cmd_id: late.cmdId });
        return;
      }
      // (several queued prompts can come out of Claude Code's queue as one: a queued message is in it, never its own turn)
      const joined = persons ? [] : open.filter((t) => t.pasted && !t.seen && t.queued && wholeLinesOf(said, t.text));
      if (joined.length) {
        for (const t of joined) this.takeInQueued(t, false);
        return;
      }
      // A prompt the terminal records after the Enter in words that do not match (a paste Claude Code recorded in a shape this
      // connector does not know, or the person's own): kept in mind. Should none match by the end of the echo wait, the message is
      // taken as gone in with it (watchTerminalTurn), uncertain, rather than ended as unconfirmed while the terminal answers it; one
      // that matches meanwhile is the message's, whatever came before it. Shown as it was recorded either way (the phone sees what
      // went in). (A message Claude Code holds queued is never given up at the echo wait's end, so this never decides for it.)
      if (!persons) for (const t of open) if (t.entered && !t.seen) t.candidate = true;
    }
    const text = u.type === "agent_message_chunk" ? String((u.update.content as { text?: unknown } | undefined)?.text ?? "") : "";
    if (text && this.env.config.dropMessagePatterns.some((re) => re.test(text))) return;
    const data = limitStrings(redactDeep({ sessionId: this.acpId, update: u.update }) as Record<string, unknown>, MAX_TOOL_OUTPUT_BYTES);
    // (what a retraction tells is not history, whenever it was written: a chat that showed the prompt earlier takes it away; a session typed
    // into is not read-only while its pane is still being proven again after a restart, when what was written in between is sent)
    this.emit(u.type, { ...data, ...(this.terminal || this.terminalRestoring ? {} : { read_only: true }), ...(replay && u.type !== "user_message_retracted" ? { replay: true } : {}) }, undefined, entryTime(u.at));
  }

  /**
   * `said` is a prompt the terminal took: is it one the person there had queued, though it could be `t` by its words? It is when it was
   * queued before `t`, or before the Enter of a `t` that is still being typed. The queue is taken in order (several can come out as the
   * lines of one prompt): that prompt and all before it are out of it.
   */
  private personsFirst(said: string, t: TerminalTurn | undefined): boolean {
    const before = !t ? Infinity : t.queuedNo ?? (t.entered ? 0 : Infinity);
    const i = this.personWaiting.findIndex((p) => p.no < before && echoOf(said, p.text));
    const last = i >= 0 ? i : t ? -1 : this.personWaiting.map((p) => wholeLinesOf(said, p.text)).lastIndexOf(true);
    if (last < 0) return false;
    this.personWaiting.splice(0, last + 1);
    return i >= 0;
  }

  /**
   * A message out of Claude Code's queue: into the running turn (`absorbed`), or as a prompt of the next one (several queued
   * come out together, each as a prompt of its own). Either way an earlier message of the phone's still open in that turn
   * gets the reply (`folded`).
   */
  private takeInQueued(t: TerminalTurn, absorbed: boolean): void {
    // (into a turn Claude Code took by itself: its end is this message's now, said once and with all that turn wrote)
    this.endAgentTurn("prompt", null);
    // (the queue is taken in order: whatever the person had queued before it is out of it as well)
    this.personWaiting = this.personWaiting.filter((p) => t.queuedNo !== undefined && p.no > t.queuedNo);
    t.folded = this.terminalTurns.some((o) => o !== t && !o.end && o.seen);
    t.seen = true;
    t.absorbed = absorbed;
    t.own = t.behindOwn === true && !this.personQueued;
    t.done();
  }

  /**
   * Work put in the background in the terminal, and the turn Claude Code takes by itself when it is notified of it ({@link agentTurn}).
   * Only work started in the turn of a message typed from here (`inTurn`: one runs), or in such a turn of its own, is followed: a turn
   * that answers what the person at the terminal started is theirs, and gets no end, as their own turns get none.
   */
  private noteTask(u: TranscriptUpdate, inTurn: boolean): void {
    if (u.type === "task_started") {
      const task = String(u.update.task);
      if ((!inTurn && !this.agentTurn) || this.ownTasks.has(task)) return;
      this.ownTasks.add(task);
      this.env.store.patch(this.id, { own_tasks: [...this.ownTasks].slice(-OWN_TASKS_KEPT) });
      return;
    }
    // A turn starts here, whatever work it answers: work that is over while a turn runs is taken into that turn and recorded as a queued
    // command (an `attachment`), never as this entry, or waits for its end (measured on 2.1.358). So one still open here failed.
    this.endAgentTurn("prompt", { stopReason: "end_turn" });
    if (inTurn || !(u.update.tasks as string[]).some((id) => this.ownTasks.has(id))) return;
    this.agentTurn = { timer: undefined, tools: new Set(), idleSince: null };
    this.audit("agent_turn_started", { update: u.type });
  }

  // --- typing into the terminal ------------------------------------------------------------

  /**
   * A message for a conversation open in a tmux pane: typed into the terminal at once, one at a time, whatever Claude Code is doing
   * there (a running turn queues it, as one the person at the terminal types; a turn another message of the phone's started too). It waits only while it could not be typed safely: the
   * box holds someone's half-typed text, the screen is scrolled back, or a question or a menu is on it (an Enter there would answer
   * it). While it waits the phone is told once why (`terminal_input_queued`).
   */
  private enqueueTerminal(text: string, cmdId: string | null, cmdSeq: number | null, started: () => void, mayRun?: MayRun): void {
    // (those typed and still waiting behind the first count with those not typed yet)
    if (this.terminalQueue.length + Math.max(0, this.terminalTurns.length - 1) >= MAX_QUEUED_PROMPTS) { this.rejectCommand("prompt", cmdId, "too_many_queued_prompts", cmdSeq); return started(); }
    const behind = this.terminalQueue.length > 0 || this.terminalTurns.some((t) => !t.end && !t.seen && !t.queued);
    this.terminalQueue.push({ text, cmdId, cmdSeq, started, mayRun, ...(behind ? { waits: "terminal_working" } : {}) });
    void this.pumpTerminal();
  }

  private async pumpTerminal(): Promise<void> {
    if (this.terminalPumping) return;
    this.terminalPumping = true;
    try {
      while (this.terminalQueue.length && !this.closed) {
        const next = this.terminalQueue[0]!;
        const refused = (reason: string, detail = "", extra: Record<string, unknown> = {}) => {
          this.terminalQueue.shift();
          next.started();
          this.audit("terminal_input_refused", { reason, detail: detail.slice(0, 300), cmd_id: next.cmdId, ...extra });
          const turn: TerminalTurn = { cmdId: next.cmdId, cmdSeq: next.cmdSeq, text: "", sentAt: Date.now(), startedAt: new Date().toISOString(), seen: false, idleSince: null, done: () => {} };
          this.terminalTurns.push(turn);
          this.refuseTerminalTurn(turn, reason, { error: reason }, extra);
        };
        const text = cleanInput(next.text);
        if (!text.trim()) { refused("empty_prompt"); continue; }
        // `!` or `/` first would run a shell command or a slash command there, not ask the agent: never typed.
        if (actsAsCommand(text)) { refused("terminal_command_refused"); continue; }
        if (this.terminalRestoring) await this.terminalRestoring;
        // (a message just stopped may still come back into the box: it is taken out before anything else is put in)
        if (this.takingBack) await this.takingBack;
        const term = this.terminal;
        if (!term) { refused("terminal_input_unavailable"); continue; }
        let told = "";
        // (what the question on the screen asks, as last told: a new question is told again)
        let toldDialog: string | null = null;
        // (whether the holder was looked at anew since a question went away)
        let reproved = false;
        let ready = false;
        // Typed in any permission mode (the terminal's owner chose it); the mode is recorded with what was typed.
        // Since when the screen has been one this connector cannot read (no input box, and no question it knows), and since when
        // Claude Code has said nothing of the process (it cannot be told that the process still holds this conversation).
        let unreadableSince: number | null = null;
        let heldSince: number | null = null;
        let refusal: string | null = null;
        while (!this.closed && this.terminalQueue[0] === next) {
          // Not whether Claude Code is busy (a running turn queues what is typed): only that the process is still the one on this
          // conversation, and that its screen can take the keys without anything on it answering to them.
          const status = this.holderStatus(term);
          let why: string;
          let dialog: string | null = null;
          // (a question on a screen whose process nothing proves, and whose registry row is not the torn one: bounded)
          let blindDialog = false;
          if (status === "other") { told = WAIT_WHY.other; break; }   // (the terminal is on another conversation now, or gone)
          if (status === null) {
            // Nothing says the process holds this conversation still. A question on its screen hides the box, and with it the name a
            // process whose row cannot be read is proven by (`provenBlindHold`): one on the pane this session types into, in the
            // process proven at the start, is waited out as the question it is, never typed into (nothing is typed while the holder
            // is not proven: `sameHolder` below). Anything else on the screen is still a state this connector cannot tell. Only a
            // process whose row is there but cannot be read has its question waited out however long it is up; one whose row says
            // nothing else of it (no row yet, another pid, no status) is told the question but waits terminalWaitMs, as before.
            const r = await term.readiness();
            if (!r.ready && r.why === "dialog") { why = WAIT_WHY.dialog; dialog = r.dialog; } else why = WAIT_WHY.unknown;
            blindDialog = why === WAIT_WHY.dialog && this.env.attach.get(this.agent.id)?.rowUnreadable(term.ref.pid) !== true;
            // (the question gone: its box shows the conversation's name again, and the proof is made anew at once, not at the next
            // heartbeat's look)
            if (why === WAIT_WHY.dialog) reproved = false;
            else if (told === WAIT_WHY.dialog && !reproved) {
              reproved = true;
              if (await this.env.attach.get(this.agent.id)?.refreshBlind()) continue;
            }
          } else {
            // (`unread`: Claude Code's row for that process cannot be read, but the process is proven to hold this conversation)
            const r = await term.readiness();
            if (r.ready) { ready = true; break; }
            why = WAIT_WHY[r.why];
            if (r.why === "dialog") dialog = r.dialog;
            if (r.why === "gone") { told = why; break; }
          }
          // A typed-in, scrolled-back or questioning terminal is waited for (the phone is told it is queued); one that cannot be read
          // is not, nor one whose process cannot be told to be this conversation's.
          if (why === WAIT_WHY.screen) {
            unreadableSince ??= Date.now();
            if (Date.now() - unreadableSince >= this.env.timing.terminalScreenWaitMs) { refusal = "terminal_screen_unknown"; told = why; break; }
          } else {
            unreadableSince = null;
          }
          // (someone's half-typed text in the box, or a screen scrolled back, held for as long as terminalWaitMs: refused then, as
          // before; a question on the screen is waited out however long it is up, unless nothing proves the process: `blindDialog`)
          if (why === WAIT_WHY.unknown || blindDialog || why === WAIT_WHY.typing || why === WAIT_WHY.copy_mode) {
            heldSince ??= Date.now();
            if (Date.now() - heldSince >= this.env.timing.terminalWaitMs) { refusal = why === WAIT_WHY.unknown || blindDialog ? "terminal_state_unknown" : "terminal_busy"; told = why; break; }
          } else {
            heldSince = null;
          }
          if (why !== told || (why === WAIT_WHY.dialog && dialog !== toldDialog)) {
            told = why;
            toldDialog = dialog;
            next.waits = why;
            this.emit("terminal_input_queued", { reason: why, cmd_id: next.cmdId, cmd_seq: next.cmdSeq, queued: this.terminalQueue.length, ...this.waitDetail(term, why, dialog) });
          }
          await sleep(Math.max(200, Math.min(1_000, this.env.timing.spectateMs * 5)));
        }
        if (this.closed || this.terminalQueue[0] !== next) continue;   // closed, or dropped by a cancel
        if (refusal) { refused(refusal, told); continue; }
        if (!ready) { refused(told === WAIT_WHY.gone ? "terminal_gone" : "terminal_switched", told); continue; }
        // Still live (connector.ts `gateFor`: Claw is asked if the connector stalled since the message came): if not, it was
        // reported as refused already and is only dropped here.
        const verdict = next.mayRun ? await verdictOf(next.mayRun) : "run";
        // Stopping: left unhandled, as `shutdown` leaves the queue, so Claw delivers it again to the next run.
        if (verdict === "keep") break;
        if (verdict === "drop") {
          if (this.terminalQueue[0] === next) this.terminalQueue.shift();
          next.started();
          continue;
        }
        if (this.closed || this.terminalQueue[0] !== next) continue;
        // Asked again just before the keys go: the same process, still on this conversation, still idle.
        if (!this.sameHolder(term)) { refused("terminal_switched", "the terminal changed just before typing"); continue; }
        this.terminalQueue.shift();
        const startedAt = new Date().toISOString();
        let done = () => {};
        const recordedThere = new Promise<void>((resolve) => { done = resolve; });
        // (`typing` from the start: until its text went in, no echo is waited for, so a wait below never ends it as unconfirmed)
        const turn: TerminalTurn = { cmdId: next.cmdId, cmdSeq: next.cmdSeq, text, sentAt: Date.now(), startedAt, seen: false, idleSince: null, done, started: next.started, typing: true, waits: next.waits };
        this.terminalTurns.push(turn);
        // Still waiting to be typed, or typed and not ended: not taken back or ended from elsewhere.
        const wanted = () => !turn.end && this.terminalTurns.includes(turn);
        // At most once: the turn is recorded and the prompt counted as handled BEFORE the keys go, so a restart in between
        // ends this turn (`connector_restarted`, SessionManager.recover) instead of Claw delivering it again and the terminal
        // getting it twice. A person's terminal gets a message once or not at all.
        this.recordTerminalTurns();
        this.env.store.patch(this.id, { used_at: startedAt });
        const recorded = await this.tracked(this.env.store.flushed(2_000).then((ok) => { next.started(); return ok; }));
        // Everything asked again after that wait, right before the keys go: a cancel or a close meanwhile, a record that did not
        // reach the disk (a restart could not end this turn), and the terminal itself (someone may have started typing, a menu may
        // be open now). Each ends the turn by name and types nothing.
        const giveUp = (reason: string | null, extra: Record<string, unknown> = {}) => {
          // (A turn taken from here meanwhile, by a withdraw or a cancel, was already answered for by name: not a second time.)
          if (!wanted()) return;
          // (Going away: the record stays, and the next run ends this turn by name.)
          if (reason === null) return this.dropTerminalTurn(turn);
          this.audit("terminal_input_refused", { reason, cmd_id: next.cmdId, ...extra });
          this.refuseTerminalTurn(turn, reason, { error: reason }, extra);
        };
        if (this.closed || this.stopping || !wanted()) { giveUp(null); continue; }
        if (!recorded) { giveUp("terminal_input_failed"); continue; }
        // One whose row cannot be read is proven again here, after every wait above: a `/clear` or `/resume` there meanwhile leaves
        // the old task folder open while the new conversation's empty box shows, so a proof that is not fresh is no proof (codex r1).
        if (this.holderStatus(term) === "unread" && !(await this.env.attach.get(this.agent.id)?.refreshBlind())) {
          giveUp("terminal_busy");
          continue;
        }
        // (the screen read again after that wait: someone typing, a question or a scroll meanwhile is waited out as above, not typed over)
        let again = await term.readiness();
        const screenBy = Date.now() + this.env.timing.terminalScreenWaitMs;
        // (someone typing or a screen scrolled back: as long as before the turn was recorded, then refused by name, terminal_busy)
        const heldBy = Date.now() + this.env.timing.terminalWaitMs;
        let held = false;
        while (!again.ready && again.why !== "gone" && !this.closed && wanted() && this.sameHolder(term)) {
          if (again.why === "screen" && Date.now() >= screenBy) break;
          if ((again.why === "typing" || again.why === "copy_mode") && Date.now() >= heldBy) { held = true; break; }
          await sleep(200);
          again = await term.readiness();
        }
        if (!again.ready && again.why === "gone") { giveUp("terminal_gone"); continue; }
        if (!this.sameHolder(term)) { giveUp("terminal_switched"); continue; }
        if (held && wanted() && !this.closed) { giveUp("terminal_busy"); continue; }
        if (!again.ready && wanted() && !this.closed) { giveUp("terminal_screen_unknown"); continue; }
        if (this.closed || !wanted()) { giveUp(null); continue; }   // (closed, cancelled or withdrawn meanwhile)
        turn.keys = true;
        turn.typing = true;
        try {
          // (a question that shows after the text went in holds the Enter until it is gone; the phone is told why it waits)
          await term.type(text, {
            onDialog: (dialog) => {
              turn.waits = WAIT_WHY.dialog;
              this.emit("terminal_input_queued", { reason: WAIT_WHY.dialog, cmd_id: next.cmdId, cmd_seq: next.cmdSeq, queued: this.terminalQueue.length + 1, ...this.waitDetail(term, WAIT_WHY.dialog, dialog) });
            },
            stillWanted: () => !this.closed && !this.stopping && wanted() && this.sameHolder(term),
            submitted: () => turn.seen || turn.queued === true,
            onPaste: () => { turn.pasted = true; },
            onSubmit: () => {
              turn.entered = true;
              turn.behindOwn = this.terminalTurns.some((t) => t !== turn && !t.end && (t.own === true || t.behindOwn === true));
            },
            // (a busy terminal draws the paste late: the phone is told the message waits there)
            onSlow: () => this.tellSlow(turn),
          });
          turn.typing = false;
          turn.sentAt = Date.now();
        } catch (e) {
          // (taken from here meanwhile, by a cancel or a withdraw, and answered for there: not a second time)
          if (!wanted()) continue;
          // (refused because its Enter did not submit it: its text, still in the box, was taken out there and then, TerminalInput.type)
          if (e instanceof TerminalNotSubmitted && e.takenOut) this.audit("terminal_own_text_cleared", { why: "refused", cmd_id: next.cmdId, length: text.length });
          // (`TerminalNotSubmitted`: typed, but the screen did not let Enter go; no key was sent after the text, which stays in the box,
          // unless the Enters went and did not submit it: then its text, read to be still exactly in the box, was taken out.
          // `TerminalInputUnseen`: the box never showed the paste, however long it was waited for; said by a reason of its own)
          const reason = e instanceof TerminalInputUnseen ? "terminal_input_unseen" : "terminal_input_failed";
          this.audit("terminal_input_refused", { reason, detail: errMessage(e).slice(0, 300), cmd_id: next.cmdId });
          this.refuseTerminalTurn(turn, reason, { error: reason });
          continue;
        }
        // What was typed is the person's own message; the trail keeps its size and a digest, not the words.
        this.audit("terminal_input", {
          acp_session_id: this.acpId, pid: term.ref.pid, pane: term.ref.pane, cmd_id: next.cmdId, terminal_mode: again.ready ? again.mode : null, length: text.length,
          lines: text.split("\n").length, sha256: createHash("sha256").update(text).digest("hex").slice(0, 16),
        });
        // Not until its turn ends: only until the terminal has it (submitted, or queued by Claude Code), then the next is typed.
        if (!turn.seen && !turn.queued) await recordedThere;
      }
    } finally {
      this.terminalPumping = false;
    }
  }

  /**
   * What a queue notice says beside its reason: what the question on the screen asks (`dialog`, {@link dialogSummary}: one short
   * line, paths cut and credentials masked), and that the terminal's process has a registry row that cannot be read
   * (`registry_row_unreadable`: the chat says once that restarting it with `claude --resume` makes it known again).
   */
  private waitDetail(term: TerminalInput, why: string, dialog: string | null): Record<string, unknown> {
    const unreadable = (why === WAIT_WHY.dialog || why === WAIT_WHY.unknown) && this.env.attach.get(this.agent.id)?.rowUnreadable(term.ref.pid) === true;
    return { ...(why === WAIT_WHY.dialog && dialog ? { dialog } : {}), ...(unreadable ? { registry_row_unreadable: true } : {}) };
  }

  /**
   * Whether the terminal's process is still the one proven to hold this conversation (whatever it is doing there): Claude Code's row
   * names it, or it is proven so without one (`unread`).
   */
  private sameHolder(term: TerminalInput): boolean {
    const status = this.holderStatus(term);
    return status !== null && status !== "other";
  }

  /** What Claude Code says the terminal's process is doing with this conversation (see `AttachSupport.holderStatus`). */
  private holderStatus(term: TerminalInput): string | null {
    return this.env.attach.get(this.agent.id)?.holderStatus(term.ref.pid, this.acpId ?? "", term.ref.procStart) ?? null;
  }

  /** Each typed message's turn, from the tick: it must show up in the transcript, and it ends when the terminal says it is idle again. */
  private watchTerminalTurn(support: AttachSupport): void {
    const term = this.terminal;
    if (!term) return;
    // (one Claude Code took by itself that failed: nothing in the transcript says it ended)
    if (this.agentTurn && this.overThere(this.agentTurn, support.holderStatus(term.ref.pid, this.acpId ?? "", term.ref.procStart))) {
      this.endAgentTurn("quiet", { stopReason: "end_turn" });
    }
    for (const turn of this.terminalTurns.filter((t) => !t.end)) {
      const now = Date.now();
      const status = support.holderStatus(term.ref.pid, this.acpId ?? "", term.ref.procStart);
      if (!turn.seen) {
        // (the terminal went on to another conversation, or its process is gone: nothing there will take it in now)
        if (!turn.typing && status === "other") {
          this.endTerminalTurn(turn, "error", "terminal_switched");
          continue;
        }
        // (queued by Claude Code: it waits for the running turn, however long; still being typed: not sent yet)
        if (!turn.queued && !turn.typing && now - turn.sentAt >= this.env.timing.terminalEchoMs) {
          if (!turn.candidate) { this.endTerminalTurn(turn, "error", "terminal_input_unconfirmed"); continue; }
          // (a prompt came after the Enter and none matched: taken as this message's, uncertain; never its own turn to stop with Esc,
          // as it may be the person's)
          turn.seen = true;
          turn.uncertain = true;
          turn.own = false;
          this.tellThere(turn);
          this.audit("terminal_input_uncertain", { cmd_id: turn.cmdId });
          turn.done();
          // (its turn already ended, and nothing else may end it now: a terminal whose state cannot be read waits for that end alone)
          if (turn.candidateEnd) this.endTerminalTurn(turn, turn.candidateEnd);
        }
        continue;
      }
      if (this.overThere(turn, status)) this.endTerminalTurn(turn, "end_turn");
    }
  }

  /** Whether a turn that ran in the terminal is over by what its process says: on another conversation, or idle for `terminalIdleMs`. */
  private overThere(turn: { idleSince: number | null }, status: string | null): boolean {
    if (status === "other") return true;
    // (`unread`: nothing says it is idle; the transcript's own end of the turn, `turn_done`, ends it)
    turn.idleSince = isIdleStatus(status) ? turn.idleSince ?? Date.now() : null;
    return turn.idleSince !== null && Date.now() - turn.idleSince >= this.env.timing.terminalIdleMs;
  }

  /** The busy terminal draws the message's paste late: the phone is told it waits for the turn running there, once. */
  private tellSlow(turn: TerminalTurn): void {
    if (turn.toldWorking) return;
    turn.toldWorking = "slow";
    turn.waits = "terminal_working";
    this.emit("terminal_input_queued", { reason: "terminal_working", cmd_id: turn.cmdId, cmd_seq: turn.cmdSeq, queued: this.terminalQueue.length + 1 });
  }

  /**
   * The terminal has the message (`terminal_input_queued` with `held: "terminal"`), said once and nothing of its wait after it: when
   * Claude Code's queue takes it (taken in at the running turn's next step or once that turn ends; only the terminal can take it
   * back from there), and, for one the phone may believe waits (`waits`), when it went in at the prompt.
   */
  private tellThere(turn: TerminalTurn, reason = turn.waits): void {
    if (reason === undefined || turn.toldWorking === "held") return;
    turn.toldWorking = "held";
    this.emit("terminal_input_queued", { reason, cmd_id: turn.cmdId, cmd_seq: turn.cmdSeq, queued: this.terminalQueue.length + 1, held: "terminal" });
  }

  private endTerminalTurn(turn: TerminalTurn, stopReason: string, error?: string): void {
    if (turn.end) return;
    turn.end = error ? { stopReason, error } : { stopReason: turn.halting ? "cancelled" : stopReason };
    turn.done();
    this.flushTerminalTurns();
  }

  /** A message that never ran is refused by name at once; its `turn_end` waits for the ends of the messages sent before it, as any does. */
  private refuseTerminalTurn(turn: TerminalTurn, reason: string, how: { error?: string } = {}, extra: Record<string, unknown> = {}): void {
    this.rejectCommand("prompt", turn.cmdId, reason, turn.cmdSeq, extra);
    turn.refused = extra;
    turn.end = { stopReason: how.error ? "error" : "cancelled", ...how };
    turn.done();
    this.recordTerminalTurns();
    this.flushTerminalTurns();
  }

  /** A typed message that never ran is taken off without a `turn_end`: a withdraw says so by name, or the next run ends it. */
  private dropTerminalTurn(turn: TerminalTurn): void {
    const i = this.terminalTurns.indexOf(turn);
    if (i < 0) return;
    this.terminalTurns.splice(i, 1);
    this.recordTerminalTurns();
    turn.done();
    this.flushTerminalTurns();
  }

  /** The ends that are due, in the order the messages were sent: one waits for every message before it. */
  private flushTerminalTurns(): void {
    for (let turn = this.terminalTurns[0]; turn?.end; turn = this.terminalTurns[0]) {
      this.terminalTurns.shift();
      this.recordTerminalTurns();
      const uncertain = turn.uncertain ? { input_unconfirmed: true } : {};
      const { stopReason, error } = turn.end;
      const folded = turn.folded ? { folded: true } : {};
      // (its turn had other messages put into it: what the agent wrote before a tool call may be the answer to one of them)
      const whole = !turn.folded && (turn.absorbed || this.terminalTurns.some((t) => t.folded)) ? { whole_reply: true } : {};
      if (!turn.refused) this.audit("terminal_turn_end", { stop_reason: stopReason, ...(error ? { error } : {}), ...uncertain, cmd_id: turn.cmdId });
      this.emit("turn_end", { stopReason, ...(error ? { error } : {}), ...uncertain, ...folded, ...whole, cmd_id: turn.cmdId, cmd_seq: turn.cmdSeq, ...turn.refused });
    }
  }

  /**
   * The typed messages still to be ended, kept so that a restart ends each by name (SessionManager.recover). Not when the
   * connector is going away: the record is left for the next run.
   */
  private recordTerminalTurns(): void {
    if (this.stopping) return;
    const [first, ...also] = this.terminalTurns;
    if (!first) return this.env.store.endTurn(this.id);
    this.env.store.beginTurn({
      session_id: this.id, cmd_id: first.cmdId, cmd_seq: first.cmdSeq, started_at: first.startedAt,
      ...(also.length ? { also: also.map((t) => ({ cmd_id: t.cmdId, cmd_seq: t.cmdSeq })) } : {}),
    });
  }

  /**
   * Watch the box for a message of the phone's own and take it out (only while the box holds exactly that text and no question shows,
   * TerminalInput.takeBack), for OWN_TAKE_BACK_MS right after the Esc that stopped its turn: Claude Code puts a message whose turn was
   * stopped before any answer back into the box. The next message waits for the watch, so a message with the same words is never
   * taken for it. Nothing is looked for after that: the box is the person's.
   */
  private watchOwn(term: TerminalInput, text: string, cmdId: string | null, why: "stopped"): void {
    const watch: Promise<void> = this.takeBackOwn(term, text, cmdId, why).finally(() => {
      if (this.takingBack === watch) this.takingBack = null;
    });
    this.takingBack = watch;
  }

  private async takeBackOwn(term: TerminalInput, text: string, cmdId: string | null, why: string): Promise<void> {
    if (await term.takeBack(text, OWN_TAKE_BACK_MS).catch(() => false)) {
      this.audit("terminal_own_text_cleared", { why, cmd_id: cmdId, length: text.length });
    }
  }

  /** The queued typed messages are dropped: each is refused by name (`cancelled`, or the reason given). */
  private dropTerminalQueue(reason: string): void {
    const q = this.terminalQueue;
    this.terminalQueue = [];
    for (const item of q) { item.started(); this.rejectCommand("prompt", item.cmdId, reason, item.cmdSeq); }
  }

  /** The process is stopping, or paused: the transcript is no longer followed (the session itself stays recorded, read-only). */
  stopTail(): void {
    this.unfollowed = true;
    clearInterval(this.tailTimer);
    this.tailTimer = undefined;
    this.tail = null;
  }

  /** Start (or restart) the adapter and bring the ACP session up in a verified mode. One at a time. */
  private launch(how: "new" | "resume"): Promise<void> {
    this.launching ??= this.guardedLaunch(how).finally(() => { this.launching = null; });
    return this.launching;
  }

  /** For an attach agent, nothing is started until no other process holds the session open. */
  private async guardedLaunch(how: "new" | "resume"): Promise<void> {
    await this.clearDead();
    if (!this.agent.attach) return this.doLaunch(how);
    const support = this.env.attach.get(this.agent.id);
    if (!support) throw new SessionRefusal("attach_unavailable", "this agent has no takeover support");
    if (!this.acpId) throw new SessionRefusal("adapter_cannot_resume", "no session to resume");
    // A conversation that has just ended (a terminal that exited, a `claude -p` that returned) was written to on its way out: the
    // start waits for the rest of that quiet instead of sending the person away; a writer that does not stop is refused.
    const verdict = await support.check(this.acpId, { transcript: true, waitQuiet: true });
    if (!verdict.ok) {
      this.audit("attach_refused", { reason: verdict.reason, detail: verdict.detail.slice(0, 300) });
      throw new SessionRefusal(verdict.reason, verdict.detail, verdict.reason === "recently_written" ? waitSeconds(verdict.waitMs) : undefined);
    }
    if (verdict.waitedMs !== undefined) this.audit("attach_quiet_wait", { waited_ms: verdict.waitedMs });
    // (closed from the chat while the start waited: nothing is started for it)
    if (this.closed) throw new SessionRefusal("session_closed");
    this.inheritedWarningOk = true;
    const watch = this.watchTwins(support, this.acpId);
    try {
      await this.doLaunch(how);
      // The mark is taken first: whatever is written after it, by a terminal that arrives while the look below is made, changes the size.
      this.markTranscript();
      // The check above is one moment, and the agent reads the transcript some seconds after it. A process that opened
      // the conversation since, even one that has already left, wrote what this agent has not read: not a session to keep.
      if (await watch.finish()) {
        await this.dropAdapter();
        const detail = "another process opened the conversation while it was being resumed";
        this.audit("attach_refused", { reason: "session_live", detail });
        throw new SessionRefusal("session_live", detail);
      }
      this.twinSeen = false;
    } finally {
      watch.stop();
      this.inheritedWarningOk = false;
    }
  }

  /**
   * Watch for a second writer while this connector's own agent is working on the conversation (starting, or running a
   * turn). The check before a prompt is a look at one moment, and the transcript's size cannot stand in for it during
   * the work: the agent's own writes and a terminal's are the same kind of bytes, so a terminal that opens the
   * conversation, takes a turn and exits meanwhile would be gone by the next look and its bytes already counted as
   * the agent's. So the registry is read every `twinWatchMs` for as long as the work lasts (a process that has held the
   * conversation open for longer than that is seen), and once more, in full (the command too), when it ends.
   * `finish()` answers whether another process was seen holding the conversation open at any of those moments, or the
   * last look could not be made.
   */
  private watchTwins(support: AttachSupport, ref: string): { finish(): Promise<boolean>; stop(): void } {
    let seen = false;
    // (the agent of this work also once it has died: what it had started can take a moment to go, still in its process group)
    let group = this.adapter?.pid ?? null;
    const own = () => (group = this.adapter?.pid ?? group);
    const look = () => {
      if (seen) return;
      const r = support.peek(ref, own());
      if (r?.twin) { seen = true; this.audit("twin_seen", { pid: r.twin.pid, foreign: r.twin.foreign }); }
    };
    const timer = setInterval(look, this.env.timing.twinWatchMs);
    timer.unref?.();
    const stop = () => clearInterval(timer);
    return {
      stop,
      finish: async () => {
        stop();
        look();
        if (!seen) {
          const v = await support.check(ref, { ownPgid: own(), transcript: false });
          if (!v.ok) { seen = true; this.audit("twin_seen", { reason: v.reason, detail: v.detail.slice(0, 300) }); }
        }
        return seen;
      },
    };
  }

  private async doLaunch(how: "new" | "resume"): Promise<void> {
    // A warning belongs to the adapter process that printed it; a new process says its own.
    this.noAskWarning = false;
    const adapter = await AdapterProcess.start({
      cfg: this.agent, registry: this.env.registry, sessionId: this.id, cwd: this.cwd, hooks: this.hooks(),
      logFile: path.join(this.env.logDir, `adapter-${this.agent.id}.log`), version: this.env.version,
    }).catch((e) => { throw new SessionRefusal("adapter_start_failed", errMessage(e)); });
    // A refusal that came in while the adapter was starting (its own start-up warning) leaves nothing running.
    if (this.closed) { await adapter.kill(); throw new SessionRefusal("session_closed"); }
    this.adapter = adapter;
    this.modeSeen = [];
    try {
      if (how === "new") {
        const res = await this.signedIn(adapter, () => adapter.request("session/new", { cwd: this.cwd, mcpServers: [], ...claudeSessionMeta(this.agent) }));
        if (typeof res.sessionId !== "string") throw new SessionRefusal("adapter_protocol", "session/new returned no session id");
        this.acpId = res.sessionId;
        this.absorb(res);
        await this.refuseSignedOut(adapter);
      } else {
        if (!this.acpId) throw new SessionRefusal("adapter_cannot_resume", "no adapter session to resume");
        const caps = adapter.caps.sessionCapabilities as AcpParams | undefined;
        try {
          if (caps?.resume) {
            // `resume` does not replay the history, and the adapter's own settings apply again: the mode is re-locked below.
            this.absorb(await this.signedIn(adapter, () => adapter.request("session/resume", { sessionId: this.acpId, cwd: this.cwd, mcpServers: [], ...claudeSessionMeta(this.agent) })));
          } else if (adapter.caps.loadSession) {
            this.replaying = true;
            try { this.absorb(await this.signedIn(adapter, () => adapter.requestUnbounded("session/load", { sessionId: this.acpId, cwd: this.cwd, mcpServers: [], ...claudeSessionMeta(this.agent) }))); } finally { this.replaying = false; }
          } else {
            throw new SessionRefusal("adapter_cannot_resume", "the adapter can neither resume nor load a session");
          }
        } catch (e) {
          if (!this.neverPrompted(e)) throw e;
          // Opened and never sent a message: the agent wrote nothing yet (Claude keeps a conversation only from its first
          // message), so there is nothing to resume and nothing to lose. A fresh one takes its place, in the same folder.
          const res = await this.signedIn(adapter, () => adapter.request("session/new", { cwd: this.cwd, mcpServers: [], ...claudeSessionMeta(this.agent) }));
          if (typeof res.sessionId !== "string") throw new SessionRefusal("adapter_protocol", "session/new returned no session id");
          this.audit("session_recreated", { was: this.acpId, now: res.sessionId, why: errMessage(e).slice(0, 200) });
          this.acpId = res.sessionId;
          this.absorb(res);
          this.env.store.patch(this.id, { acp_session_id: this.acpId });
        }
      }
      await this.enforceMode(this.targetMode);
      if (this.closed) throw new SessionRefusal("session_closed");
    } catch (e) {
      await this.dropAdapter();
      throw e instanceof SessionRefusal ? e : mapAdapterError(e);
    }
  }

  /**
   * `open` (a `session/new`), signing the adapter in first when it needs that and can do it by itself: an adapter that
   * answers "Authentication required" and offers an `api-key` method, while its environment holds a key it reads
   * (codex-acp: OPENAI_API_KEY or CODEX_API_KEY), is told to `authenticate` with it and asked once more. Without this a
   * Codex agent set up with only an API key never opened a session. The key itself is never sent: the adapter reads
   * its own environment. (codex-acp then keeps the key in its auth.json, as `codex login --with-api-key` does.)
   */
  private async signedIn(adapter: AdapterProcess, open: () => Promise<AcpParams>): Promise<AcpParams> {
    try {
      return await adapter.openSignedIn({ ...process.env, ...this.agent.env }, open, (method) => this.audit("agent_authenticate", { method }));
    } catch (e) {
      if (e instanceof AuthenticateFailed) throw new SessionRefusal("agent_auth_required", e.message);
      throw e;
    }
  }

  /**
   * An adapter that reports its sign-in (claude-agent-acp) and says there is none: the session would open, say it is
   * ready and fail at its first message with "Authentication required". A new session is refused now instead, with the
   * fix. A session that already exists (resumed after an idle recycle or a restart) is not: its prompts say why and it
   * stays, so it carries on once someone signs in on the machine.
   */
  private async refuseSignedOut(adapter: AdapterProcess): Promise<void> {
    const st = await adapter.waitAuthStatus(this.env.timing.authWaitMs);
    if (st?.kind === "none") throw new SessionRefusal("agent_auth_required", `the agent reports that it is not signed in${st.label ? ` (${st.label})` : ""}`);
  }

  /**
   * The adapter cannot find the conversation to resume, and this session's record says it was started new by this
   * connector and never had a message (`unused`). Any other failure, a used or taken-over session, or a record that does
   * not say (written by an older version), keeps its error.
   */
  private neverPrompted(e: unknown): boolean {
    if (this.agent.attach || e instanceof SessionRefusal) return false;
    // Only a record that says so: one written before this was kept, or a takeover, may well have had messages.
    const rec = this.env.store.get(this.id);
    if (rec?.unused !== true || rec.used_at) return false;
    return /not found|no (?:such )?(?:session|conversation)/i.test(errMessage(e));
  }

  /** Take the modes and the mode config option out of a `session/new|resume|load` answer. */
  private absorb(res: AcpParams): void {
    const modes = res.modes as AcpParams | undefined;
    if (modes && Array.isArray(modes.availableModes)) {
      this.modes = modes.availableModes.filter((m: unknown) => isObject(m) && typeof m.id === "string").map((m: AcpParams) => ({ id: m.id, name: m.name, description: m.description }));
    }
    const opts = res.configOptions;
    if (Array.isArray(opts)) {
      const mode = opts.find((o: unknown) => isObject(o) && o.category === "mode" && typeof o.id === "string");
      if (mode) this.modeConfigId = mode.id as string;
    }
    this.currentMode = typeof modes?.currentModeId === "string" ? modes.currentModeId : this.currentMode;
  }

  // --- the mode lock --------------------------------------------------------------

  /**
   * Put the session in `mode` and read the adapter's own answer back.
   *
   * The read-back is not the answer to `set_mode` (that is empty). It is the
   * adapter reporting its current mode: the mode option's value in the answer to
   * `session/set_config_option`, or, for an adapter with no such option, a mode
   * notification that arrives after the change. If neither confirms `mode`, the
   * session is not opened.
   */
  private async enforceMode(mode: string, temporary = false): Promise<void> {
    const a = this.adapter;
    if (!a || !this.acpId) throw new SessionRefusal("adapter_gone");
    if (this.modes.length && !this.modes.some((m) => m.id === mode)) throw new SessionRefusal("mode_unavailable", `the adapter offers no mode ${mode}${mode === "bypassPermissions" ? BYPASS_HINT : ""}`);
    this.enforcing = true;
    this.modeSeen = [];
    try {
      try {
        await a.request("session/set_mode", { sessionId: this.acpId, modeId: mode });
      } catch (e) {
        throw new SessionRefusal("mode_not_enforced", `set_mode ${mode} failed: ${errMessage(e)}`);
      }
      const confirmed = await this.readBackMode(a, mode);
      if (confirmed === null) throw new SessionRefusal("mode_not_confirmed", `the adapter did not confirm mode ${mode}`);
      if (confirmed !== mode) throw new SessionRefusal("mode_mismatch", `asked for mode ${mode}, the adapter reports ${confirmed}`);
      this.currentMode = confirmed;
      // A mode for one turn only (a turn that may only answer) is never the session's own: not what a relaunch or a restart goes back to.
      if (!temporary) {
        this.targetMode = mode;
        this.env.store.patch(this.id, { mode: confirmed });
      }
    } finally {
      this.enforcing = false;
    }
  }

  private async readBackMode(a: AdapterProcess, mode: string): Promise<string | null> {
    if (this.modeConfigId && this.acpId) {
      // Idempotent: it sets the option to the value just set and answers with every option's current value.
      try {
        const res = await a.request("session/set_config_option", { sessionId: this.acpId, configId: this.modeConfigId, value: mode });
        const opt = Array.isArray(res.configOptions) ? res.configOptions.find((o: AcpParams) => o?.id === this.modeConfigId) : undefined;
        if (opt && typeof opt.currentValue === "string") return opt.currentValue;
      } catch { /* fall through to notifications */ }
    }
    const deadline = Date.now() + this.env.timing.modeConfirmMs;
    // Not past the end of the session or of its adapter (refused meanwhile, or killed by a stop): nothing can confirm a
    // mode then, and a look that went on would end the opening, and the command, long after the run that took it.
    while (Date.now() < deadline && !this.closed && this.adapter === a) {
      const last = this.modeSeen[this.modeSeen.length - 1];
      if (last !== undefined) return last;
      await sleep(25);
    }
    return this.modeSeen[this.modeSeen.length - 1] ?? null;
  }

  /** An adapter reported its mode. A mode this machine does not allow is undone at once. */
  private noteMode(mode: string): void {
    this.modeSeen.push(mode);
    // Checked before anything else, a mode this connector is setting included: a turn that may only answer runs in a read-only mode or
    // not at all.
    if (this.answerOnlyTurn && !this.agent.readOnlyModes.includes(mode)) this.stopAnswerOnly("left_read_only_mode", { from: this.currentMode, to: mode });
    if (this.enforcing) return;
    if (mode === this.currentMode) return;
    const from = this.currentMode;
    this.currentMode = mode;
    if (!this.modeAllowed(mode)) {
      // In the span of a turn that may only answer, back to its read-only mode (and the session's own after the turn).
      const span = this.answerOnlySpan?.mode ?? null;
      this.audit("mode_reverted", { from, to: mode, back_to: span ?? this.agent.askMode });
      this.emit("mode_update", { currentMode: mode, reverted: true, unattended: this.unattended });
      void (span ? this.enforceMode(span, true) : this.enforceMode(this.agent.askMode)).then(
        () => this.emit("mode_update", { currentMode: this.currentMode, unattended: this.unattended }),
        (e) => this.refuse(e),
      );
      return;
    }
    this.emit("mode_update", { currentMode: mode, unattended: this.unattended });
  }

  /** `set_mode`: a user-chosen mode, only from the allowed list, always read back. */
  async setMode(modeId: string, cmdId: string | null): Promise<void> {
    if (this.readOnly) return this.rejectCommand("set_mode", cmdId, this.terminal ? TERMINAL_OWNS_REASON : READ_ONLY_REASON);
    if (!this.modeAllowed(modeId)) return this.rejectCommand("set_mode", cmdId, "mode_not_allowed");
    const span = this.answerOnlySpan;
    if (span) {
      // A turn that may only answer is being readied, run or ended: its mode is this connector's until it is over. The user is here, so
      // that turn is stopped, and the mode they chose is set once it ended (`endAnswerOnly`), never while it runs. The latest choice wins.
      if (span.deferred) this.audit("mode_deferred_replaced", { mode: span.deferred.modeId, cmd_id: span.deferred.cmdId });
      span.deferred = { modeId, cmdId };
      span.userPresent = true;
      this.audit("mode_deferred", { mode: modeId, cmd_id: cmdId });
      this.stopAnswerOnly("set_mode", { to: modeId });
      return;
    }
    return this.setModeNow(modeId, cmdId);
  }

  /** `set_mode` once no turn that may only answer holds the mode: set, read back, else back to the mode the session had. */
  private async setModeNow(modeId: string, cmdId: string | null): Promise<void> {
    if (this.closed) return this.rejectCommand("set_mode", cmdId, "session_closed");
    if (!this.adapter?.alive) await this.ensureAdapter();
    if (!this.modeAllowed(modeId)) return this.rejectCommand("set_mode", cmdId, "mode_not_allowed");
    if (this.modes.length && !this.modes.some((m) => m.id === modeId)) return this.rejectCommand("set_mode", cmdId, "mode_unavailable");
    const previous = this.targetMode;
    try {
      await this.enforceMode(modeId);
      this.audit("mode_set", { mode: modeId, unattended: this.unattended });
      this.emit("mode_update", { currentMode: this.currentMode, unattended: this.unattended });
    } catch (e) {
      // The adapter did not take it: go back to a mode known to ask.
      this.audit("mode_set_failed", { mode: modeId, error: errMessage(e) });
      try { await this.enforceMode(previous); } catch (again) { return this.refuse(again); }
      this.rejectCommand("set_mode", cmdId, e instanceof SessionRefusal ? e.reason : "set_mode_failed");
    }
  }

  // --- adapter callbacks ------------------------------------------------------------

  private hooks(): AdapterHooks {
    return {
      onUpdate: (update, params) => this.onUpdate(update, params),
      onPermission: (params) => this.onPermission(params),
      onExtension: (method, params) => this.onExtension(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      onStderr: (line) => { if (PERMISSION_WARNING_RE.test(line)) this.onUnsafeWarning(line); },
      onExit: (info, adapter) => this.onExit(info, adapter),
    };
  }

  /**
   * The adapter says it will not ask for permission (its own settings start it in a mode that does not, or an allow
   * rule shadows the callback). With the owner's opt-in for this agent that is accepted: audited, and the session says
   * it is unattended. Without it the session is closed, as before.
   */
  private onUnsafeWarning(text: string): void {
    if (this.inheritedWarningOk) return this.audit("permission_callback_warning_inherited", { text: text.slice(0, 300) });
    const accepted = this.agent.allowUnsafeModes;
    this.audit("permission_callback_warning", { text: text.slice(0, 300), accepted });
    if (!accepted) {
      void this.refuse(new SessionRefusal("mode_not_enforced", "the adapter warned that it will not ask for permission"));
      return;
    }
    if (this.noAskWarning) return;
    this.noAskWarning = true;
    if (this.announced && !this.closed) this.emit("mode_update", { currentMode: this.currentMode, unattended: true });
  }

  private onExit(info: { code: number | null; signal: NodeJS.Signals | null }, adapter: AdapterProcess): void {
    // One already replaced (its connection closed first, and it was slow to go): the turn and the cards are its successor's.
    if (this.adapter && this.adapter !== adapter) {
      this.audit("adapter_exited", { code: info.code, signal: info.signal, during_turn: false, replaced: true });
      return;
    }
    this.adapter = null;
    this.leaving = adapter.reaped;
    const hadTurn = this.turnRunning;
    // A turn the agent took by itself ends with it (before the cards close, as a prompt's turn ends with its own error).
    if (this.agentTurn) this.endAgentTurn("adapter_exited", { stopReason: "error", error: "adapter_exited" });
    const cancelled = this.book.cancelAll();
    // Going away: the next run closes these cards (by connector_restart) and knows the turn was waiting on them.
    if (!this.stopping) for (const actionId of cancelled) this.emit("permission_resolved", { actionId, optionId: null, outcome: "cancelled", by: "adapter_exit" });
    if (!this.closed) this.audit("adapter_exited", { code: info.code, signal: info.signal, during_turn: hadTurn });
  }

  private onUpdate(update: AcpParams, params: AcpParams): void {
    this.touch();
    const type = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : null;
    if (!type) return;
    if (type === "current_mode_update" && typeof update.currentModeId === "string") return this.noteMode(update.currentModeId);
    if (type === "config_option_update" && Array.isArray(update.configOptions)) {
      const mode = update.configOptions.find((o: AcpParams) => o?.category === "mode");
      if (mode && typeof mode.currentValue === "string") this.noteMode(mode.currentValue);
      return;
    }
    // A long list of slash commands is of no use to a phone.
    if (type === "available_commands_update") return;
    const text = type === "agent_message_chunk" && isObject(update.content) && typeof update.content.text === "string" ? update.content.text : "";
    if (text) {
      if (PERMISSION_WARNING_RE.test(text)) return this.onUnsafeWarning(text);
      if (this.env.config.dropMessagePatterns.some((re) => re.test(text))) return;
    }
    const data = limitStrings(redactDeep({ sessionId: params.sessionId, update }) as Record<string, unknown>, MAX_TOOL_OUTPUT_BYTES);
    if (this.replaying) {
      // History replayed by `session/load`: kept, marked, so a client does not render it as new.
      if (type === "user_message_chunk" || type === "agent_message_chunk" || type === "agent_thought_chunk" || type === "tool_call") this.emit(type, { ...data, replay: true });
      return;
    }
    const own = !this.turnRunning && !this.readOnly && !this.closed;
    if (own && (this.agentTurn || AGENT_TURN_UPDATES.has(type))) this.agentActivity(update, type);
    this.emit(type, data);
    // The usage the agent reports as a model turn of its own ends (claude-agent-acp: at its result, with what it cost).
    if (own && this.agentTurn && type === "usage_update" && isObject(update.cost)) this.endAgentTurn("result", { stopReason: "end_turn" });
  }

  /** Something of a turn the agent takes by itself: it opens one when none is open, and its quiet is counted from here. */
  private agentActivity(update: AcpParams | null, type: string | null): void {
    if (!this.agentTurn) {
      this.agentTurn = { timer: undefined, tools: new Set(), idleSince: null };
      this.audit("agent_turn_started", { update: type });
    }
    const t = this.agentTurn;
    const toolCallId = update && typeof update.toolCallId === "string" ? update.toolCallId : null;
    if (toolCallId && (type === "tool_call" || type === "tool_call_update")) {
      const status = typeof update!.status === "string" ? update!.status : null;
      if (status === "completed" || status === "failed") t.tools.delete(toolCallId);
      else if (type === "tool_call" || status !== null) t.tools.add(toolCallId);
    }
    clearTimeout(t.timer);
    t.timer = setTimeout(() => this.agentTurnQuiet(t), t.tools.size ? this.env.timing.agentTurnToolQuietMs : this.env.timing.agentTurnQuietMs);
    t.timer.unref?.();
  }

  private agentTurnQuiet(t: NonNullable<Session["agentTurn"]>): void {
    if (this.agentTurn !== t) return;
    // A question of its own waits for the person: the turn goes on until it is answered (or times out).
    if (this.book.size > 0) return this.agentActivity(null, null);
    this.endAgentTurn("quiet", { stopReason: "end_turn" });
  }

  /**
   * The turn the agent took by itself is over: said with a `turn_end` naming no prompt, unless (`data` null) the caller says its end
   * itself (a cancel), a prompt takes it over while a question of it waits, or the connector is going away.
   */
  private endAgentTurn(by: string, data: Record<string, unknown> | null): void {
    const t = this.agentTurn;
    if (!t) return;
    clearTimeout(t.timer);
    this.agentTurn = null;
    this.audit("agent_turn_ended", { by });
    if (data && !this.stopping && !this.closed) this.emit("turn_end", { ...data, cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: by });
  }

  private onNotification(method: string, params: AcpParams): void {
    this.touch();
    // Notifications outside ACP proper (Cursor's todo and task updates): shown, never needed.
    const type = method.replace(/[^A-Za-z0-9._:-]/g, ".").slice(0, 64);
    this.emit(type, limitStrings(redactDeep({ method, params }) as Record<string, unknown>, MAX_TOOL_OUTPUT_BYTES));
  }

  // --- permissions ------------------------------------------------------------------

  private onPermission(params: AcpParams): Promise<AcpParams> {
    this.touch();
    const toolCall = (isObject(params.toolCall) ? params.toolCall : {}) as AcpParams;
    const options = normalizeOptions(params.options);
    if (this.closed || options.length === 0) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    // Asked in a turn the agent took by itself: part of that turn (opened by it when nothing else came first).
    if (!this.turnRunning && !this.readOnly) this.agentActivity(null, "permission");

    if (this.answerOnlyTurn) {
      // A turn asked only to answer: nothing it wants to run or change is let through, not even by the owner's own rules, and nobody
      // is asked. Refused as the agent offers a refusal, else cancelled.
      // (never `reject_always`: that would outlive this turn as a rule of the agent's)
      const reject = options.find((o) => o.kind === "reject_once");
      this.audit("answer_only_denied", { tool: toolCall.title, tool_kind: toolCall.kind, option_id: reject?.optionId ?? null });
      this.emit("permission_auto_denied", { tool: str(toolCall.title, 200), kind: str(toolCall.kind, 64), reason: "answer_only" });
      return Promise.resolve(reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } });
    }
    const rule = matchAutoAllow(this.agent.autoAllow, toolCall, this.cwd);
    const allowOnce = options.find((o) => o.kind === "allow_once");
    if (rule && allowOnce) {
      // Decided here, on this machine, by the owner's own rule; never by anything Claw sent.
      this.audit("auto_allow", { rule: `${rule.kind}:${rule.pathGlob}`, tool: toolCall.title, tool_kind: toolCall.kind, option_id: allowOnce.optionId });
      this.emit("permission_auto_allowed", { tool: str(toolCall.title, 200), kind: str(toolCall.kind, 64), rule: `${rule.kind}:${rule.pathGlob}`, optionId: allowOnce.optionId });
      return Promise.resolve({ outcome: { outcome: "selected", optionId: allowOnce.optionId } });
    }
    return this.askPerson(options, {
      tool: str(toolCall.title, 200), kind: str(toolCall.kind, 64), input: boundedInput(toolCall.rawInput), toolCallId: str(toolCall.toolCallId, 128),
    }, (optionId) => (optionId === null ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId } }), true);
  }

  /** Put a question on the phone and wait for the answer, a cancel or the timeout. `shape` turns the answer into what the adapter expects. */
  private askPerson(options: OfferedOption[], info: Record<string, unknown>, shape: (optionId: string | null) => AcpParams, permission = false): Promise<AcpParams> {
    const turn = this.turnNow;
    // (`cmd_seq` after the redaction: a number, which no credential scrub ever masks)
    const cmdSeq = turn?.cmdSeq ?? null;
    const park: ParkPolicy | null = turn?.park ? { maxMs: this.env.timing.permissionParkMaxMs ?? PERMISSION_PARK_MAX_MS, onPark: (actionId, until) => this.parked(actionId, cmdSeq, until) } : null;
    return new Promise<AcpParams>((resolve) => {
      const p = this.book.open(options, (actionId) => ({ ...(redactDeep({ actionId, ...info, options, timeout_ms: this.book.ttl }) as Record<string, unknown>), cmd_seq: cmdSeq }), (optionId) => {
        if (!this.stopping) {
          this.env.store.removePending(this.id, p.actionId);
          if (this.book.size === 0) this.env.store.markWaiting(this.id, false);
        }
        resolve(shape(optionId));
      }, park);
      this.env.store.addPending(this.id, p.actionId);
      this.env.store.markWaiting(this.id, true, permission);
      this.audit("permission_requested", { action_id: p.actionId, tool: info.tool, tool_kind: info.kind, options: options.map((o) => o.optionId) });
      // Shown once the card is on record: a crash after that closes it on the next run (`takePending`).
      this.emit("permissionRequest", p.payload, this.env.store.written());
    });
  }

  /**
   * A request of a turn that parks its permissions passed its timeout: it is not cancelled, it waits on until `until`. Said
   * once, so the phone reminds the person once and keeps the card answerable; a late answer goes through as any other.
   */
  private parked(actionId: string, cmdSeq: number | null, until: number): void {
    this.touch();
    const parkedUntil = new Date(until).toISOString();
    this.audit("permission_parked", { action_id: actionId, cmd_seq: cmdSeq, parked_until: parkedUntil });
    this.emit(REMOTE_EVENT_PERMISSION_PARKED, { actionId, cmd_seq: cmdSeq, parked_until: parkedUntil });
  }

  /** A person's answer from the phone. Only an option that was offered is accepted. */
  decide(actionId: string, optionId: string, by: string | null, cmdId: string | null): void {
    this.touch();
    const result = this.book.decide(actionId, optionId);
    if (!result.ok) {
      this.audit("decision_refused", { action_id: actionId, option_id: optionId, reason: result.reason, cmd_id: cmdId });
      return;
    }
    this.audit("permission_resolved", { action_id: actionId, option_id: optionId, by });
    this.emit("permission_resolved", { actionId, optionId, by });
  }

  /** After a reconnect: the cards that are still waiting, sent again (same `actionId`, so a client treats them as the same card). */
  resendPending(): void {
    for (const p of this.book.list()) {
      this.emit("permissionRequest", { ...p.payload, resent: true });
      // (a parked one is said parked again, after its card: a phone that missed the first notice still knows it waits on)
      if (p.parkedUntil !== undefined) {
        this.emit(REMOTE_EVENT_PERMISSION_PARKED, { actionId: p.actionId, cmd_seq: p.payload.cmd_seq ?? null, parked_until: new Date(p.parkedUntil).toISOString(), resent: true });
      }
    }
  }

  /** The Cursor extension requests the adapter blocks on. Never left unanswered. */
  private onExtension(method: string, params: AcpParams): Promise<AcpParams> {
    this.touch();
    if (this.answerOnlyTurn && (method === "cursor/create_plan" || method === "cursor/ask_question")) {
      // A turn that may only answer asks nobody anything: a plan is rejected, a question skipped, here.
      this.audit("answer_only_denied", { tool: method, tool_kind: "extension" });
      this.emit("permission_auto_denied", { tool: method, kind: "extension", reason: "answer_only" });
      return Promise.resolve(method === "cursor/create_plan"
        ? { outcome: { outcome: "rejected", reason: "this turn may only answer" } }
        : { outcome: { outcome: "skipped", reason: "this turn may only answer" } });
    }
    if (method === "cursor/create_plan") {
      const options: OfferedOption[] = [
        { optionId: "plan-accept", name: "Accept the plan", kind: "allow_once" },
        { optionId: "plan-reject", name: "Reject the plan", kind: "reject_once" },
      ];
      return this.askPerson(options, {
        tool: `Plan: ${str(params.name, 150) || "proposed plan"}`, kind: "switch_mode",
        input: boundedInput({ overview: params.overview, plan: params.plan, todos: params.todos }), toolCallId: str(params.toolCallId, 128),
      }, (id) => ({ outcome: id === "plan-accept" ? { outcome: "accepted" } : id === "plan-reject" ? { outcome: "rejected", reason: "rejected from the phone" } : { outcome: "cancelled" } }));
    }
    if (method === "cursor/ask_question") {
      const qs = Array.isArray(params.questions) ? params.questions : [];
      const q = qs.length === 1 && isObject(qs[0]) ? (qs[0] as AcpParams) : null;
      const opts = q && Array.isArray(q.options) ? q.options.filter((o: unknown) => isObject(o) && typeof o.id === "string" && o.id !== "skip") : [];
      if (!q || q.allowMultiple === true || opts.length === 0 || opts.length > 8) {
        // More than one question, or a multi-select: no single card can carry it. Say so and let the agent go on.
        this.audit("extension_skipped", { method, questions: qs.length });
        this.emit("extension_skipped", { method, reason: "unsupported_question_shape", questions: redactDeep(qs) });
        return Promise.resolve({ outcome: { outcome: "skipped", reason: "this client cannot show that question" } });
      }
      const options: OfferedOption[] = [
        ...opts.map((o: AcpParams) => ({ optionId: String(o.id), name: String(o.label ?? o.id).slice(0, 200), kind: "allow_once" })),
        { optionId: "skip", name: "Skip the question", kind: "reject_once" },
      ];
      return this.askPerson(options, { tool: str(q.prompt, 200) || "Question", kind: "question", input: null, toolCallId: str(params.toolCallId, 128) },
        (id) => id === null ? { outcome: { outcome: "cancelled" } }
          : id === "skip" ? { outcome: { outcome: "skipped" } }
          : { outcome: { outcome: "answered", answers: [{ questionId: String(q.id), selectedOptionIds: [id] }] } });
    }
    return Promise.reject(new Error(`unsupported extension ${method}`));
  }

  // --- turns ----------------------------------------------------------------------------

  /**
   * `prompt`: queued behind a running turn, run in order. Returns once accepted, not when the turn ends.
   * `started` is called exactly once, when the prompt reaches the adapter or is dropped (refused, cancelled,
   * the session closed): only then does the connector count the command as handled, so a restart before that
   * delivers it again instead of losing it.
   */
  enqueuePrompt(
    text: string, cmdId: string | null, started: () => void = () => {}, cmdSeq: number | null = null, mayRun?: MayRun, answerOnly = false, park = false,
  ): void {
    if (this.closed) { this.rejectCommand("prompt", cmdId, "session_closed", cmdSeq); return started(); }
    if (answerOnly && !this.readOnly && (this.turnRunning || this.queue.length > 0)) {
      // Claw asks only an idle session, but a turn of the user's may have started since: the question never waits behind it, nor runs
      // between the user's prompts.
      this.audit("prompt_refused", { reason: ANSWER_ONLY_BUSY });
      this.rejectCommand("prompt", cmdId, ANSWER_ONLY_BUSY, cmdSeq);
      this.emit("turn_end", { stopReason: "error", error: ANSWER_ONLY_BUSY, cmd_id: cmdId, cmd_seq: cmdSeq });
      return started();
    }
    if (answerOnly && this.readOnly) {
      // A terminal's conversation answers in the terminal's own mode: no turn there can be held to answering only, so none is typed.
      this.audit("prompt_refused", { reason: ANSWER_ONLY_UNSUPPORTED });
      this.rejectCommand("prompt", cmdId, ANSWER_ONLY_UNSUPPORTED, cmdSeq);
      this.emit("turn_end", { stopReason: "error", error: ANSWER_ONLY_UNSUPPORTED, cmd_id: cmdId, cmd_seq: cmdSeq });
      return started();
    }
    if (this.readOnly && (this.terminal || this.terminalRestoring)) return this.enqueueTerminal(text, cmdId, cmdSeq, started, mayRun);
    if (this.readOnly) {
      // Never queued, never sent: what the person typed does not reach the conversation the terminal is writing.
      this.audit("prompt_refused", { reason: READ_ONLY_REASON });
      this.rejectCommand("prompt", cmdId, READ_ONLY_REASON, cmdSeq);
      this.emit("turn_end", { stopReason: "error", error: READ_ONLY_REASON, read_only: true, cmd_id: cmdId, cmd_seq: cmdSeq });
      return started();
    }
    if (this.queue.length >= MAX_QUEUED_PROMPTS) { this.rejectCommand("prompt", cmdId, "too_many_queued_prompts", cmdSeq); return started(); }
    this.queue.push({ text, cmdId, cmdSeq, started, mayRun, ...(answerOnly ? { answerOnly: true } : {}), ...(park ? { park: true } : {}) });
    // The user's own prompt: a turn that may only answer gives way to it (stopped; the user's runs next, in the session's own mode).
    if (!answerOnly && this.answerOnlySpan) {
      this.answerOnlySpan.userPresent = true;
      this.stopAnswerOnly("user_prompt", {});
    }
    if (!this.turnRunning) void this.pump();
  }

  /** Prompts that will now never run here: they count as handled, unless (`keep`) the connector is only restarting and the next run should get them again. */
  dropQueued(keep = false): void {
    const q = this.queue;
    this.queue = [];
    if (!keep) for (const item of q) item.started();
  }

  /** Resolves once every prompt that reached the agent is counted as handled or dropped (see {@link recording}). */
  async recorded(): Promise<void> {
    while (this.recording.size) await Promise.allSettled([...this.recording]);
  }

  /** `p`, tracked in {@link recording} until it settles. */
  private tracked<T>(p: Promise<T>): Promise<T> {
    this.recording.add(p);
    void p.finally(() => this.recording.delete(p)).catch(() => undefined);
    return p;
  }

  /** The connector is about to stop its adapters and will come back: see {@link stopping}. */
  shutdown(): void {
    this.stopping = true;
    // (its end is not said: the next run starts the agent afresh, and Claw sees the session idle once it is quiet)
    this.endAgentTurn("connector_stopping", null);
    this.dropQueued(true);
    // Not counted as handled: Claw delivers the messages that were waiting for the terminal again after the restart.
    this.terminalQueue = [];
    // What a look at the transcript gives is in the outbox before anything else runs, so all before this mark has been sent or is sent by
    // the next run, which reads on from it. Nothing is read after it: `SessionManager.killAll` calls `stopTail` in the same go. (Not kept
    // while running: that would be a disk write per look.)
    const tail = this.tail?.mark();
    if (tail) this.env.store.patch(this.id, { tail });
  }

  private async pump(): Promise<void> {
    if (this.turnRunning) return;
    this.turnRunning = true;
    try {
      while (this.queue.length && !this.closed) {
        const next = this.queue.shift()!;
        // Still live as it reaches the agent (connector.ts `gateFor`): asked of Claw only if the connector stalled since the
        // prompt came. Refused, it was reported already and is only counted as handled here.
        const verdict = next.mayRun ? await verdictOf(next.mayRun) : "run";
        // Stopping: back at the front and not counted as handled (as `shutdown` keeps the queue), so the next run gets it again.
        if (verdict === "keep") { this.queue.unshift(next); break; }
        if (verdict === "drop") { next.started(); continue; }
        if (this.closed) { this.rejectCommand("prompt", next.cmdId, "session_closed", next.cmdSeq); next.started(); break; }
        // A turn the agent took by itself ends where a prompt's starts, and only then (a prompt kept back or dropped above leaves it
        // open): what comes from here on is the prompt's (an agent that is still at it takes the prompt into that turn, and answers
        // both in the prompt's). While a question of that turn waits, its end is not said: the question is the prompt's turn's now,
        // and stays one the person is waited on for until that turn ends.
        this.endAgentTurn("prompt", this.book.size > 0 ? null : { stopReason: "end_turn" });
        await this.runTurn(next.text, next.started, next.cmdId, next.cmdSeq, next.answerOnly === true, next.park === true);
      }
    } finally {
      this.turnRunning = false;
      this.touch();
    }
  }

  /**
   * The turn of a prompt that may only answer (`prompt.answer_only`), readied once its agent runs: it runs in a mode of the agent's that
   * changes nothing (`readOnlyModes`: Claude Code's `plan`, Cursor's `ask`), the session's own when it is one, else one switched to for
   * this turn only (never made the session's own mode: a restart meanwhile comes back in that) and back after it ({@link endAnswerOnly}).
   * Refused, and never run, in a session that does not ask (`unattended`: the agent's own rules would let it run anything, and nothing of
   * that reaches here), for an agent with no such mode, when the mode cannot be set, or when the user chose a mode meanwhile. In the turn
   * every permission and every question the agent asks is refused here and put to nobody ({@link onPermission}, {@link onExtension});
   * the agent leaving the read-only mode, a `set_mode` of the user's, or a prompt of the user's stops it ({@link stopAnswerOnly}).
   * Returns the mode to go back to (null: none), or `false` when refused (the turn's end already said so).
   */
  private async enterAnswerOnly(cmdId: string | null, cmdSeq: number | null, started: () => void): Promise<string | null | false> {
    const refuse = (detail: string, reason = ANSWER_ONLY_UNSUPPORTED): false => {
      started();
      this.audit("prompt_refused", { reason, detail });
      this.rejectCommand("prompt", cmdId, reason, cmdSeq);
      this.emit("turn_end", { stopReason: "error", error: reason, cmd_id: cmdId, cmd_seq: cmdSeq });
      this.env.store.endTurn(this.id);
      return false;
    };
    const span = this.answerOnlySpan!;
    if (this.unattended) return refuse("unattended");
    // The user sent a prompt or chose a mode while the agent was being made ready: theirs comes first, this one never runs.
    if (span.userPresent) return refuse("user_present", ANSWER_ONLY_BUSY);
    const readOnly = this.agent.readOnlyModes;
    const from = this.currentMode;
    if (from !== null && readOnly.includes(from)) {
      span.mode = from;
      return null;
    }
    const to = readOnly.find((m) => this.modeAllowed(m) && (this.modes.length === 0 || this.modes.some((x) => x.id === m)));
    if (!to || from === null) return refuse("no_read_only_mode");
    span.mode = to;
    try {
      await this.enforceMode(to, true);
    } catch (e) {
      this.audit("mode_set_failed", { mode: to, error: errMessage(e), answer_only: true });
      span.mode = null;
      // The prompt is refused once; a session whose mode then cannot be put back either is closed (its mode is not known).
      refuse("mode_not_set");
      try { await this.enforceMode(from); } catch (again) { await this.refuse(again); }
      return false;
    }
    // The user sent a prompt or chose a mode while it was being switched to: never run (a mode of theirs is set after it, `endAnswerOnly`).
    if (span.userPresent) { refuse("user_present", ANSWER_ONLY_BUSY); return from; }
    this.emit("mode_update", { currentMode: this.currentMode, unattended: this.unattended, answer_only: true });
    return from;
  }

  /** Stop the turn that may only answer as it runs (nothing when none does): it never goes on in a mode, or a moment, that is not its. */
  private stopAnswerOnly(why: string, detail: Record<string, unknown>): void {
    if (!this.answerOnlyTurn || !this.adapter || !this.acpId) return;
    this.audit("answer_only_stopped", { why, ...detail });
    void this.adapter.notify("session/cancel", { sessionId: this.acpId }).catch(() => undefined);
  }

  /**
   * After a turn that may only answer (run or refused): the mode the user chose meanwhile, set now (as any `set_mode`: read back, else
   * back to the session's own); else back to the mode it was switched from. Failing that it stays read-only, which runs nothing.
   */
  private async endAnswerOnly(back: string | null): Promise<void> {
    this.answerOnlyTurn = false;
    const span = this.answerOnlySpan;
    // The span stays until the mode is settled: a set_mode the user sends while the mode is being set or put back is deferred again
    // and set after it, one at a time, never alongside it (two at once could leave an earlier choice set over the latest).
    // (its read-only mode is no longer the one to go back to: a mode the agent leaves to is undone to the session's own)
    if (span) span.mode = null;
    let restore = back;
    try {
      for (;;) {
        const wanted = span?.deferred ?? null;
        if (wanted) {
          span!.deferred = null;
          restore = null;
          // (an agent that cannot be brought back for it: the mode is refused by name, as a set_mode sent outside that turn would fail)
          await this.setModeNow(wanted.modeId, wanted.cmdId).catch((e) => {
            this.audit("mode_set_failed", { mode: wanted.modeId, error: errMessage(e), deferred: true });
            this.rejectCommand("set_mode", wanted.cmdId, e instanceof SessionRefusal ? e.reason : "set_mode_failed");
          });
          continue;
        }
        // (an agent that is gone has no mode to put back: the next one starts in the session's own)
        if (restore === null || this.closed || !this.adapter?.alive) break;
        const to = restore;
        restore = null;
        try {
          await this.enforceMode(to);
        } catch (e) {
          this.audit("mode_set_failed", { mode: to, error: errMessage(e), answer_only: true });
        }
        this.emit("mode_update", { currentMode: this.currentMode, unattended: this.unattended });
      }
    } finally {
      // (no await between the last look at `deferred` and here: a set_mode from now on is set at once)
      if (this.answerOnlySpan === span) this.answerOnlySpan = null;
    }
  }

  /** Every `turn_end` of the turn names its prompt: `cmd_id`, and `cmd_seq` (a number, which no credential scrub ever masks). */
  private async runTurn(text: string, started: () => void, cmdId: string | null, cmdSeq: number | null, answerOnly = false, park = false): Promise<void> {
    if (!answerOnly) return this.runTurnReady(text, started, cmdId, cmdSeq, false, () => {}, park);
    this.answerOnlySpan = { mode: null, deferred: null, userPresent: false };
    let back: string | null = null;
    try {
      await this.runTurnReady(text, started, cmdId, cmdSeq, true, (b) => { back = b; });
    } finally {
      await this.endAnswerOnly(back);
    }
  }

  /** The turn, its agent made ready first (and, for one that may only answer, its read-only mode; `entered` gets the mode to go back to). */
  private async runTurnReady(
    text: string, started: () => void, cmdId: string | null, cmdSeq: number | null, answerOnly: boolean, entered: (back: string | null) => void = () => {},
    park = false,
  ): Promise<void> {
    if (this.agent.attach) {
      const refused = await this.preflight();
      if (refused) {
        started();
        this.audit("prompt_refused", { reason: refused.reason, detail: refused.detail.slice(0, 300) });
        const wait = refused.waitS !== undefined ? { wait_s: refused.waitS } : {};
        this.rejectCommand("prompt", cmdId, refused.reason, cmdSeq, wait);
        this.emit("turn_end", { stopReason: "error", error: refused.reason, ...wait, cmd_id: cmdId, cmd_seq: cmdSeq });
        this.env.store.endTurn(this.id); // (a turn carried on after a restart that could not start again ends here)
        return;
      }
    }
    try {
      await this.ensureAdapter();
    } catch (e) {
      started();
      const reason = e instanceof SessionRefusal ? e.reason : "adapter_unavailable";
      // (a `recently_written` that the guarded start of the agent found carries its seconds here as it does in the session's closing)
      const wait = e instanceof SessionRefusal && e.waitS !== undefined ? { wait_s: e.waitS } : {};
      const hint = withHint({ reason, ...wait }, this.agent).hint;
      this.emit("turn_end", { stopReason: "error", error: reason, ...wait, ...(hint ? { hint } : {}), cmd_id: cmdId, cmd_seq: cmdSeq });
      this.env.store.endTurn(this.id);
      // Not signed in (yet): the session stays, and the next message tries again once someone has signed in there.
      if (reason === "agent_auth_required") return;
      return this.refuse(e);
    }
    if (!answerOnly) return this.runAdapterTurn(text, started, cmdId, cmdSeq, park);
    const back = await this.enterAnswerOnly(cmdId, cmdSeq, started);
    if (back === false) return;
    entered(back);
    if (this.answerOnlySpan?.userPresent) return;
    this.answerOnlyTurn = true;
    await this.runAdapterTurn(text, started, cmdId, cmdSeq);
  }

  /** The turn itself, its agent running (and, for a turn that may only answer, in a read-only mode). */
  private async runAdapterTurn(text: string, started: () => void, cmdId: string | null, cmdSeq: number | null, park = false): Promise<void> {
    const a = this.adapter!;
    this.audit("turn_started", { length: text.length, ...(park ? { park_permissions: true } : {}) });
    this.turnNow = { cmdSeq, park };
    const support = this.agent.attach && this.acpId ? this.env.attach.get(this.agent.id) : undefined;
    const turnFrom = support ? support.transcriptSize(this.acpId!) : null;
    const watch = support ? this.watchTwins(support, this.acpId!) : null;
    try {
      const reply = a.requestUnbounded("session/prompt", { sessionId: this.acpId, prompt: [{ type: "text", text }] });
      const now = new Date().toISOString();
      // Recorded before the prompt counts as handled: from here a restart finds this turn instead of losing it.
      this.env.store.beginTurn({ session_id: this.id, cmd_id: cmdId, cmd_seq: cmdSeq, started_at: now, ...(park ? { park: true } : {}) });
      this.env.store.patch(this.id, { used_at: now, unused: false });
      void this.tracked(this.handledOnceRecorded(started, now));
      const res = await reply;
      const usage = isObject(res.usage) ? res.usage : undefined;
      this.endTurn({ stopReason: typeof res.stopReason === "string" ? res.stopReason : "end_turn", ...(usage ? { usage } : {}), cmd_id: cmdId, cmd_seq: cmdSeq });
    } catch (e) {
      if (!this.stopping) this.audit("turn_failed", { error: errMessage(e) });
      const r = mapAdapterError(e);
      if (r.reason === "agent_auth_required") {
        // Signed out since the session opened (an expired login): say so with the fix, and start the agent afresh for
        // the next message, so a sign-in done on the machine meanwhile is picked up.
        this.endTurn({ stopReason: "error", error: r.reason, message: errMessage(e).slice(0, 300), hint: hintFor(r.reason, this.agent), cmd_id: cmdId, cmd_seq: cmdSeq });
        if (this.adapter === a) await this.dropAdapter();
      } else {
        this.endTurn({ stopReason: "error", error: errMessage(e).slice(0, 300), cmd_id: cmdId, cmd_seq: cmdSeq });
      }
    } finally {
      // At once, before the look at who holds the conversation open: the test below it for a terminal that writes
      // next is the size, and it must start from the turn's end, not from a moment later.
      this.turnNow = null;
      this.markTranscript(turnFrom);
      if (watch) {
        if (this.closed) watch.stop();
        else if (await watch.finish()) this.twinSeen = true;
      }
    }
  }

  /**
   * The turn record is written off the event loop, so the prompt counts as handled (and the heartbeat's cursor passes
   * it) only once the record has landed. Either the next run finds the turn (and ends or carries it on), or it is sent
   * the prompt again; never neither, and never both:
   * - the record landed: handled;
   * - the turn ended (its record gone or replaced) or the session closed: handled, the record no longer matters;
   * - the connector stops before the record landed: the record is dropped and the prompt left unhandled, so the next
   *   run is sent it again instead of also finding this turn;
   * - otherwise (a stalled disk, a failed write) it asks again every second; a failed write is tried again each time.
   */
  private async handledOnceRecorded(started: () => void, startedAt: string): Promise<void> {
    for (;;) {
      if (await this.env.store.flushed(1_000)) return started();
      if (this.closed || this.env.store.turn(this.id)?.started_at !== startedAt) return started();
      if (this.stopping) { this.env.store.endTurn(this.id); return; }
      await sleep(1_000);
    }
  }

  /**
   * For an attach agent: may this prompt go to the agent now? Null when it may, else why not (the prompt is
   * rejected and the session stays, so it goes through once the cause is gone).
   *
   * Someone may have opened the conversation in a terminal since the last turn. Sending the prompt would make a
   * second writer, and even after that terminal has gone the adapter's memory of the conversation predates what
   * the terminal wrote: continuing from it forks the transcript. So an adapter is dropped when another process
   * holds the conversation open, when one was seen holding it open during the last turn (see {@link watchTwins}), and
   * when the transcript is no longer the size this adapter left it (a terminal that came and went between two
   * prompts); the next start reads the transcript afresh, after the full check.
   */
  private async preflight(): Promise<{ reason: string; detail: string; waitS?: number } | null> {
    const support = this.env.attach.get(this.agent.id);
    const ref = this.acpId;
    if (!support || !ref) return { reason: "twin_check_failed", detail: "no takeover support" };
    if (!this.adapter?.alive) await this.clearDead();
    let live = this.adapter;
    if (live && this.twinSeen) {
      // A terminal opened the conversation while the turn ran and may be gone now: what it wrote is in the transcript
      // (the mark below took it for the agent's own) and not in this agent's memory.
      this.audit("adapter_discarded", { why: "another process held the conversation open during the last turn" });
      await this.dropAdapter();
      live = null;
    }
    // Without an adapter of its own the session is about to be started: that is the full check, transcript included. Not when this
    // connector's own agent wrote it last (it died a moment ago): that is no reason to send the prompt back, and the start waits for
    // the transcript's quiet itself.
    const verdict = await support.check(ref, { ownPgid: live?.pid ?? null, transcript: live === null && !(await this.wroteLast(support, ref)) });
    if (!verdict.ok) {
      if (live) await this.dropAdapter();
      return { reason: verdict.reason, detail: verdict.detail, ...(verdict.reason === "recently_written" ? { waitS: waitSeconds(verdict.waitMs) } : {}) };
    }
    if (live && this.transcriptMark !== null) {
      const now = support.transcriptSize(ref);
      if (now !== null && now !== this.transcriptMark) {
        // The agent itself writes between turns too: a background task it started finishes, and it takes a turn of its own
        // to answer it. That is in its memory, and nobody else holds the conversation open (the check above): it is kept.
        const grown = await this.ownGrowth(support, ref, this.transcriptMark);
        if (grown.by === "self") {
          this.audit("transcript_grew_by_agent", { was: this.transcriptMark, now: grown.size });
          this.transcriptMark = grown.size;
          for (const id of grown.tasks) this.ownTasks.add(id);
          return null;
        }
        this.audit("transcript_changed", { was: this.transcriptMark, now, why: grown.why });
        await this.dropAdapter();
        return this.preflight();
      }
    }
    return null;
  }

  /** Whether nobody but this connector's own agent, gone now, has written to the transcript since its last turn ended. */
  private async wroteLast(support: AttachSupport, ref: string): Promise<boolean> {
    if (this.twinSeen || this.transcriptMark === null) return false;
    const now = support.transcriptSize(ref);
    return now !== null && (now === this.transcriptMark || (await this.ownGrowth(support, ref, this.transcriptMark)).by === "self");
  }

  /**
   * Who wrote what the transcript gained since `mark`, while this connector's own agent was idle (see
   * {@link classifyAppended}). An entry still being written is waited for, briefly; one that is not done by then is not the
   * agent's for certain.
   */
  private async ownGrowth(support: AttachSupport, ref: string, mark: number): Promise<{ by: "self"; size: number; tasks: string[] } | { by: "other"; why: string }> {
    for (let i = 0; ; i++) {
      const r = support.appendedSince(ref, mark, { entrypoint: this.ownWriter, tasks: this.ownTasks });
      if (r === null) return { by: "other", why: "the transcript shrank, or grew by more than is read" };
      if (r.by !== "partial") return r;
      if (i >= PARTIAL_ENTRY_TRIES) return { by: "other", why: "an entry that is still being written" };
      await sleep(PARTIAL_ENTRY_WAIT_MS);
    }
  }

  /** The turn is over: say so and forget it. Not while the connector is going away: the next run ends or continues it. */
  private endTurn(data: Record<string, unknown>): void {
    if (this.stopping) return;
    this.emit("turn_end", data);
    this.env.store.endTurn(this.id);
  }

  /**
   * What size the transcript is as this connector leaves it: after it starts the session and after every turn. After a
   * turn (`turnFrom`: the size it started at), also which program the transcript names for what the agent wrote in it.
   */
  private markTranscript(turnFrom: number | null = null): void {
    if (!this.agent.attach || !this.acpId) return;
    const support = this.env.attach.get(this.agent.id);
    this.transcriptMark = support?.transcriptSize(this.acpId) ?? null;
    if (turnFrom !== null && support && this.transcriptMark !== null) {
      const turn = support.ownTurn(this.acpId, turnFrom, this.transcriptMark);
      this.ownWriter = turn?.entrypoint ?? null;
      for (const id of turn?.tasks ?? []) this.ownTasks.add(id);
    }
  }

  /** A recycled (or crashed) adapter comes back on demand. */
  private async ensureAdapter(): Promise<void> {
    if (this.adapter?.alive) return;
    await this.launch("resume");
    this.audit("session_resumed", { mode: this.currentMode });
  }

  /** `resume`: bring the session back. A live adapter is NOT asked to resume (that would reset its mode); the mode is re-asserted instead. */
  async resume(cmdId: string | null): Promise<void> {
    if (this.closed) return this.rejectCommand("resume", cmdId, "session_closed");
    if (this.readOnly) {
      // Nothing to bring back: a read-only session runs no agent. Say that it is still there, and still read-only.
      this.emit("session_resumed", this.terminal
        ? { acp_session_id: this.acpId, live_terminal: true, input: "terminal", modes: [], currentMode: null }
        : { acp_session_id: this.acpId, read_only: true, modes: [], currentMode: null, unattended: false });
      return;
    }
    try {
      // (in a turn that may only answer, its read-only mode is the one re-asserted: never the session's own in the middle of that turn)
      const span = this.answerOnlySpan?.mode;
      if (this.adapter?.alive) await (span ? this.enforceMode(span, true) : this.enforceMode(this.targetMode));
      else await this.launch("resume");
    } catch (e) {
      // Not signed in (yet): the resume is refused with the fix and the session stays, as for a prompt.
      if (e instanceof SessionRefusal && e.reason === "agent_auth_required") return this.rejectCommand("resume", cmdId, e.reason);
      return this.refuse(e);
    }
    this.audit("session_resumed", { mode: this.currentMode, unattended: this.unattended });
    this.emit("session_resumed", { acp_session_id: this.acpId, modes: this.shownModes(), currentMode: this.currentMode, unattended: this.unattended });
    this.touch();
  }

  /**
   * `withdraw`: take back the prompts that have not started, and nothing else. The ones waiting for the terminal to be free (never
   * typed) and the ones queued behind a running turn are each refused by name (`withdrawn`, with its `cmd_id` and `cmd_seq`); a turn
   * that runs (typed into the terminal, or in the adapter) goes on untouched: no Escape, no session/cancel, no permission answered.
   * A chat that lets the session go while its message still waits sends this, so the person's terminal is never interrupted.
   */
  withdraw(): void {
    let terminal = this.terminalQueue.length;
    if (terminal) this.dropTerminalQueue("withdrawn");
    // A message taken off the queue whose keys have not gone yet (its turn is recorded first, then the terminal is read once more):
    // still the phone's, so it is taken back too. The pump sees its turn is gone right before typing and types nothing.
    const pending = this.terminalTurns.filter((t) => !t.end).at(-1);
    if (pending && !pending.keys) {
      this.dropTerminalTurn(pending);
      this.rejectCommand("prompt", pending.cmdId, "withdrawn", pending.cmdSeq);
      // Counted as handled now, before the withdraw itself is: after a restart Claw must not deliver it again with the withdraw
      // already behind the cursor (the pump would type it). `started` is the manager's once-only `handled`.
      pending.started?.();
      terminal += 1;
    }
    const dropped = this.queue.map((q) => [q.cmdId, q.cmdSeq] as const);
    this.dropQueued();
    for (const [cmdId, cmdSeq] of dropped) this.rejectCommand("prompt", cmdId, "withdrawn", cmdSeq);
    this.audit("withdrawn", { queued_dropped: terminal + dropped.length, terminal: terminal > 0 });
  }

  /**
   * `cancel`: stop the turn, drop what was queued, answer every waiting permission request `cancelled`. Each prompt dropped
   * unrun is refused by name (`command_rejected`, reason `cancelled`, with its `cmd_id` and `cmd_seq`): it never gets a `turn_end`.
   * A conversation typed into its terminal is stopped there instead ({@link cancelTerminal}).
   */
  async cancel(cmdId: string | null = null): Promise<void> {
    if (this.readOnly && (this.terminal || this.terminalQueue.length)) {
      const queued = this.terminalQueue.length;
      this.dropTerminalQueue("cancelled");
      return this.cancelTerminal(cmdId, queued);
    }
    // A turn that may only answer still being readied (its mode switched, no session/prompt sent yet): the session/cancel below reaches
    // no turn, so it is told here that the user is present, and it never runs (`enterAnswerOnly`, `runTurnReady`).
    if (this.answerOnlySpan) this.answerOnlySpan.userPresent = true;
    const dropped = this.queue.map((q) => [q.cmdId, q.cmdSeq] as const);
    const queued = dropped.length;
    this.dropQueued();
    for (const [cmdId, cmdSeq] of dropped) this.rejectCommand("prompt", cmdId, "cancelled", cmdSeq);
    const wasRunning = this.turnRunning;
    // A turn the agent took by itself is stopped as a prompt's is; its end is the one said below, which names no prompt.
    const agentTurn = !wasRunning && this.agentTurn !== null;
    this.endAgentTurn("cancel", null);
    if ((wasRunning || agentTurn) && this.adapter && this.acpId) await this.adapter.notify("session/cancel", { sessionId: this.acpId }).catch(() => undefined);
    for (const actionId of this.book.cancelAll()) this.emit("permission_resolved", { actionId, optionId: null, outcome: "cancelled", by: "cancel" });
    this.audit("cancelled", { turn_running: wasRunning, queued_dropped: queued, ...(agentTurn ? { agent_turn: true } : {}) });
    // A running turn ends with its own `turn_end` (stopReason cancelled, naming its prompt). With none running, say so once,
    // naming no prompt: it ended none.
    if (!wasRunning) this.emit("turn_end", { stopReason: "cancelled", cmd_id: null, cmd_seq: null });
  }

  /** What the terminal recorded since the last look, read now (not while {@link restoreSpectate} still waits for the disk). */
  private readTail(): void {
    if (this.tailHeld) return;
    for (const u of this.tail?.poll() ?? []) this.emitTranscript(u, false);
  }

  /** Read the transcript until `done`, for {@link STOP_MARK_MS} at most. */
  private async readTailUntil(done: () => boolean): Promise<void> {
    const by = Date.now() + STOP_MARK_MS;
    while (!done() && !this.closed && Date.now() < by) {
      await sleep(50);
      this.readTail();
    }
  }

  /** The typed messages of a `cancel`; `queued`: how many not typed yet it has dropped already. */
  private async cancelTerminal(cmdId: string | null, queued: number): Promise<void> {
    // (what the terminal recorded since the last look decides what is running and what still waits in its queue)
    this.readTail();
    // (the first one submitted and not read back yet: whether it started a turn of its own is known in a moment)
    const just = this.terminalTurns.find((t) => !t.end);
    if (just?.entered && !just.seen && !just.queued) await this.readTailUntil(() => Boolean(just.seen || just.queued || just.end));
    const open = this.terminalTurns.filter((t) => !t.end);
    // (a `cancel` already stopping them, this one run ahead of the session's other commands: no second Esc, nothing more to say)
    if (open.some((t) => t.halting)) return;
    // Esc only for a turn the phone's message started itself, as the person at the terminal would stop it. Not while the message
    // is still being put in (a question on the screen may be the person's, and Esc would deny it: the wait just ends, and any text
    // already in the box stays there), nor while Claude Code holds it queued or took it into a turn already running (the turn is
    // the person's).
    // (`own` is set only once the transcript shows it in a turn: by then it was submitted, whatever the typing still checks)
    // One Esc, never two: a second right after it would pull the queued messages back into the box.
    const interrupt = open.some((t) => t.seen && t.own === true);
    // What ends here: whatever was never submitted; with the Esc, the first (the turn a chat reads) and whatever the stopped turn
    // had taken in. A message in Claude Code's queue stays there and runs next (the Esc starts it at once), and without the Esc
    // every submitted one is still the terminal's to run: each of those is followed to its own end.
    const submitted = (t: TerminalTurn) => t.seen || t.queued === true || t.entered === true;
    const ended = open.filter((t, i) => !submitted(t) || (interrupt && (i === 0 || t.seen)));
    // (never submitted, behind another: refused by name, before anything can type it; the pump sends no further key for it)
    const unrun = ended.filter((t) => !submitted(t) && t !== open[0]);
    for (const t of unrun) this.refuseTerminalTurn(t, "cancelled");
    // (the first one, still being typed: its Enter must not go while the Esc is on its way)
    const unsent = open[0] && !submitted(open[0]) ? open[0] : null;
    if (unsent) this.endTerminalTurn(unsent, "cancelled");
    const kept = open.length - ended.length;
    this.audit("cancelled", { turn_running: open.length > 0, queued_dropped: queued + unrun.length, terminal: true, interrupted: interrupt, kept });
    if (!interrupt && kept) this.rejectCommand("cancel", cmdId, NOT_INTERRUPTED_REASON);
    const term = this.terminal;
    if (interrupt && term) {
      for (const t of ended) t.halting = true;
      await term.interrupt().catch(() => undefined);
      // Stopped before any answer came, Claude Code puts the message back into its box (2.1.327): the phone asked to stop it, so it is
      // taken out again, not left there to be read as someone typing (every later message would wait behind it). Set before the turn
      // ends, so the next message waits for it: one with the same words must not be taken for the stopped one and cleared.
      // (several that started one turn together come back as their lines; nothing comes back while others wait in the queue)
      const prompts = ended.filter((t) => t.seen && !t.absorbed).map((t) => t.text);
      const first = open[0];
      if (first && prompts.length && !kept) this.watchOwn(term, prompts.join("\n"), first.cmdId, "stopped");
      // (what the agent had written of its answer reaches the transcript with the mark of the stop: it goes out before the end)
      await this.readTailUntil(() => ended.every((t) => t.end || !this.terminalTurns.includes(t)));
    }
    for (const t of ended) this.endTerminalTurn(t, "cancelled");
    if (!open.length) this.emit("turn_end", { stopReason: "cancelled", cmd_id: null, cmd_seq: null });
  }

  // --- ending ----------------------------------------------------------------------------

  /** The adapter's process goes away; the session stays and resumes on demand. */
  async recycle(): Promise<void> {
    if (this.closed || this.busy || !this.adapter) return;
    this.audit("adapter_recycled", { idle_ms: this.env.timing.idleMs });
    await this.dropAdapter();
  }

  private async dropAdapter(): Promise<void> {
    const a = this.adapter;
    this.adapter = null;
    this.ownWriter = null;
    this.ownTasks.clear();
    if (a) await (this.leaving = a.kill());
  }

  /**
   * Nothing of an earlier agent is left when this returns: what remains of one whose connection closed is stopped, and one that
   * exited is waited for with what it had started. Beside a new agent it would be a second writer, and the look at who holds the
   * conversation open would take it for a terminal.
   */
  private async clearDead(): Promise<void> {
    const a = this.adapter;
    if (a && !a.alive) {
      this.adapter = null;
      this.leaving = a.kill();
    }
    await this.leaving;
  }

  /** `close`, and the common end of every refusal. */
  async close(reason: string, extra: Record<string, unknown> = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.endAgentTurn("session_closed", null);
    this.dropTerminalQueue("session_closed");
    for (const t of this.terminalTurns.filter((t) => !t.end)) this.endTerminalTurn(t, "error", reason === "terminal_closed" ? "terminal_closed" : "session_closed");
    this.stopTail();
    this.dropQueued();
    for (const actionId of this.book.cancelAll()) this.emit("permission_resolved", { actionId, optionId: null, outcome: "cancelled", by: reason });
    const a = this.adapter;
    if (a && this.acpId && (a.caps.sessionCapabilities as AcpParams | undefined)?.close) await a.request("session/close", { sessionId: this.acpId }, 5_000).catch(() => undefined);
    await this.dropAdapter();
    // (however it ended, closed from the chat or from its own side, the files sent to it go with it)
    if (this.env.uploadDir) dropSessionFiles(this.env.uploadDir, this.id);
    this.env.store.patch(this.id, { status: "closed" });
    this.audit("session_closed", { reason });
    this.emit("session_closed", withHint({ reason, ...extra }, this.agent));
  }

  /** A session that cannot be opened (or kept safe) is closed with the reason, never left half-open. */
  private async refuse(e: unknown): Promise<void> {
    // Already closed (refused while it was opening): the opening's own failure that follows is not a second refusal.
    if (this.closed) return;
    const r = e instanceof SessionRefusal ? e : mapAdapterError(e);
    this.env.log.warn("session refused", { session: this.id, reason: r.reason, message: r.message });
    this.audit("session_refused", { reason: r.reason, message: r.message.slice(0, 300) });
    await this.close(r.reason, r.waitS !== undefined ? { wait_s: r.waitS } : {});
  }

  /** A command refused; a prompt's refusal names it by `cmd_seq` too, as its turn_end would. */
  rejectCommand(type: string, cmdId: string | null, reason: string, cmdSeq: number | null = null, extra: Record<string, unknown> = {}): void {
    this.audit("command_rejected", { type, cmd_id: cmdId, reason });
    this.emit("command_rejected", withHint({ type, cmd_id: cmdId, reason, ...(cmdSeq !== null ? { cmd_seq: cmdSeq } : {}), ...extra }, this.agent));
  }
}

function mapAdapterError(e: unknown): SessionRefusal {
  const message = errMessage(e);
  return new SessionRefusal(isAuthRequiredError(e) ? "agent_auth_required" : "adapter_error", message);
}

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/** Cut every long string in an event (tool output, a diff) to `max` bytes, saying how much was cut. */
export function limitStrings<T>(value: T, max: number): T {
  if (typeof value === "string") return truncateBytes(value, max).text as T;
  if (Array.isArray(value)) return value.map((v) => limitStrings(v, max)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = limitStrings(v, max);
    return out as T;
  }
  return value;
}

/** The same message, as Claude Code records what was typed: whitespace at the ends and inside runs does not count. */
/**
 * Whether `text` is in `joined` as whole lines (several prompts Claude Code took out of its queue as one): its lines, each trimmed, are
 * a run of `joined`'s lines. A part of someone else's line is not it.
 */
export function wholeLinesOf(joined: string, text: string): boolean {
  const lines = (x: string) => x.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim());
  const have = lines(joined);
  const want = lines(text.trim());
  for (let i = 0; i + want.length <= have.length; i++) if (want.every((w, j) => have[i + j] === w)) return true;
  return false;
}

/**
 * Whether `said`, a prompt as the terminal's transcript records it, is `text`, the message as it was pasted: compared once both are
 * read alike. Each `<pasted_content>` block Claude Code put in place of a paste is its text again, line breaks are `\n` whatever
 * wrote them, the characters are in one Unicode form (NFC), invisible format characters (zero-width spaces and joiners, a byte-order
 * mark) are gone, and every run of white space (Claude Code draws a tab as spaces) is one space.
 */
export function echoOf(said: string, text: string): boolean {
  const norm = (t: string) => unwrapPasted(t.replace(/\r\n?/g, "\n")).normalize("NFC").replace(/[\u200b-\u200d\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim();
  return norm(said) === norm(text);
}
