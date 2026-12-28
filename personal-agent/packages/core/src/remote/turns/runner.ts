// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Reading a remote turn: from the person's message to the agent's `turn_end` (or the session's end), at most four hours (a coding
 * agent may work for hours; after that the chat stops watching, and it keeps going). A stream that drops is picked up again from
 * the last event handled. What the agent says is shown as it comes (`TurnDisplay`); a permission request gets its card; the end
 * is said in words (`outcome.ts`). Whatever ends the turn, the follower takes over from where it ended.
 */
import { ClawError, errorKind } from "../../claw/errors.js";
import { errorName } from "../../errors.js";
import { remoteAgentText } from "../../locales/remote-agents.js";
import { remoteLeads } from "../../locales/remote-leads.js";
import type { RemoteState } from "../../ports/store/remote.js";
import { type Conversation, textMessage } from "../../ports/surface.js";
import { describe } from "../connector/reasons.js";
import { type RemoteStep, type ToolUpdate, remoteStep } from "../events.js";
import {
  TERMINAL_INPUT_UNCONFIRMED,
  queuedLine,
  queuedNote,
  queuedWhy,
  recoveredLine,
  rowUnreadableLine,
} from "../lines.js";
import { RemoteTurnState } from "../turn-state.js";
import type { StatusBoard } from "../board.js";
import { type RemoteTurn, messageKey, newTurn } from "../chats.js";
import type { RemoteContext } from "../context.js";
import { type EndedWords, type Provider, credentialOf } from "../ended.js";
import { type RetractContext, drainTakenBack, takeAwayAll } from "../follow/retract.js";
import { saysModes } from "../follow/follower.js";
import type { FollowControl } from "../follow/control.js";
import { failureText, saidIn } from "../refusals.js";
import { type ChatState, isTransport } from "../state.js";
import { actionIdOf } from "../tail.js";
import { Task } from "../tasks.js";
import { ChatTurn } from "./chat-turn.js";
import type { TurnDisplay } from "./display.js";
import { LATE_BEGIN_MS, LateTurn } from "./late.js";
import { type TurnOutcome, turnOutcome } from "./outcome.js";
import { Receipts } from "./receipts.js";
import type { Signer } from "./signer.js";

/** A coding agent may work for hours; after this the chat stops watching (it keeps going). */
export const REMOTE_TURN_DEADLINE_SECONDS = 4 * 3600;
export const RECONNECT_BACKOFF_SECONDS = 1.0;
/** Events between two writes of the read position. */
export const CURSOR_EVERY = 25;
/** A stream that keeps dropping is given up after this many tries in a row. */
export const STREAM_ATTEMPTS = 4;
/** The connector's answer to a `cancel` that sent no key to the terminal: the turn there is not the chat's. */
export const NOT_INTERRUPTED = "terminal_not_interrupted";
/** Why a message waits that is the terminal's running turn (`terminal_input_queued`): the person is told so once per message. */
export const BUSY_REASONS: ReadonlySet<string> = new Set(["terminal_working", "terminal_waiting"]);
/** Why the turns of a session's messages end when the connection to it is closed: what the terminal has goes on there. */
const SESSION_CLOSED = "session_closed";

/** How the turn is shown: in the chat, or in the session card (`window-turn.ts`). */
export type DisplayFor = (request: TurnRequest, signer: Signer | null) => TurnDisplay;

/** The read gave up (the stream kept dropping, or the deadline passed): the person is told the connection was lost. */
class LostConnection extends Error {
  override readonly name = "LostConnection";
}

/** What a turn needs besides the chat: the person's credential, how to show it, and who carries what it asks. */
export interface TurnRequest {
  readonly chatKey: string;
  readonly key: string;
  readonly provider: Provider;
  readonly to: Conversation;
  readonly state: RemoteState;
  /** The person's message the turn answers (a stream answers it); undefined: shown by a progress message. */
  readonly replyTo: string | undefined;
  /** Claw's number of the prompt the turn answers, read as events come (undefined: not known, any turn end ends it). */
  readonly cmdSeq?: (() => number | undefined) | undefined;
  /** A message sent behind another one's turn into a terminal. */
  readonly behind?: boolean | undefined;
  /** The steps the session runs already when the message goes to it: shown until the next event. */
  readonly running?: readonly ToolUpdate[];
  /** What the chat is being told of the message: the turn is shown once it was (or could not be), and so stands below it. */
  readonly told?: Promise<void> | undefined;
}

