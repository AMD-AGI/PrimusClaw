// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What this process knows of each chat attached to a remote session, beside what the store keeps: what reads the session now (a
 * turn, a short watch, the follower), what its connector reported when the chat attached, whether the session only watches a
 * conversation open in a terminal, and the one-time tokens of the cards it showed. Keyed by the chat key (`chat-key.ts`). All of it
 * is lost when the process restarts, as it was in the Python worker; what must survive is in the store.
 */
import { groupConversationOf } from "./chat-key.js";
import type { ToolUpdate } from "./events.js";
import { TypedEchoes } from "./follow/echoes.js";
import type { Follower } from "./follow/follower.js";
import type { Task } from "./tasks.js";
import type { TurnDisplay } from "./turns/display.js";

/** Folders typed in a `/agent new MACHINE PATH` kept for the buttons of the card that asks which agent, per chat. */
export const TYPED_PATHS_KEPT = 20;
export const TYPED_PATH_SECONDS = 3600;
/** How long a takeover's confirmation card can be answered. */
export const TAKEOVER_CONFIRM_SECONDS = 600;

/** A turn this process is reading: its task, and whether (and when, on the monotonic clock) the person asked to stop it. */
export interface RemoteTurn {
  task: Task | null;
  stopRequested: boolean;
  stopAskedAt: number;
  /** Claw's number of its message (undefined: not known). */
  readonly cmdSeq: () => number | undefined;
  /** Its message waits for the machine's terminal and has not been typed there yet. */
  waitsForTerminal: boolean;
  /** The steps the session ran when the turn began, by id, until they are over. */
  readonly before: Map<string, ToolUpdate>;
  /** What shows it in the chat, once it has begun: told when the chat goes on below it (`TurnDisplay.movedOn`). */
  display: TurnDisplay | null;
}

/**
 * A message sent to the attached session while a turn of the chat still ran. Claw keeps it in order and the machine runs it once the
 * turn in front has ended (the connector queues it, as Claude Code queues what is typed while it works); its own turn is read right
 * after the one in front (`TurnRunner`).
 */
export interface QueuedPrompt {
  /** The channel's id of the person's message ("" none): a redelivered message queues nothing more. */
  readonly messageId: string;
  /** Claw's sequence number of the prompt (a refusal of it names it); undefined while its send is on its way, or none was given. */
  readonly cmdSeq: number | undefined;
  /** Start reading its turn: false when it cannot be (the chat is no longer attached to that session). */
  start(): boolean;
}

/** At most this many messages wait behind a running turn (the connector refuses more: `too_many_queued_prompts`). */
export const QUEUED_PROMPTS_MAX = 5;
/** Refusals of prompts no queued message could be matched to yet, kept per chat for the send that is still on its way. */
export const REFUSALS_KEPT = 20;

/** Of how many sessions it is kept which prompts are over: those a prompt was sent to, or ended in, last. */
export const PROMPT_SESSIONS_KEPT = 500;

/** A chat's message by its session and Claw's number of it, which is counted per machine: two sessions can have the same one. */
export function messageKey(sessionId: string | null, cmdSeq: number): string {
  return `${sessionId ?? ""} ${String(cmdSeq)}`;
}

/** A turn about to be watched (its task is set right after). */
export function newTurn(cmdSeq: () => number | undefined = () => undefined): RemoteTurn {
  return {
    task: null,
    stopRequested: false,
    stopAskedAt: 0,
    cmdSeq,
    waitsForTerminal: false,
    before: new Map(),
    display: null,
  };
}

/** The confirmation card for taking over a conversation a terminal has open: only its own Take over carries the ticket. */
export interface TakeoverTicket {
  readonly connectorId: string;
  readonly agentId: string;
  readonly ref: string;
  readonly ticket: string;
  /** Wall-clock seconds. */
  readonly until: number;
}

/** The prompts sent to a session that are not seen to be over (Claw's numbers), and the highest number that is. */
interface SessionPrompts {
  readonly open: Set<number>;
  ended: number;
}

