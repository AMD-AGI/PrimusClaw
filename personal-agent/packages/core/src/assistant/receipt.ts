// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The assistant's receipt (teams_agent/stream.py, the receipt half): a message to the assistant returns at once and the assistant
 * answers later, by notification; the receipt is a live stream opened when the message is handed over ("Working on it…"
 * under it), and the assistant's first reply to that chat closes it, so the reply appears where the status was. A reply that does
 * not come before the channel would close the stream (`closeSeconds`) closes it with "running in the background", and the reply comes as a message of its own.
 *
 * While the turn runs, the step it is on (`showStep`) and the words of its reply as the model writes them (`showText`) may be
 * shown: only the newest of either is sent. Words streamed in are only a preview: words known not to be said (`voidText`) are not
 * sent any more (one waiting for its turn in the channel's pacing is given up), and what was sent of them is replaced by the reply
 * that follows (the stream is closed with them and they are edited into it, `closeReplacing`). A receipt kept for the answer of a
 * handed-back review (`reserve`) is closed by that answer only.
 *
 * The stream itself (pacing, one per conversation, Teams' refusals) is the channel's (`ReceiptStream`, Teams: W3's TeamsStream).
 */
import { errorName } from "../errors.js";
import type { Lang } from "../locales/lang.js";
import { receiptText } from "../locales/assistant.js";
import type { Clock } from "../ports/clock.js";
import type { Logger } from "../ports/logger.js";
import type { MessageId, OutMessage, StreamRefused, StreamUpdateOptions } from "../ports/surface.js";
import type { Result } from "../result.js";
import { cpLength, pyRstrip, pyStrip } from "../text/py-text.js";
import { informativeText } from "./informative.js";

/** The receipt closes itself this long before the channel would close its stream (`SurfaceCaps.streamSeconds`). */
export const RECEIPT_CLOSE_MARGIN_SECONDS = 60;
/** When the receipt closes itself on a channel that closes a stream 10 minutes after its first request. */
export const RECEIPT_CLOSE_SECONDS = 10 * 60 - RECEIPT_CLOSE_MARGIN_SECONDS;
/** The reply's words streamed into the receipt stop growing here; the reply itself still comes whole. */
export const STREAM_SAY_MAX = 4000;

/** What the receipt needs of a live stream (a superset of the Surface's `LiveStream`). */
export interface ReceiptStream {
  /** Still open: no final was sent and the channel has not closed it. */
  readonly open: boolean;
  /** The text streamed so far ("" none). */
  readonly streamed: string;
  /** The stream's message id once the channel gave one ("" before). */
  readonly streamId: MessageId;
  /** The person's message the stream answers. */
  readonly replyTo: MessageId;
  /** Seconds after its first request that the channel closes the stream (absent: 10 minutes). */
  readonly lifetimeSeconds?: number;
  /** The stream can be closed with the words streamed into it and its message edited by id afterwards: it has an id, its channel edits messages, and it was not closed. */
  readonly closable: boolean;
  /** Seconds since the stream's first request. */
  ageSeconds(): number;
  /**
   * A status update; once `options.signal` aborts it is given up at once (refused), once `options.beforeSend` aborts it is given
   * up if it was not sent yet.
   */
  inform(text: string, options?: StreamUpdateOptions): Promise<Result<void, StreamRefused>>;
  /** The reply's words so far; as `inform`. */
  emit(text: string, options?: StreamUpdateOptions): Promise<Result<void, StreamRefused>>;
  final(message: OutMessage): Promise<Result<void, StreamRefused>>;
  /** Replace the posted message `id` (the stream's, once it was closed). */
  update(id: MessageId, message: OutMessage): Promise<void>;
  delete(id: MessageId): Promise<void>;
}

type Wanted = { readonly kind: "informative" | "streaming"; readonly text: string };

function textOnly(message: OutMessage, text: string): OutMessage {
  return { ...message, body: { type: "text", text } };
}

function plainMessage(text: string): OutMessage {
  return { body: { type: "text", text } };
}

/** The words a message carries as text ("" for a view). */
export function messageWords(message: OutMessage): string {
  if (message.body.type === "text") return message.body.text;
  if (message.body.type === "rich") return message.body.markdown;
  return "";
}

export class Receipt {
  /** Closed, or being closed: nothing more is shown in it. */
  done = false;
  /** Kept for the answer of a handed-back review. */
  reserved = false;
  /** The words shown are known not to be said. */
  voided = false;
  /** The line the reply starts with (direct chat: the bot's head), shown before its words. */
  head = "";
  /**
   * Which turn of the assistant's session answers the message this receipt stands under (`answeredBy`): its id, once Claw gave
   * one; for a message Claw queued (no id), the turn it was queued behind, read just before it was sent. `unsent`: the message
   * is not yet handed to Claw, so no turn there can be answering it.
   */
  messageId: string | undefined;
  behind: string | undefined;
  unsent = false;
  private want: Wanted | undefined;
  /** Words of the reply were given to be shown (they may still be on their way to the channel). */
  private wordsShown = false;
  private sender: Promise<void> | undefined;
  private readonly closedWaiters: (() => void)[] = [];
  private readonly closer = new AbortController();
  /** Aborted when the receipt is dropped: an update on its way is given up. */
  private readonly updates = new AbortController();
  /** Aborted to give up the words' update that has not been sent yet (it waits for its turn in the channel's pacing). */
  private unsentWords: AbortController | undefined;

  constructor(
    readonly stream: ReceiptStream,
    readonly conversation: string,
    readonly lang: Lang,
    private readonly log: Logger,
  ) {}

  /** The message is not yet handed to Claw (the assistant opened the receipt): nothing Claw says answers it yet. */
  awaitHandOver(): void {
    this.unsent = true;
  }

  /** The message is being handed to Claw now: from here on a turn may answer it, other than `behind` (a queued one runs after it). */
  handingOver(behind: string | undefined): void {
    this.behind = behind;
    this.unsent = false;
  }

  /** Claw took the message: when it gave the message's id, only the turn of that id answers it (none: it was queued). */
  takenAs(messageId: string | null | undefined): void {
    if (messageId) this.messageId = messageId;
  }

  /**
   * Whether a reply said by the turn `turn` (an `assistant.say`'s `turn_message_id`) may close this receipt: only the message's own
   * turn's may (stream.py `Receipt.answered_by`). Another turn of the same session says something else, and its words under this
   * message would read as the answer to it. Nothing Claw says before the message is handed over answers it, not even a reply that
   * names no turn (Claw's notice of a lost turn names none). After that, a reply that names no turn, or a receipt that knows
   * neither its turn nor the one in front of it, closes it as before.
   */
  answeredBy(turn: string | undefined): boolean {
    if (this.unsent) return false;
    if (!turn) return true;
    if (this.messageId) return turn === this.messageId;
    return turn !== this.behind;
  }

  /** Words of the reply are shown in it, or on their way to it: its turn has begun to answer. */
  get answering(): boolean {
    return this.stream.streamed !== "" || this.wordsShown;
  }

  /** Resolves when the receipt is closed (or being closed): what follows the turn stops then. */
  closed(): Promise<void> {
    return this.done ? Promise.resolve() : new Promise((resolve) => this.closedWaiters.push(resolve));
  }

  /** Show `line` as the status, unless words of the reply are shown already. */
  showStep(line: string): void {
    if (pyStrip(line) && !this.stream.streamed) this.show({ kind: "informative", text: line });
  }

  /** Show the reply's words so far: ignored once they no longer grow from what is shown, pass STREAM_SAY_MAX, or are not to be shown. */
  showText(words: string): void {
    if (this.reserved || this.voided) return;
    const text = this.head && pyStrip(words) ? `${this.head}\n\n${words}` : words;
    const shown = this.stream.streamed;
    if (pyStrip(text) && text.startsWith(shown) && text !== shown && cpLength(text) <= STREAM_SAY_MAX) {
      this.wordsShown = true;
      this.show({ kind: "streaming", text });
    }
  }

  /**
   * The words shown are not going to be said: nothing more is streamed, and the receipt is not closed with them. An update of
   * them that was taken already and waits for its turn in the channel's pacing (Teams: a request a second) is given up with it,
   * not sent after the say was refused. One that is already sent is carried on to its answer, so that what the channel holds is
   * known when the reply that follows closes the stream.
   */
  voidText(): void {
    this.voided = true;
    if (this.want?.kind === "streaming") this.want = undefined;
    this.unsentWords?.abort();
  }

  private show(wanted: Wanted): void {
    if (this.done || !this.stream.open) return;
    this.want = wanted;
    this.sender ??= this.sendWanted().finally(() => {
      this.sender = undefined;
    });
  }

  /** Send the newest wanted update, then the one wanted meanwhile, until there is none; a refusal ends it. */
  private async sendWanted(): Promise<void> {
    while (this.want !== undefined && !this.done && this.stream.open) {
      const { kind, text } = this.want;
      this.want = undefined;
      const sent = kind === "informative" ? await this.sendInformative(text) : await this.sendWords(text);
      if (sent !== undefined && !sent.ok) return;
    }
  }

  private sendInformative(text: string): Promise<Result<void, StreamRefused>> {
    return this.stream.inform(informativeText([text]), { signal: this.updates.signal });
  }

  /** The reply's words so far, unless they were voided or no longer grow from what is shown; `voidText` gives it up while unsent. */
  private async sendWords(text: string): Promise<Result<void, StreamRefused> | undefined> {
    if (this.voided || !text.startsWith(this.stream.streamed)) return undefined;
    const unsent = new AbortController();
    this.unsentWords = unsent;
    try {
      return await this.stream.emit(text, { signal: this.updates.signal, beforeSend: unsent.signal });
    } finally {
      this.unsentWords = undefined;
    }
  }

  /** Nothing more is shown, and an update already on its way has gone (or failed), so what was shown is final. */
  private async settle(): Promise<void> {
    this.done = true;
    this.want = undefined;
    for (const resolve of this.closedWaiters.splice(0)) resolve();
    try {
      await this.sender;
    } catch (error) {
      this.log.warn("a status update of the assistant's receipt failed", { error: errorName(error) });
    }
  }

  /**
   * The worker stops: the receipt is dropped, not closed (Python's shutdown cancels its tasks; the channel ends the stream
   * itself). Its close timer is cancelled, an update on its way to the channel is given up, and what follows the turn stops
   * (`closed()` resolves), so nothing keeps the process up.
   */
  drop(): void {
    this.closer.abort();
    this.updates.abort();
    this.done = true;
    this.want = undefined;
    for (const resolve of this.closedWaiters.splice(0)) resolve();
  }

  /** When the receipt closes itself: RECEIPT_CLOSE_MARGIN_SECONDS before the channel would close its stream. */
  private get closeSeconds(): number {
    const lifetime = this.stream.lifetimeSeconds;
    return lifetime === undefined ? RECEIPT_CLOSE_SECONDS : Math.max(lifetime - RECEIPT_CLOSE_MARGIN_SECONDS, 0);
  }

  /** Close the receipt by itself at `closeSeconds` unless a reply closed it first. */
  arm(clock: Clock, stillMine: () => boolean, onClose: () => void): void {
    const wait = Math.max(this.closeSeconds - this.stream.ageSeconds(), 0) * 1000;
    clock.sleep(wait, this.closer.signal).then(
      async () => {
        if (!stillMine()) return;
        onClose();
        await this.closeInTime();
      },
      () => undefined, // (cancelled: a reply closed it)
    );
  }

  private async closeInTime(): Promise<void> {
    await this.settle();
    const shown = this.voided || this.reserved ? "" : this.stream.streamed;
    const background = receiptText.in(this.lang).background;
    // (words shown must stay: Teams refuses a stream whose text shrinks)
    const closed = shown
      ? (await this.stream.final(plainMessage(`${shown}\n\n${background}`))).ok
      : await this.closeReplacing(plainMessage(background));
    if (!closed) this.log.warn("the assistant receipt could not be closed; the channel closes its stream itself");
  }

  /** The reply's words this receipt shows, final: nothing more is shown in it from now on. */
  async shownWords(): Promise<string> {
    await this.settle();
    return this.stream.streamed;
  }

  /**
   * Send `message` (the assistant's reply; `words` its words as written) as the receipt's final message. False: it was not sent
   * (the caller sends it as a message of its own). Words already streamed are kept (the reply is sent as them, now whole); a view
   * that starts with them closes the stream with the words and is a message of its own; a reply that does not start with them
   * replaces them: the stream is closed with them and that message is edited into the reply (`closeReplacing`).
   */
  async deliver(message: OutMessage, words?: string): Promise<boolean> {
    this.closer.abort();
    await this.settle();
    const shown = this.stream.streamed;
    if (!shown) return (await this.stream.final(message)).ok;
    // (the reply is stored trimmed; what was streamed may end with the blank its model wrote last)
    const whole =
      words === undefined
        ? undefined
        : words.startsWith(shown)
          ? words
          : pyRstrip(shown) === pyRstrip(words)
            ? shown
            : undefined;
    if (whole === undefined) return this.closeReplacing(message);
    if (message.body.type !== "view") return (await this.stream.final(textOnly(message, whole))).ok;
    await this.stream.final(plainMessage(shown));
    return false;
  }

  /** Close the stream with `words`, those streamed into it. A final that fails is tried once more: it may be a moment's failure. */
  private async finalWithWords(words: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if ((await this.stream.final(plainMessage(words))).ok) return true;
    }
    return false;
  }

  /**
   * Close the stream with `message` in place of the words streamed into it. Teams refuses a final that does not contain what was
   * streamed (403 ContentStreamNotAllowed), after which the stream is over for the worker, so such a final is the last thing
   * tried, not the first: the stream is closed with the words streamed into it (`finalWithWords`), and that message is edited
   * into `message` (deleted when it can be, and `message` is then said on its own). A stream that cannot be edited by id (it has
   * none, or its channel does not edit) has only the final to try. A request whose answer was lost leaves it unknown whether the
   * channel took it (`StreamRefused` does not tell a refusal from that): it is read as a refusal, and the reply is then said on
   * its own, beside what the channel may hold.
   */
  private async closeReplacing(message: OutMessage): Promise<boolean> {
    const shown = this.stream.streamed;
    if (!shown || !this.stream.closable) return (await this.stream.final(message)).ok;
    const id = this.stream.streamId;
    if (!(await this.finalWithWords(shown))) {
      this.log.warn("the receipt could not be closed with its streamed words; trying its final as the reply");
      return (await this.stream.final(message)).ok;
    }
    try {
      await this.stream.update(id, message);
      return true;
    } catch (error) {
      this.log.warn("the receipt's streamed words could not be replaced; deleting them", { error: errorName(error) });
    }
    try {
      await this.stream.delete(id);
    } catch (error) {
      this.log.warn("the receipt's streamed words could not be deleted", { error: errorName(error) });
    }
    return false;
  }
}