export class TurnRunner {
  /** The questions on the terminal each turn's display said in the chat (by their line). */
  private readonly questionsTold = new WeakMap<TurnDisplay, Set<string>>();
  /** What the chats were told of the messages they sent into a terminal at work. */
  readonly receipts: Receipts;

  constructor(
    private readonly ctx: RemoteContext,
    private readonly state: ChatState,
    private readonly board: StatusBoard,
    private readonly follow: FollowControl,
    private readonly ended: EndedWords,
    private readonly show: (
      chatKey: string,
      sid: string,
      request: Readonly<Record<string, unknown>>,
      to: Conversation,
    ) => Promise<void>,
    private readonly displayFor: DisplayFor,
  ) {
    this.receipts = new Receipts(ctx.logger);
  }

  /** Watch the turn that is open on the chat's session. */
  start(request: TurnRequest): void {
    const turn = newTurn(request.cmdSeq);
    this.state.chats.turns.set(request.chatKey, turn);
    turn.task = new Task((signal) => this.guarded(request, turn, signal), this.ctx.logger, "a remote turn");
  }

  /** Stop reading the chat's turn; the messages waiting behind it are given up too (nothing will read their turns). */
  cancel(chatKey: string): void {
    this.state.chats.dropQueued(chatKey);
    this.state.chats.turns.get(chatKey)?.task?.cancel();
  }

  /** The machine refused a message while no turn reads the session: the person is told, when the chat was told where it is. */
  async messageRefused(chatKey: string, sid: string, cmdSeq: number, reason: string): Promise<void> {
    const lang = this.state.lang(chatKey);
    const text = remoteAgentText.in(lang).notThrough({ reason: describe(reason, lang) });
    await this.receipts.failed(chatKey, messageKey(sid, cmdSeq), text);
  }

  /** Stop reading the chat's turn only (it will have none): the turn of the next queued message, if any, is read instead. */
  stopReading(chatKey: string): void {
    this.state.chats.turns.get(chatKey)?.task?.cancel();
  }

  private async guarded(request: TurnRequest, turn: RemoteTurn, signal: AbortSignal): Promise<void> {
    try {
      if (request.told) await request.told.catch(() => undefined); // (its sender has the error)
      if (signal.aborted) return;
      await this.run(request, turn, signal);
    } catch (error) {
      if (signal.aborted) return;
      const ref = this.ctx.errors.newRef();
      this.ctx.logger.error("remote turn failed", { ref, error: errorName(error) });
      const words = remoteAgentText.in(this.state.lang(request.chatKey));
      await request.to.send(textMessage(words.watchFailed({ ref })));
    } finally {
      if (this.state.chats.turns.get(request.chatKey) === turn) this.state.chats.turns.delete(request.chatKey);
      this.over(request);
    }
  }

  /**
   * The turn is over: the turn of the oldest message sent behind it is read next (it runs on the machine now), or, with none
   * waiting, what the agent says next is followed from where the turn ended.
   */
  private over(request: TurnRequest): void {
    const { chatKey } = request;
    for (let next = this.state.chats.takeQueued(chatKey); next; next = this.state.chats.takeQueued(chatKey)) {
      if (next.start()) return;
    }
    this.follow.ensure(chatKey);
    this.board.touchStatus(chatKey, request.to);
  }

  private display(request: TurnRequest): { display: TurnDisplay; signer: Signer | null } {
    const signer = this.state.direct(request.chatKey) ? this.board.signerOf(request.chatKey, request.state) : null;
    return { display: this.displayFor(request, signer), signer };
  }