export class ChatRegistry {
  /** The reader of the attached session while no turn reads it. */
  readonly followers = new Map<string, Follower>();
  /** Chats `forget` was called for: nothing follows them until they attach again. */
  readonly unlinked = new Set<string>();
  readonly turns = new Map<string, RemoteTurn>();
  /** The messages sent while the chat's turn ran, oldest first: each one's turn is read after the one in front. */
  private readonly queuedPrompts = new Map<string, QueuedPrompt[]>();
  /** Prompt refusals (`messageKey` -> the reason) that came before any queued message had that number. */
  private readonly refusals = new Map<string, Map<string, string>>();
  private readonly prompts = new Map<string, SessionPrompts>();
  /** A short watch (`/agent new` waiting for the agent, `/agent mode` for its answer). */
  readonly watchers = new Map<string, Task>();
  /** The session each chat waits for: asked for, and its agent has not said its first word yet. */
  readonly opening = new Map<string, string>();
  /** Whether the agent of the attached session starts in a mode that does not ask (its connector's report). */
  readonly agentUnattended = new Map<string, boolean>();
  /** Whether the agent of the attached session can take over a conversation a terminal has open. */
  readonly agentTakeover = new Map<string, boolean>();
  /** Whether the conversation of the attached session is a run of a single prompt, which no terminal has. */
  readonly oneShot = new Map<string, boolean>();
  private readonly typed = new Map<string, Map<string, { path: string; until: number }>>();
  /** The messages that show what was typed at the terminal the chat shares, to take one away when the terminal takes its prompt back. */
  private readonly echoes = new Map<string, TypedEchoes>();
  private readonly readOnly = new Map<string, string>();
  private readonly readOnlyKnown = new Map<string, string>();
  private readonly terminalInput = new Map<string, string>();
  /** The session each chat was told its terminal's registry row cannot be read for (once per attach). */
  private readonly rowHinted = new Map<string, string>();
  /** The session each chat was told the connection to was closed under what its terminal has. */
  private readonly closedTold = new Map<string, string>();
  private readonly tickets = new Map<string, TakeoverTicket>();

  /** The chat went on below its running turn's display: that turn's answer must come below what was said since (`movedOn`). */
  movedOn(chatKey: string): void {
    this.turns.get(chatKey)?.display?.movedOn?.();
  }

  /** The turns running now in a 1:1 chat (`userId`) or, with `scope`, in that group (every binding's there). */
  turnsIn(userId: string, scope: string): RemoteTurn[] {
    if (!scope) {
      const turn = this.turns.get(userId);
      return turn ? [turn] : [];
    }
    return [...this.turns].filter(([chatKey]) => groupConversationOf(chatKey) === scope).map(([, turn]) => turn);
  }

  /** Claw's numbers of the message whose turn the chat reads and of those that wait behind it. */
  messagesRead(chatKey: string): number[] {
    const seqs = [this.turns.get(chatKey)?.cmdSeq(), ...(this.queuedPrompts.get(chatKey) ?? []).map((q) => q.cmdSeq)];
    return seqs.filter((seq) => seq !== undefined);
  }

  /** How many messages wait behind the chat's running turn. */
  queuedCount(chatKey: string): number {
    return this.queuedPrompts.get(chatKey)?.length ?? 0;
  }

  enqueue(chatKey: string, prompt: QueuedPrompt): void {
    const queue = this.queuedPrompts.get(chatKey) ?? [];
    queue.push(prompt);
    this.queuedPrompts.set(chatKey, queue);
  }

  /** The oldest message waiting, taken off the queue. */
  takeQueued(chatKey: string): QueuedPrompt | undefined {
    const queue = this.queuedPrompts.get(chatKey);
    const next = queue?.shift();
    if (queue?.length === 0) this.queuedPrompts.delete(chatKey);
    return next;
  }

  /** Whether a message with this channel id already waits in the chat's queue. */
  queuedMessage(chatKey: string, messageId: string): boolean {
    return messageId !== "" && (this.queuedPrompts.get(chatKey)?.some((q) => q.messageId === messageId) ?? false);
  }

