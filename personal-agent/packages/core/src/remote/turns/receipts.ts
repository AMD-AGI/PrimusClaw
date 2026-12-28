// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a chat was told of each message it sent into a terminal at work: one text per message, which says where the message is now
 * (in the terminal, not in it yet and why). When that changes the text is changed in place; only a message that will never get there
 * is said below, in place of its text. A message is named by its session and number (`messageKey`). Nothing here can fail the
 * message or its turn.
 */
import { errorName } from "../../errors.js";
import type { Logger } from "../../ports/logger.js";
import { type Conversation, type MessageId, textMessage } from "../../ports/surface.js";

/** The messages whose text is remembered per chat, the newest. */
export const RECEIPTS_KEPT = 20;

interface Receipt {
  readonly to: Conversation;
  text: string;
  /** The machine said the terminal has it: nothing changes the text any more. */
  settled: boolean;
  /** The chat's id of the text, once what was sent of it is out (undefined: it cannot be changed in place). */
  id: Promise<MessageId | undefined>;
}

export class Receipts {
  private readonly told = new Map<string, Map<string, Receipt>>();
  /** What the machine said of a message whose send had not answered yet: said when it has. */
  private readonly early = new Map<string, Map<string, { readonly text: string; readonly settled: boolean }>>();

  constructor(private readonly log: Logger) {}

  has(chatKey: string, message: string): boolean {
    return this.told.get(chatKey)?.has(message) ?? false;
  }

  /**
   * Say where the message is: a new text, or its text changed. `settled`: the machine said the terminal has it, so nothing is
   * said of it after that. What the machine said meanwhile (`note`) wins over what the caller takes for granted.
   */
  async tell(chatKey: string, to: Conversation, message: string, text: string, settled = false): Promise<void> {
    const receipt = this.told.get(chatKey)?.get(message);
    if (receipt !== undefined) return this.change(receipt, text, settled);
    const known = this.take(this.early, chatKey, message) ?? { text, settled };
    const id = this.post(to, known.text);
    keep(this.told, chatKey, message, { to, text: known.text, settled: known.settled, id });
    await id;
  }

  /** What the machine says of a message that is not the one being read: its text is changed, or what was said is kept for its send. */
  async note(chatKey: string, message: string, text: string, settled = false): Promise<void> {
    const receipt = this.told.get(chatKey)?.get(message);
    if (receipt !== undefined) await this.change(receipt, text, settled);
    else if (!this.early.get(chatKey)?.get(message)?.settled) keep(this.early, chatKey, message, { text, settled });
  }

  /**
   * The message will never be in the terminal: said below what the chat shows now (`to`: where, when the chat may not have been told
   * of it), and the text that said otherwise goes.
   */
  async failed(chatKey: string, message: string, text: string, to?: Conversation): Promise<void> {
    const where = to ?? this.told.get(chatKey)?.get(message)?.to;
    if (where !== undefined) await this.send(where, text);
    await this.drop(chatKey, message);
  }

  /**
   * The message's turn has ended, so the terminal had it: a text that still says it has not goes (a connector before 0.3.21 tells
   * that of the first message only). `there`: the text that says it has.
   */
  async ran(chatKey: string, message: string, there: string): Promise<void> {
    const receipt = this.told.get(chatKey)?.get(message);
    if (receipt !== undefined && receipt.text !== there) await this.drop(chatKey, message);
  }

  /** The end of the message's turn says what became of it (it never ran): its text goes. */
  async drop(chatKey: string, message: string): Promise<void> {
    const receipt = this.take(this.told, chatKey, message);
    const id = await receipt?.id;
    if (receipt !== undefined && id !== undefined) await this.remove(receipt.to, id);
  }

  forget(chatKey: string): void {
    this.told.delete(chatKey);
    this.early.delete(chatKey);
  }

  private async change(receipt: Receipt, text: string, settled: boolean): Promise<void> {
    if (receipt.settled) return;
    receipt.settled = settled;
    if (receipt.text === text) return;
    receipt.text = text;
    receipt.id = receipt.id.then((id) => this.edit(receipt.to, id, text)); // (one after another: the newest stays)
    await receipt.id;
  }

  private async edit(to: Conversation, id: MessageId | undefined, text: string): Promise<MessageId | undefined> {
    if (id === undefined) return this.post(to, text); // (a chat that cannot change it is told anew: the first text is not true now)
    try {
      await to.update(id, textMessage(text));
      return id;
    } catch (error) {
      this.log.warn("where a message is could not be changed in place; it is said anew", { error: errorName(error) });
      const anew = await this.post(to, text);
      await this.remove(to, id); // (what it says is not true now)
      return anew;
    }
  }

  private async remove(to: Conversation, id: MessageId): Promise<void> {
    try {
      const gone = await to.delete(id);
      if (!gone.ok)
        this.log.info("what a message was said to wait for stays in the chat", { reason: gone.error.reason });
    } catch (error) {
      this.log.warn("what a message was said to wait for could not be deleted", { error: errorName(error) });
    }
  }

  private async post(to: Conversation, text: string): Promise<MessageId | undefined> {
    if (!to.caps.messageIds || !to.caps.edit) {
      await this.send(to, text);
      return undefined;
    }
    try {
      return await to.post(textMessage(text));
    } catch (error) {
      this.log.warn("where a message is could not be told", { error: errorName(error) });
      return undefined;
    }
  }

  private async send(to: Conversation, text: string): Promise<void> {
    try {
      await to.send(textMessage(text));
    } catch (error) {
      this.log.warn("what became of a message could not be told", { error: errorName(error) });
    }
  }

  private take<T>(from: Map<string, Map<string, T>>, chatKey: string, message: string): T | undefined {
    const found = from.get(chatKey)?.get(message);
    from.get(chatKey)?.delete(message);
    return found;
  }
}

function keep<T>(by: Map<string, Map<string, T>>, chatKey: string, message: string, value: T): void {
  const kept = by.get(chatKey) ?? new Map<string, T>();
  by.set(chatKey, kept);
  kept.set(message, value);
  for (const oldest of kept.keys()) {
    if (kept.size <= RECEIPTS_KEPT) break;
    kept.delete(oldest);
  }
}