  private async run(request: TurnRequest, turn: RemoteTurn, signal: AbortSignal): Promise<void> {
    const { chatKey, to, state } = request;
    const made = this.display(request);
    const signer = made.signer;
    // (a message sent behind another may be over already, taken in by that one's turn: nothing is opened for it until it shows)
    const display =
      request.behind === true && made.display instanceof ChatTurn
        ? new LateTurn(made.display, (cut) => this.ctx.clock.sleep(LATE_BEGIN_MS, cut))
        : made.display;
    turn.display = display;
    display.begin();
    for (const tool of request.running ?? []) {
      turn.before.set(tool.id, tool);
      display.progress(remoteStep({ tool }));
    }
    const sid = state.sessionId ?? "";
    const fold = new RemoteTurnState(this.ctx.errors, request.cmdSeq, (seq) => {
      this.state.chats.promptEnded(sid, seq);
    });
    const cursor = this.ctx.remoteState.getRemote(chatKey)?.cursor ?? ""; // (read again: a catch-up starts where the chat left off)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(REMOTE_TURN_DEADLINE_SECONDS * 1000)]);
    try {
      await this.read(request, display, fold, cursor, deadline);
    } catch (error) {
      if (signal.aborted) {
        display.close(true); // cancelled (the machine was disconnected, or the stop could not reach it): only its progress goes
        return;
      }
      await this.failed(request, display, error);
      return;
    }
    if (fold.closed !== null) {
      // (before the answer goes out: a failed send must not leave a turn open that has ended)
      this.follow.detach(chatKey);
      this.board.touchStatus(chatKey, to, "ended", state);
    } else {
      this.ctx.remoteState.setRemoteTurn(chatKey, sid, false);
    }
    const outcome = await this.outcomeOf(request, turn, fold, signer);
    display.tail = outcome.tail;
    // The answer and nothing under it: the system operations are on the status card, never a card per turn.
    await display.finish(outcome.parts, { ai: outcome.ai, ...(signer ? { replies: signer.replies } : {}) });
    if (this.state.chats.queuedCount(chatKey) > 0) await display.handOver?.(); // (the next turn follows at once)
  }

  /** How the turn ended, in the messages that say it. */
  private async outcomeOf(
    request: TurnRequest,
    turn: RemoteTurn,
    fold: RemoteTurnState,
    signer: Signer | null,
  ): Promise<TurnOutcome> {
    const { chatKey, state } = request;
    const sid = state.sessionId ?? "";
    const mine = request.cmdSeq?.();
    const neverRan = fold.refused || turn.waitsForTerminal;
    if (mine !== undefined) {
      this.state.chats.promptEnded(sid, mine); // (a machine may not name whose turn ended)
      const message = messageKey(sid, mine);
      if (neverRan)
        await this.receipts.drop(chatKey, message); // (the end says what became of it)
      else await this.receipts.ran(chatKey, message, remoteAgentText.in(this.state.lang(chatKey)).inTerminal);
    }
    const typed = this.state.typesIntoTerminal(chatKey, state);
    const closed = fold.stopReason === "error" && fold.note === SESSION_CLOSED;
    const goesOn = typed && closed && !neverRan && !turn.stopRequested;
    return turnOutcome(
      {
        answer: fold.answer,
        stopReason: fold.stopReason,
        note: fold.note,
        closed: fold.closed,
        stopRequested: turn.stopRequested,
        // (of several messages the terminal has when the connection is closed, the first says so)
        folded: fold.folded || (goesOn && !this.state.chats.firstClosed(chatKey, sid)),
        goesOn,
        wholeReply: fold.keepsEnd,
      },
      {
        label: state.agentLabel,
        host: state.host,
        lang: this.state.lang(chatKey),
        typed,
        splitErrorTail: (text) => this.ctx.errors.splitErrorTail(text),
        withhold: (detail) => this.ctx.errors.withhold("remote_turn_failed", detail, { session: state.sessionId }),
        sessionEnded: (reason) =>
          this.ended.sessionEnded(chatKey, request.key, request.provider, state.connectorId, reason),
        turnIncomplete: (code) =>
          this.ended.said(
            chatKey,
            code === TERMINAL_INPUT_UNCONFIRMED ? remoteLeads.inputUnconfirmed : remoteLeads.turnIncomplete,
            request.key,
            request.provider,
            state.connectorId,
            code,
          ),
        ...(signer ? { sign: (parts: string[]) => signer.later(parts) } : {}),
      },
    );
  }

