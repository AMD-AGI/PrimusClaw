// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A message for the agent, and the Stop button of its session. A message reads its own turn: the read position is moved to the end
 * of the session's events first (what the agent said on its own before it is the follower's, said first and apart). A session that
 * only watches a terminal's conversation takes no message. A message sent while the chat's turn still runs goes to the session at
 * once and waits there behind that turn, as Claude Code queues what is typed while it works: the person is told it is queued (one
 * typed into a terminal: that it is there, `turns/receipts.ts`), and its turn is read right after the one in front (`TurnRunner`).
 * The session's Stop button stops the running turn and gives up the messages waiting behind it (the machine drops them too);
 * `/stop` is the assistant's own and does neither.
 */
import { ClawError } from "../claw/errors.js";
import { errorName } from "../errors.js";
import { remoteAgentText } from "../locales/remote-agents.js";
import type { RemoteState } from "../ports/store/remote.js";
import type { JsonObject } from "../json.js";
import { type Conversation, type FetchedFile, textMessage } from "../ports/surface.js";
import { READ_ONLY_REASONS, sessionTitle, terminalClosedLine } from "./lines.js";
import { describe } from "./connector/reasons.js";
import type { StatusBoard } from "./board.js";
import type { RemoteContext } from "./context.js";
import type { ToolUpdate } from "./events.js";
import type { Provider } from "./ended.js";
import type { FollowControl } from "./follow/control.js";
import { failureText, idempotencyKey, saidIn } from "./refusals.js";
import type { SessionStarts } from "./sessions.js";
import { QUEUED_PROMPTS_MAX, type QueuedPrompt, type RemoteTurn, messageKey } from "./chats.js";
import { type ChatState, isTransport } from "./state.js";
import type { TurnRequest, TurnRunner } from "./turns/runner.js";
import type { Watches } from "./watches.js";
import type { SentFrom } from "./window/view.js";

/** One message for the agent. */
export interface Prompt {
  readonly chatKey: string;
  readonly key: string;
  readonly to: Conversation;
  readonly provider: Provider;
  readonly text: string;
  /** The channel's id of the message (one key per message: a redelivered one queues one prompt). */
  readonly messageId: string;
  /** Where it was typed (`card`: the session card's box); '' works it out (a reply quoting the card, or the chat box). */
  readonly source: SentFrom;
  /** The message replies quoting this chat's session card. */
  readonly quotesWindow: boolean;
  /** Files the machine saves and names in the prompt (its agent `takesFiles`). */
  readonly files?: readonly FetchedFile[];
}

/** `bytes` as base64 (the wire's `prompt.files[].data`). */
export function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

/** Two presses of Stop within this time are one press that came twice. */
const SAME_PRESS_MS = 5000;

/** The prompt command: the words, and the files as the wire carries them (`prompt.files`). */
function promptBody(p: Prompt): JsonObject {
  const files = (p.files ?? []).map((f) => ({ name: f.name, media_type: f.mediaType, data: base64Of(f.bytes) }));
  return { type: "prompt", text: p.text, ...(files.length ? { files } : {}) };
}

export class Prompts {
  constructor(
    private readonly ctx: RemoteContext,
    private readonly state: ChatState,
    private readonly board: StatusBoard,
    private readonly follow: FollowControl,
    private readonly starts: SessionStarts,
    private readonly runner: TurnRunner,
    private readonly watches: Watches,
  ) {}

  private say(to: Conversation, text: string): Promise<void> {
    return to.send(textMessage(text));
  }

  /** Plain text from a chat that is attached: it is the agent's, not the assistant's. */
  async prompt(p: Prompt): Promise<void> {
    const first = this.state.attached(p.chatKey);
    if (first === null) return;
    const source: SentFrom = p.source || (first.window === "card" && p.quotesWindow ? "quote" : "chat");
    if (this.state.watches(p.chatKey, first)) return this.watched(p, first);
    if (this.state.chats.turns.has(p.chatKey)) return this.queueBehind(p, first, source);
    // (a session still being opened keeps its watch: that is what says the chat is connected, or could not be)
    if (this.state.chats.opening.get(p.chatKey) !== first.sessionId) this.watches.cancel(p.chatKey);
    const followed = await this.follow.stop(p.chatKey); // what the agent said on its own is said first, apart from this turn
    const state = this.state.attached(p.chatKey) ?? first; // (a turn end it read closed an open turn)
    if (state.turnOpen) return this.lostTrack(p, state);
    const running = followed?.running() ?? (await this.skipBacklog(p.chatKey, p.key, state));
    if (typeof running === "string") {
      this.follow.ensure(p.chatKey); // (nothing was sent)
      return this.say(p.to, running);
    }
    if (await this.state.knownWatch(p.chatKey, p.key, state)) {
      // (one this process had not read back yet: it restarted)
      this.follow.ensure(p.chatKey);
      this.board.touchStatus(p.chatKey, p.to, "watching");
      return this.say(p.to, this.state.readOnlyLine(p.chatKey));
    }
    await this.sendNow(p, state, source, running);
  }