  /** A prompt refusal no queued message has the number of yet (its send has not answered): kept for that send. */
  noteRefusal(chatKey: string, message: string, reason: string): void {
    const kept = this.refusals.get(chatKey) ?? new Map<string, string>();
    kept.set(message, reason);
    for (const oldest of kept.keys()) {
      if (kept.size <= REFUSALS_KEPT) break;
      kept.delete(oldest);
    }
    this.refusals.set(chatKey, kept);
  }

  /** The reason the machine refused the prompt `message` before its send answered, taken (undefined: not refused). */
  takeRefusal(chatKey: string, message: string): string | undefined {
    const kept = this.refusals.get(chatKey);
    const reason = kept?.get(message);
    if (reason !== undefined) kept?.delete(message);
    return reason;
  }

  /** Claw took the prompt `cmdSeq` for the session. (Its end may have been read before the send answered.) */
  promptSent(sessionId: string, cmdSeq: number): void {
    const known = this.promptsOf(sessionId);
    if (cmdSeq > known.ended) known.open.add(cmdSeq);
  }

  /** The prompt `cmdSeq` of the session is over, whoever read it, whether or not the chat still read its turn. */
  promptEnded(sessionId: string, cmdSeq: number): void {
    const known = this.promptsOf(sessionId);
    known.open.delete(cmdSeq);
    known.ended = Math.max(known.ended, cmdSeq);
  }

  /** What is known of the session's prompts, as the one used last; the one used longest ago goes when there are too many. */
  private promptsOf(sessionId: string): SessionPrompts {
    const known = this.prompts.get(sessionId) ?? { open: new Set<number>(), ended: 0 };
    this.prompts.delete(sessionId);
    this.prompts.set(sessionId, known);
    for (const oldest of this.prompts.keys()) {
      if (this.prompts.size <= PROMPT_SESSIONS_KEPT) break;
      this.prompts.delete(oldest);
    }
    return known;
  }

  /** Whether a prompt sent to the session is not over: what is typed into its terminal now comes behind it. */
  promptsOpen(sessionId: string | null): boolean {
    return (this.prompts.get(sessionId ?? "")?.open.size ?? 0) > 0;
  }

  /** Whether `prompt` still waits in the chat's queue. */
  isQueued(chatKey: string, prompt: QueuedPrompt): boolean {
    return this.queuedPrompts.get(chatKey)?.includes(prompt) ?? false;
  }

  /** Take `prompt` off the queue (its send failed); false when it is not there (its turn was started meanwhile). */
  removeQueued(chatKey: string, prompt: QueuedPrompt): boolean {
    const queue = this.queuedPrompts.get(chatKey);
    const at = queue?.indexOf(prompt) ?? -1;
    if (queue === undefined || at < 0) return false;
    queue.splice(at, 1);
    if (queue.length === 0) this.queuedPrompts.delete(chatKey);
    return true;
  }

  /** The waiting message Claw numbered `cmdSeq` (refused before it ran), taken off the queue. */
  takeQueuedSeq(chatKey: string, cmdSeq: number): QueuedPrompt | undefined {
    const queue = this.queuedPrompts.get(chatKey);
    const at = queue?.findIndex((q) => q.cmdSeq === cmdSeq) ?? -1;
    if (queue === undefined || at < 0) return undefined;
    const [taken] = queue.splice(at, 1);
    if (queue.length === 0) this.queuedPrompts.delete(chatKey);
    return taken;
  }

  /** Every waiting message is given up (a stop drops them on the machine too); how many there were. */
  dropQueued(chatKey: string): number {
    const count = this.queuedCount(chatKey);
    this.queuedPrompts.delete(chatKey);
    return count;
  }

  watching(chatKey: string): boolean {
    return this.watchers.get(chatKey)?.running ?? false;
  }

  /** The chat's session only watches a conversation open in a terminal (read-only). */
  watches(chatKey: string, sessionId: string | null): boolean {
    return sessionId !== null && this.readOnly.get(chatKey) === sessionId;
  }