  /** The turn could not be read to its end: the session is gone, Claw refused, or the connection was lost. */
  private async failed(request: TurnRequest, display: TurnDisplay, error: unknown): Promise<void> {
    const lang = this.state.lang(request.chatKey);
    if (error instanceof ClawError) {
      display.close();
      if (error.status === 404 || error.status === 403) {
        // the session is gone (closed with its machine, or deleted)
        this.follow.detach(request.chatKey);
        await display.finish([saidIn(lang, "sessionGone")], { ai: false });
      } else {
        await display.finish([failureText(error, this.ctx.errors, this.ctx.clock.epochMs() / 1000, lang)], {
          ai: false,
        });
      }
      return;
    }
    if (error instanceof LostConnection || isTransport(error) || isTimeout(error)) {
      await display.finish([remoteAgentText.in(lang).lostConnection], { ai: false });
      return;
    }
    display.close(true);
    throw error;
  }

  /**
   * Read the session's events from the cursor until the turn ends or the session closes; a stream that drops is picked up again
   * from the last event handled (the server replays what is stored after it).
   */
  private async read(
    request: TurnRequest,
    display: TurnDisplay,
    fold: RemoteTurnState,
    from: string,
    signal: AbortSignal,
  ): Promise<void> {
    const sid = request.state.sessionId ?? "";
    const reading = { cursor: from, handled: 0, came: false };
    let failures = 0;
    while (!isOver(fold)) {
      reading.came = false;
      try {
        await this.readStream(request, display, fold, reading, signal);
      } catch (error) {
        if (signal.aborted || !droppable(error)) throw error;
        this.ctx.logger.warn("remote stream dropped", { error: errorKind(error) });
      } finally {
        if (cameIn(reading)) failures = 0; // (an event came: the failures in a row start again)
        if (reading.cursor) this.ctx.remoteState.setRemoteCursor(request.chatKey, sid, reading.cursor);
      }
      if (isOver(fold)) return;
      failures += 1;
      if (failures >= STREAM_ATTEMPTS) throw new LostConnection("stream kept dropping");
      await (this.ctx.paceClock ?? this.ctx.clock).sleep(RECONNECT_BACKOFF_SECONDS * failures * 1000, signal);
    }
  }

  /** One stream, read until it ends or the turn does. */
  private async readStream(
    request: TurnRequest,
    display: TurnDisplay,
    fold: RemoteTurnState,
    reading: { cursor: string; handled: number; came: boolean },
    signal: AbortSignal,
  ): Promise<void> {
    const sid = request.state.sessionId ?? "";
    const credential = await credentialOf(request.key, request.provider);
    for await (const event of this.ctx.claw.stream(credential, sid, reading.cursor || undefined, signal)) {
      reading.came = true;
      if (event.id) reading.cursor = event.id;
      await this.apply(request, fold.feed(event), display, signal);
      reading.handled += 1;
      if (event.id && reading.handled % CURSOR_EVERY === 0)
        this.ctx.remoteState.setRemoteCursor(request.chatKey, sid, event.id);
      if (isOver(fold)) break;
    }
  }