  /** The message goes to the session, on which no turn of the chat is read, and its turn is read. */
  private async sendNow(
    p: Prompt,
    state: RemoteState,
    source: SentFrom,
    running: readonly ToolUpdate[],
  ): Promise<void> {
    const atWork = this.atWork(p.chatKey, state, running);
    const sent = await this.send(p, state);
    if (!sent) return;
    const told = atWork && !sent.duplicate ? this.inTerminal(p, state, sent.cmdSeq) : undefined;
    // (at once, not when the chat was told: a message that comes meanwhile is one behind this one)
    this.started(p, state, source, { cmdSeq: () => sent.cmdSeq, running, told });
    await told;
  }

  /** A turn this process lost track of (it restarted) is open: how it ends is shown, answer included. */
  private async lostTrack(p: Prompt, state: RemoteState): Promise<void> {
    await this.say(p.to, saidIn(this.state.lang(p.chatKey), "lostTrack"));
    this.runner.start({
      chatKey: p.chatKey,
      key: p.key,
      provider: p.provider,
      to: p.to,
      state,
      replyTo: p.messageId || undefined,
    });
  }

  /**
   * The chat's messages are typed into a terminal that is at work: on a step, or on messages of this chat whose turns are not over
   * (sent before the chat left the session and came back, or let go of by a stop). A message typed there now is read during that
   * work, and nothing else shows it: the connector says so of the first of its messages only.
   */
  private atWork(chatKey: string, state: RemoteState, running: readonly ToolUpdate[]): boolean {
    const typed = this.state.typesIntoTerminal(chatKey, state);
    return typed && (running.length > 0 || this.state.chats.promptsOpen(state.sessionId));
  }

  /** The person is told that the message Claw just took is in the terminal, or that it waits as the one in front does. */
  private async inTerminal(
    p: Prompt,
    state: RemoteState,
    cmdSeq: number | undefined,
    frontWaits = false,
  ): Promise<void> {
    const words = remoteAgentText.in(this.state.lang(p.chatKey));
    const text = frontWaits ? words.notInTerminalYet({ why: words.frontWaits }) : words.inTerminal;
    // (a Claw that gave it no number: nothing more can be said of it)
    if (cmdSeq === undefined) return this.say(p.to, text);
    await this.runner.receipts.tell(p.chatKey, p.to, messageKey(state.sessionId, cmdSeq), text);
  }

  /**
   * A message while the chat's turn runs: sent to the session now (Claw keeps it in order; the machine runs it once the turn in
   * front has ended), and its turn is read after that one. It is put in the queue before it is sent: the turn in front may end
   * while the send is on its way, and its turn must be read from where that one ended, not by the follower. Refused only past what
   * the machine queues.
   */
  private async queueBehind(p: Prompt, state: RemoteState, source: SentFrom): Promise<void> {
    const text = remoteAgentText.in(this.state.lang(p.chatKey));
    const typed = this.state.typesIntoTerminal(p.chatKey, state);
    const waiting = this.state.chats.queuedCount(p.chatKey);
    if (this.state.chats.queuedMessage(p.chatKey, p.messageId)) return; // (redelivered: it is queued, and was said so)
    // (the person's message is in the chat below the running turn's stream now: that turn's answer must come below it, whole)
    this.state.chats.movedOn(p.chatKey);
    if (waiting >= QUEUED_PROMPTS_MAX) return this.say(p.to, text.queueFull({ n: QUEUED_PROMPTS_MAX, typed }));
    const sid = state.sessionId;
    let cmdSeq: number | undefined = undefined; // (Claw's number of it, once the send has answered)
    let reader: RemoteTurn | undefined;
    const queued: QueuedPrompt = {
      messageId: p.messageId,
      get cmdSeq() {
        return cmdSeq;
      },
      start: () => {
        const now = this.state.attached(p.chatKey);
        if (now?.sessionId !== sid) return false; // (the chat left that session meanwhile)
        this.started(p, now, source, { cmdSeq: () => cmdSeq, behind: this.state.typesIntoTerminal(p.chatKey, now) });
        reader = this.state.chats.turns.get(p.chatKey);
        return true;
      },
    };
    this.state.chats.enqueue(p.chatKey, queued);
    const sent = await this.send(p, state);
    if (sent) cmdSeq = sent.cmdSeq;
    // (refused on the machine before the send answered: the refusal went by while it had no number)
    const refused = cmdSeq === undefined ? undefined : this.state.chats.takeRefusal(p.chatKey, messageKey(sid, cmdSeq));
    // Not sent, a redelivery of a message Claw already has (its turn is read already), or refused: it waits no more, and a reader
    // started for it meanwhile would wait for a turn that never comes.
    if (!sent || sent.duplicate || refused !== undefined) {
      if (!this.state.chats.removeQueued(p.chatKey, queued)) this.dropReader(p.chatKey, state, reader);
      if (refused !== undefined) await this.say(p.to, this.refusedLine(p.chatKey, typed, refused));
      return;
    }
    if (reader) return; // (the turn in front ended while it was sent: its own turn is read already)
    if (!this.state.chats.isQueued(p.chatKey, queued)) return; // (a Stop or a detach meanwhile gave it up, and said so)
    if (source === "card") this.state.view(p.chatKey, state).draft = ""; // (taken: the card's box is empty again)
    // (typed at once whatever runs there: it is in the terminal, not queued here, unless the one in front could not be typed yet)
    if (typed) await this.inTerminal(p, state, cmdSeq, this.state.chats.turns.get(p.chatKey)?.waitsForTerminal);
    else await this.say(p.to, text.queuedBehind({ n: waiting + 1 }));
  }