  /** Whether this process has learned (from an event, or by reading back) whether the session only watches. */
  knowsWatch(chatKey: string, sessionId: string): boolean {
    return this.readOnlyKnown.get(chatKey) === sessionId;
  }

  markReadOnly(chatKey: string, sessionId: string, readOnly: boolean): void {
    this.readOnlyKnown.set(chatKey, sessionId);
    if (readOnly) this.readOnly.set(chatKey, sessionId);
    else if (this.readOnly.get(chatKey) === sessionId) this.readOnly.delete(chatKey);
  }

  /** A new session says itself whether it only watches. */
  clearReadOnly(chatKey: string): void {
    this.readOnly.delete(chatKey);
  }

  markTerminal(chatKey: string, sessionId: string, terminal: boolean): void {
    if (terminal) this.terminalInput.set(chatKey, sessionId);
    else if (this.terminalInput.get(chatKey) === sessionId) this.terminalInput.delete(chatKey);
  }

  /** True the first time for a chat's session: the chat is to be told its terminal's registry row cannot be read. */
  firstRowHint(chatKey: string, sessionId: string): boolean {
    if (!sessionId || this.rowHinted.get(chatKey) === sessionId) return false;
    this.rowHinted.set(chatKey, sessionId);
    return true;
  }

  /** True the first time for a chat's session: the chat is to be told the connection was closed, and what its terminal has goes on. */
  firstClosed(chatKey: string, sessionId: string): boolean {
    if (this.closedTold.get(chatKey) === sessionId) return false;
    this.closedTold.set(chatKey, sessionId);
    return true;
  }

  /** The chat's record of the messages that show prompts typed at its terminal. */
  echoesOf(chatKey: string): TypedEchoes {
    const kept = this.echoes.get(chatKey) ?? new TypedEchoes();
    this.echoes.set(chatKey, kept);
    return kept;
  }

  /** What is sent to the chat's session is typed into a terminal on the machine. */
  typesIntoTerminal(chatKey: string, sessionId: string | null): boolean {
    return sessionId !== null && this.terminalInput.get(chatKey) === sessionId;
  }

  /**
   * Keep a folder typed for the buttons of the card that asks which agent (a token names it: the card can say where a session goes,
   * a tap cannot choose it). A few per chat, for an hour. `now`: wall-clock seconds.
   */
  rememberPath(chatKey: string, path: string, token: string, now: number): string {
    const kept = new Map([...(this.typed.get(chatKey) ?? [])].filter(([, v]) => v.until > now));
    kept.set(token, { path, until: now + TYPED_PATH_SECONDS });
    for (const oldest of kept.keys()) {
      if (kept.size <= TYPED_PATHS_KEPT) break;
      kept.delete(oldest);
    }
    this.typed.set(chatKey, kept);
    return token;
  }

  typedPath(chatKey: string, token: string, now: number): string | null {
    const found = this.typed.get(chatKey)?.get(token);
    return found && found.until > now ? found.path : null;
  }

  /** Remember the takeover card shown last to this chat (the previous one is replaced: only the last can start a takeover). */
  issueTicket(chatKey: string, ticket: TakeoverTicket): void {
    this.tickets.set(chatKey, ticket);
  }

  ticketOf(chatKey: string): TakeoverTicket | undefined {
    return this.tickets.get(chatKey);
  }

  /** The ticket is used: a takeover starts from that card once. */
  spendTicket(chatKey: string): void {
    this.tickets.delete(chatKey);
  }

  /** Everything known of a chat whose person unlinked (its session's reader is stopped by the caller). */
  forget(chatKey: string): void {
    this.typed.delete(chatKey);
    this.echoes.delete(chatKey);
    this.agentUnattended.delete(chatKey);
    this.readOnly.delete(chatKey);
    this.readOnlyKnown.delete(chatKey);
    this.rowHinted.delete(chatKey);
    this.closedTold.delete(chatKey);
    this.queuedPrompts.delete(chatKey);
    this.refusals.delete(chatKey);
  }
}