  private async apply(
    request: TurnRequest,
    step: RemoteStep,
    display: TurnDisplay,
    signal: AbortSignal,
  ): Promise<void> {
    if (step.replay) return;
    const { chatKey, to } = request;
    const sid = request.state.sessionId ?? "";
    const turn = this.state.chats.turns.get(chatKey);
    noteWaiting(turn, step, isOwnWait(step, request.cmdSeq?.()));
    await this.sayRefused(request, step, display);
    if (step.queued !== null) await this.showWait(request, step, display);
    else display.progress(step);
    if (turn !== undefined && step.tool !== null) endBefore(turn.before, step.tool, display);
    await this.terminalNotes(chatKey, sid, to, step, display, signal);
    if (step.readOnly !== null) this.state.learned(chatKey, sid, step.readOnly, step.terminal === true);
    if (saysModes(step)) this.ctx.remoteState.setRemoteModes(chatKey, sid, step);
    if (step.permission !== null) {
      display.movedOn?.(); // (its card goes below the turn's stream: the answer must come below it too)
      await this.show(chatKey, sid, step.permission, to);
    }
    // answered somewhere else (or it ran out on the machine): the card is dead
    if (step.resolved !== null) this.ctx.permissions.closeRemotePermission(sid, actionIdOf(step.resolved), "decided");
    if (step.recovered !== null && (step.recovered.continuing || !step.recovered.interrupted)) {
      // (a turn the restart ended says so as its own end, which comes next)
      await this.sayRecovered(chatKey, to, step.recovered.interrupted, step.recovered.continuing, display);
    }
  }

  /**
   * A command the connector refused while this turn is read: another message than the turn's own (whose end says so), or a Stop
   * that interrupted nothing.
   */
  private async sayRefused(request: TurnRequest, step: RemoteStep, display: TurnDisplay): Promise<void> {
    const rejected = step.rejected;
    if (rejected === null || (rejected.type === "prompt" && rejected.cmdSeq === request.cmdSeq?.())) return;
    if (rejected.type === "prompt" && rejected.cmdSeq !== null)
      await this.queuedRefused(request, rejected.cmdSeq, rejected.reason, display);
    else if (rejected.type === "cancel" && rejected.reason === NOT_INTERRUPTED)
      await this.sayNotInterrupted(request.chatKey, request.to, display);
  }

  /** What the terminal's own doing says to the chat while this turn reads the session: a prompt it took back, a registry row it cannot read. */
  private async terminalNotes(
    chatKey: string,
    sid: string,
    to: Conversation,
    step: RemoteStep,
    display: TurnDisplay,
    signal: AbortSignal,
  ): Promise<void> {
    await this.takeBackAgain(chatKey, to, signal); // (earlier ones that stay, first: a retraction of this event is not tried twice at once)
    if (step.retracted !== null) await this.takeBack(chatKey, to, step.retracted, signal);
    if (step.rowUnreadable) await this.sayRowUnreadable(chatKey, sid, to, display);
  }

  /**
   * The terminal took back a prompt the chat showed (said while this turn reads the session, so the follower does not hear it): the
   * message that shows it goes now, in one try; what stays is tried again by the follower, at its next events.
   */
  private async takeBack(chatKey: string, to: Conversation, prompt: string, signal: AbortSignal): Promise<void> {
    const echoes = this.state.chats.echoesOf(chatKey);
    if (!echoes.takeBack(prompt)) return;
    await takeAwayAll(echoes, prompt, to, 1, this.retractContext(chatKey, signal));
  }

  /** One more try, at an event of the turn, at the messages of prompts the terminal took back that could not be taken away yet. */
  private async takeBackAgain(chatKey: string, to: Conversation, signal: AbortSignal): Promise<void> {
    const echoes = this.state.chats.echoesOf(chatKey);
    if (echoes.pending().size === 0) return;
    await drainTakenBack(echoes, to, this.retractContext(chatKey, signal));
  }

  /** What taking a message away needs here: the turn being cancelled gives up what waits (the message stays kept for the follower). */
  private retractContext(chatKey: string, cutOff: AbortSignal): RetractContext {
    return { clock: this.ctx.clock, logger: this.ctx.logger, lang: () => this.state.lang(chatKey), cutOff };
  }