  /** The turn `reader` reads never comes: it is let go of, while it is still the one the chat has. */
  private dropReader(chatKey: string, state: RemoteState, reader: RemoteTurn | undefined): void {
    if (reader === undefined || this.state.chats.turns.get(chatKey) !== reader) return;
    this.closeTurn(chatKey, state);
    this.runner.stopReading(chatKey);
  }

  /** What a message the machine refused before it ran is told. */
  private refusedLine(chatKey: string, typed: boolean, reason: string): string {
    const lang = this.state.lang(chatKey);
    const text = remoteAgentText.in(lang);
    return (typed ? text.notThrough : text.queuedRefused)({ reason: describe(reason, lang) });
  }

  /** The terminal is using the session: what is typed here is answered, never sent. */
  private async watched(p: Prompt, state: RemoteState): Promise<void> {
    const lang = this.state.lang(p.chatKey);
    if (await this.state.watchOver(p.key, state)) {
      // (its end came while the chat could not be told: muted hours)
      this.follow.detach(p.chatKey);
      return this.say(p.to, terminalClosedLine(lang, this.ctx.settings.botName));
    }
    await this.say(p.to, this.state.readOnlyLine(p.chatKey));
  }

  /**
   * The prompt to Claw, with Claw's number of it (`duplicate`: Claw had this message already, a redelivery); false (and the person
   * told why) when it did not go.
   */
  private async send(
    p: Prompt,
    state: RemoteState,
  ): Promise<{ readonly cmdSeq: number | undefined; readonly duplicate: boolean } | false> {
    const lang = this.state.lang(p.chatKey);
    const sid = state.sessionId ?? "";
    let out: JsonObject;
    try {
      const keys = {
        sha1Hex: (text: string) => this.ctx.digestHex("sha1", text),
        hexId: () => this.ctx.random.hexId(),
      };
      out = await this.ctx.claw.command(p.key, sid, promptBody(p), idempotencyKey(keys, p.chatKey, p.messageId));
      this.ctx.sessionNames.titleRemoteSession(sid, sessionTitle(p.text)); // (a new session is named by its first words)
    } catch (error) {
      if (error instanceof ClawError && error.status === 409 && READ_ONLY_REASONS.includes(error.code)) {
        // (a watch this process did not know of: it restarted)
        this.state.chats.markReadOnly(p.chatKey, sid, true);
        this.follow.ensure(p.chatKey);
        this.board.touchStatus(p.chatKey, p.to, "watching");
        await this.say(p.to, this.state.readOnlyLine(p.chatKey));
        return false;
      }
      if (error instanceof ClawError && error.status === 409 && error.code === "session_closed") {
        // A session that has ended takes no prompt, and the chat may not have been told: it leaves the session here.
        this.follow.detach(p.chatKey);
        await this.say(
          p.to,
          `${this.failure(error, p.chatKey)} ${remoteAgentText.in(lang).backToBot({ bot: this.ctx.settings.botName })}`,
        );
        return false;
      }
      if (!(error instanceof ClawError) && !isTransport(error)) throw error;
      this.follow.ensure(p.chatKey); // (nothing was sent: no turn will read the session, so the reader goes on)
      await this.say(p.to, error instanceof ClawError ? this.failure(error, p.chatKey) : saidIn(lang, "unreachable"));
      return false;
    }
    // (Claw has the prompt: telling the person of its files is no part of sending it, and a failure to tell them is
    // no failure to send)
    await this.filesTaken(p, out);
    return this.taken(sid, out);
  }