  /** A Stop that sent no key: the turn in the terminal goes on, so this one is not a stopped one any more. */
  private async sayNotInterrupted(chatKey: string, to: Conversation, display: TurnDisplay): Promise<void> {
    const turn = this.state.chats.turns.get(chatKey);
    if (turn) turn.stopRequested = false;
    display.movedOn?.();
    try {
      await to.send(textMessage(describe(NOT_INTERRUPTED, this.state.lang(chatKey))));
    } catch (error) {
      this.ctx.logger.warn("that the stop interrupted nothing could not be told", { error: errorName(error) });
    }
  }

  /**
   * A message sent behind this turn was refused on the machine before it ran: it waits no more, and the person is told. One whose
   * send has not answered yet has no number to match: the refusal is kept for that send (`Prompts.queueBehind`).
   */
  private async queuedRefused(
    request: TurnRequest,
    cmdSeq: number,
    reason: string,
    display: TurnDisplay,
  ): Promise<void> {
    const { chatKey, to } = request;
    const message = messageKey(request.state.sessionId, cmdSeq);
    const taken = this.state.chats.takeQueuedSeq(chatKey, cmdSeq) !== undefined;
    // (one no turn here is read for, too: it was sent before the chat left the session and came back)
    if (!taken && !this.receipts.has(chatKey, message)) {
      this.state.chats.noteRefusal(chatKey, message, reason);
      return;
    }
    display.movedOn?.();
    const lang = this.state.lang(chatKey);
    const words = remoteAgentText.in(lang);
    const why = { reason: describe(reason, lang) };
    if (this.state.typesIntoTerminal(chatKey, this.state.attached(chatKey)))
      return this.receipts.failed(chatKey, message, words.notThrough(why), to);
    try {
      await to.send(textMessage(words.queuedRefused(why)));
    } catch (error) {
      this.ctx.logger.warn("that a queued message was refused could not be told", { error: errorName(error) });
    }
  }

  /**
   * Where a message for the terminal is, as its connector says it. This turn's own message: why it waits, in the turn's live view and
   * on the session card (a short line in the floating status), and nothing of a wait once the terminal has it. Another message's wait
   * is not this turn's: only that message's text says it (`sayWait`).
   */
  private async showWait(request: TurnRequest, step: RemoteStep, display: TurnDisplay): Promise<void> {
    const lang = this.state.lang(request.chatKey);
    const reason = step.queued ?? "";
    const note = queuedNote(reason, step.dialog, lang);
    if (isOwnWait(step, request.cmdSeq?.())) {
      const shown = step.queuedHeld ? { note: "", waitLine: "" } : { note, waitLine: queuedLine(reason, lang) };
      display.progress({ ...step, ...shown });
    }
    // (what a question asks: whole in the chat, when the display does not show it whole)
    const asks = reason === "terminal_dialog" && !step.queuedHeld && !display.showsWaits;
    // (only a wait the connector ties to a message is said of it)
    if (step.queuedSeq !== null && request.cmdSeq?.() !== undefined)
      await this.sayWait(request, step, step.queuedSeq, display, asks);
    else if (asks) await this.sayQuestion(display, note, request.to);
  }

  /**
   * ... in the chat, as the message's one text: of this turn's own when the terminal is at work, when a question there needs an answer
   * (`asks`), and when the chat was told of the message already; of another message always.
   */
  private async sayWait(
    request: TurnRequest,
    step: RemoteStep,
    cmdSeq: number,
    display: TurnDisplay,
    asks: boolean,
  ): Promise<void> {
    const { chatKey, to } = request;
    const lang = this.state.lang(chatKey);
    const reason = step.queued ?? "";
    const words = remoteAgentText.in(lang);
    let text = words.notInTerminalYet({ why: queuedWhy(reason, lang) });
    if (step.queuedHeld) text = words.inTerminal;
    else if (reason === "terminal_dialog") text = queuedNote(reason, step.dialog, lang);
    const message = messageKey(request.state.sessionId, cmdSeq);
    if (cmdSeq !== request.cmdSeq?.()) return this.receipts.note(chatKey, message, text, step.queuedHeld);
    if (!this.receipts.has(chatKey, message)) {
      if (!asks && !BUSY_REASONS.has(reason)) return;
      display.movedOn?.(); // (said below the turn's stream: its answer must come below this too)
    }
    await this.receipts.tell(chatKey, to, message, text, step.queuedHeld);
  }

  /**
   * What a question on the terminal asks, while the message waits for it: said in the chat once per question and turn (the stream's
   * floating status has room for a few characters only, and the person must answer it at the terminal before anything runs).
   */
  private async sayQuestion(display: TurnDisplay, line: string, to: Conversation): Promise<void> {
    const told = this.questionsTold.get(display) ?? new Set<string>();
    if (told.has(line)) return;
    told.add(line);
    this.questionsTold.set(display, told);
    display.movedOn?.();
    try {
      await to.send(textMessage(line));
    } catch (error) {
      this.ctx.logger.warn("what the terminal's question asks could not be told", { error: errorName(error) });
    }
  }

  /** Once per attach: the terminal's registry row cannot be read, and a restart of it there makes it known again. */
  private async sayRowUnreadable(chatKey: string, sid: string, to: Conversation, display: TurnDisplay): Promise<void> {
    if (!this.state.chats.firstRowHint(chatKey, sid)) return;
    display.movedOn?.();
    try {
      await to.send(textMessage(rowUnreadableLine(this.state.lang(chatKey))));
    } catch (error) {
      this.ctx.logger.warn("that the terminal's registry row cannot be read could not be told", {
        error: errorName(error),
      });
    }
  }

  private async sayRecovered(
    chatKey: string,
    to: Conversation,
    interrupted: boolean,
    continuing: boolean,
    display: TurnDisplay,
  ): Promise<void> {
    const state = this.ctx.remoteState.getRemote(chatKey);
    if (!state?.sessionId) return;
    display.movedOn?.();
    try {
      const line = recoveredLine(state.agentLabel, state.host, this.state.lang(chatKey), interrupted, continuing);
      await to.send(textMessage(line));
    } catch (error) {
      this.ctx.logger.warn("that the remote session is back could not be told", { error: errorName(error) });
    }
  }
}

/** The wait is of the turn's own message `mine` (or of one the connector, or Claw, does not name). */
function isOwnWait(step: RemoteStep, mine: number | undefined): boolean {
  return step.queuedSeq === null || mine === undefined || step.queuedSeq === mine;
}

/** Whether the turn's message still waits for the machine's terminal (for a detach to know): not one the terminal has (`held`). */
function noteWaiting(turn: RemoteTurn | undefined, step: RemoteStep, own: boolean): void {
  if (turn === undefined) return;
  if (step.queued !== null) {
    if (own) turn.waitsForTerminal = !step.queuedHeld;
  } else if (step.finished) {
    if (step.stopReason === "end_turn") turn.waitsForTerminal = false; // (one that ends otherwise while it waits never ran)
  } else if (step.chunk || step.tool || step.permission || step.typed !== null || step.started) {
    turn.waitsForTerminal = false; // (anything of a turn under way: the message is no longer waiting)
  }
}

/**
 * The steps that ran when the turn began (`before`) are over once another one begins: the session may never say so of one that was
 * cut off, and it must not be shown for the rest of the turn.
 */
function endBefore(before: Map<string, ToolUpdate>, tool: ToolUpdate, display: TurnDisplay): void {
  if (before.delete(tool.id)) return; // (it is the turn's own to follow now)
  for (const old of before.values()) display.progress(remoteStep({ tool: { ...old, status: "completed" } }));
  before.clear();
}

/** Read through a function: the stream sets it while this waits. */
function cameIn(reading: { readonly came: boolean }): boolean {
  return reading.came;
}

function isOver(fold: RemoteTurnState): boolean {
  return fold.closed !== null || fold.ended;
}

/** A stream that dropped is read again; a refusal that says the session is not readable is not. */
function droppable(error: unknown): boolean {
  if (error instanceof ClawError) return ![401, 403, 404].includes(error.status);
  return isTransport(error);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}