  /** What Claw answered of a prompt it took for the session `sid`, noted as one whose turn is not over yet. */
  private taken(sid: string, out: JsonObject): { readonly cmdSeq: number | undefined; readonly duplicate: boolean } {
    const seq = out["cmd_seq"];
    const cmdSeq = typeof seq === "number" && Number.isSafeInteger(seq) ? seq : undefined;
    const duplicate = out["duplicate"] === true;
    if (cmdSeq !== undefined && !duplicate) this.state.chats.promptSent(sid, cmdSeq);
    return { cmdSeq, duplicate };
  }

  /**
   * A Claw that knows no `files` field took the words and dropped the files unread: the person is told. A repeat of a
   * prompt Claw already has (`duplicate`) says nothing: the first send's answer was where they were told, and a
   * redelivered message is never told twice.
   */
  private async filesTaken(p: Prompt, out: JsonObject): Promise<void> {
    const sent = p.files?.length ?? 0;
    if (sent === 0 || out["files"] === sent || out["duplicate"] === true) return;
    try {
      await this.say(p.to, saidIn(this.state.lang(p.chatKey), "filesNotTaken"));
    } catch (error) {
      this.ctx.logger.warn("the chat could not be told a session prompt's files were not taken", {
        files: sent,
        error: errorName(error),
      });
    }
  }

  private failure(error: ClawError, chatKey: string): string {
    return failureText(error, this.ctx.errors, this.ctx.clock.epochMs() / 1000, this.state.lang(chatKey));
  }

  private started(
    p: Prompt,
    state: RemoteState,
    source: SentFrom,
    how: Pick<TurnRequest, "cmdSeq" | "behind" | "running" | "told">,
  ): void {
    this.ctx.remoteState.setRemoteTurn(p.chatKey, state.sessionId ?? "", true);
    const view = this.state.view(p.chatKey, state); // (every message that went to the session is what the card says was sent)
    view.sent = p.text;
    view.sentFrom = source;
    view.note = "";
    if (source === "card") view.draft = ""; // (sent: the box is empty again)
    this.runner.start({
      chatKey: p.chatKey,
      key: p.key,
      provider: p.provider,
      to: p.to,
      state,
      replyTo: p.messageId || undefined,
      ...how,
    });
    this.board.touchStatus(p.chatKey, p.to, "working", undefined, true);
  }

  /**
   * Move the read position to the end of the session's events, so a turn reads its own and nothing the agent wrote before. The steps
   * that run there when it was moved; otherwise the sentence for the person (the end could not be read, or the session is gone: the
   * chat leaves it).
   */
  private async skipBacklog(chatKey: string, key: string, state: RemoteState): Promise<readonly ToolUpdate[] | string> {
    const lang = this.state.lang(chatKey);
    const sid = state.sessionId ?? "";
    try {
      const tail = await this.starts.tail(key, sid);
      if (tail.cursor) this.ctx.remoteState.setRemoteCursor(chatKey, sid, tail.cursor);
      return tail.steps;
    } catch (error) {
      if (error instanceof ClawError && (error.status === 404 || error.status === 403)) {
        this.ctx.logger.info("the session is gone: the chat leaves it", { status: error.status });
        this.follow.detach(chatKey);
        return saidIn(lang, "sessionGone");
      }
      if (!(error instanceof ClawError) && !isTransport(error) && !(error instanceof SyntaxError)) throw error;
      this.ctx.logger.info("the end of the session's events could not be read before a message");
      return saidIn(lang, "unreachableTail");
    }
  }

  /**
   * The Stop button of session `sessionId`'s own card or row: its machine is told to cancel what runs there. Returns the line that
   * says what came of it. This is the only way to it: `/stop` is the assistant's own and never comes here.
   */
  async stop(chatKey: string, key: string, sessionId: string): Promise<string> {
    const lang = this.state.lang(chatKey);
    const words = remoteAgentText.in(lang);
    const first = this.state.attached(chatKey);
    const watched = first?.sessionId === sessionId && (await this.state.knownWatch(chatKey, key, first));
    const state = this.state.attached(chatKey); // (read again: the chat may have left the session, or be on another one now)
    if (state === null) return words.notAttachedCard;
    if (state.sessionId !== sessionId) return words.otherSessionCard;
    if (watched) return words.stopReadOnly; // the terminal runs it: only the terminal stops it
    const turn = this.state.chats.turns.get(chatKey);
    const nothing = turn === undefined ? this.nothingToStop(chatKey, state) : "";
    if (nothing) return nothing;
    if (turn?.stopRequested === true) {
      // (one press can come twice, a second or so apart: only a later one means "stop waiting for it")
      const again = this.ctx.clock.monotonicMs() - turn.stopAskedAt < SAME_PRESS_MS;
      return again ? saidIn(lang, "stopping") : this.stopWaiting(chatKey, state);
    }
    if (turn) {
      turn.stopRequested = true;
      turn.stopAskedAt = this.ctx.clock.monotonicMs();
    } else this.closeTurn(chatKey, state); // (nothing reads this turn: nothing would ever end it)
    return this.cancel(chatKey, key, state, turn);
  }

  /** Why a Stop with no turn of the chat's being read has nothing to interrupt ("" when it has). */
  private nothingToStop(chatKey: string, state: RemoteState): string {
    const lang = this.state.lang(chatKey);
    const busy = this.state.chats.followers.get(chatKey)?.busy() ?? false;
    if (!state.turnOpen && !busy) return saidIn(lang, "nothingRunning");
    return this.state.runsOnlyItsOwn(chatKey, state) ? remoteAgentText.in(lang).stopTerminalsOwn : "";
  }

  /** Asked before and the agent has not ended the turn: stop waiting for it (and for what waits behind it). */
  private stopWaiting(chatKey: string, state: RemoteState): string {
    // (in a terminal what was sent behind still runs: only this turn is let go of, and the next one's is read)
    const typed = this.state.typesIntoTerminal(chatKey, state);
    const line = typed ? this.keptLine(chatKey) : this.droppedLine(chatKey, this.state.chats.dropQueued(chatKey));
    if (typed) this.runner.stopReading(chatKey);
    else this.runner.cancel(chatKey);
    this.closeTurn(chatKey, state);
    return saidIn(this.state.lang(chatKey), "stoppedWatching") + line;
  }

  /** What a stop says of the messages it gave up ("" none). */
  private droppedLine(chatKey: string, dropped: number): string {
    return dropped > 0 ? remoteAgentText.in(this.state.lang(chatKey)).queueDropped({ n: dropped }) : "";
  }

  /** What a stop says of the messages sent behind the turn of a terminal, which it does not give up ("" none). */
  private keptLine(chatKey: string): string {
    const n = this.state.chats.queuedCount(chatKey);
    return n > 0 ? remoteAgentText.in(this.state.lang(chatKey)).queuedKept({ n }) : "";
  }

  private async cancel(
    chatKey: string,
    key: string,
    state: RemoteState,
    turn: RemoteTurn | undefined,
  ): Promise<string> {
    const lang = this.state.lang(chatKey);
    let out;
    try {
      out = await this.ctx.claw.command(key, state.sessionId ?? "", { type: "cancel" });
    } catch (error) {
      if (turn) turn.stopRequested = false; // (nothing was stopped: the next press asks again)
      if (error instanceof ClawError) return this.failure(error, chatKey);
      if (isTransport(error)) return saidIn(lang, "unreachable");
      throw error;
    }
    // (the machine drops what waits behind the turn it stops: those messages are given up here too, and the person is told. One that
    // types into a terminal does not drop what the terminal has, and refuses by name what it does drop: those are read on. A
    // connector that is offline says nothing, so there they are given up.)
    const kept = out["connector_online"] !== false && this.state.typesIntoTerminal(chatKey, state);
    const dropped = kept ? 0 : this.state.chats.dropQueued(chatKey);
    if (out["connector_online"] === false) {
      this.runner.cancel(chatKey);
      this.closeTurn(chatKey, state);
      return saidIn(lang, "stopQueuedOffline") + this.droppedLine(chatKey, dropped);
    }
    return saidIn(lang, "stopping") + (kept ? this.keptLine(chatKey) : this.droppedLine(chatKey, dropped));
  }

  /** A turn nobody reads any more is not open: what the agent says from here on is the follower's. */
  private closeTurn(chatKey: string, state: RemoteState): void {
    this.ctx.remoteState.setRemoteTurn(chatKey, state.sessionId ?? "", false);
    this.follow.ensure(chatKey);
  }
}
