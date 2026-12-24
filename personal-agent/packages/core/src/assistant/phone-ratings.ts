// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** How many messages waiting for an answer, and turns that had their card, are remembered per chat (the oldest go first). */
const KEPT_MAX = 32;

interface PhoneChat {
  /** Ids of the messages Claw took whose answers have had no card yet (the turn that answers one carries its id). */
  readonly asked: Set<string>;
  /** Messages whose id is not known: being handed over, or queued by a Claw that names none. */
  unnamed: number;
  /** The turns that had their card. */
  readonly rated: Set<string>;
}

function keep(set: Set<string>, value: string): void {
  set.add(value);
  const oldest = set.values().next();
  if (set.size > KEPT_MAX && oldest.done !== true) set.delete(oldest.value);
}

/**
 * Which 1:1 chats were last written to from a phone, where the channel's own thumbs never reach the worker, so that each answer
 * carries the worker's own thumbs card instead. In memory: after a restart an answer has the channel's thumbs again.
 */
export class PhoneRatings {
  /** By conversation id. */
  private readonly chats = new Map<string, PhoneChat>();

  /** The person wrote; `onPhone`: from a client that needs the worker's own thumbs. */
  heard(conversation: string, onPhone: boolean): void {
    if (!onPhone) this.chats.delete(conversation);
    else if (!this.chats.has(conversation)) {
      this.chats.set(conversation, { asked: new Set(), unnamed: 0, rated: new Set() });
    }
  }

  /** Their message is being handed to the assistant. */
  asking(conversation: string): void {
    const chat = this.chats.get(conversation);
    if (chat !== undefined) chat.unnamed += 1;
  }

  /** Claw took it, as `messageId` (none: it named no id). */
  taken(conversation: string, messageId: string | undefined): void {
    const chat = this.chats.get(conversation);
    // (an answer that came first has used the message's place already)
    if (chat === undefined || !messageId || chat.rated.has(messageId)) return;
    chat.unnamed = Math.max(0, chat.unnamed - 1);
    keep(chat.asked, messageId);
  }

  /** Claw did not take it. */
  notTaken(conversation: string): void {
    const chat = this.chats.get(conversation);
    if (chat !== undefined) chat.unnamed = Math.max(0, chat.unnamed - 1);
  }

  /**
   * What the turn `turn` is to a phone: it had the card; it answers a message that waits for one ("asked"); it may be the answer
   * to a message whose id is not known ("maybe"); or nothing.
   */
  of(conversation: string, turn: string): "rated" | "asked" | "maybe" | undefined {
    const chat = this.chats.get(conversation);
    if (chat === undefined || !turn) return undefined;
    if (chat.rated.has(turn)) return "rated";
    if (chat.asked.has(turn)) return "asked";
    return chat.unnamed > 0 ? "maybe" : undefined;
  }

  /** `turn` answered: true once, and only for a turn that answers a message of theirs. */
  claim(conversation: string, turn: string): boolean {
    const chat = this.chats.get(conversation);
    if (chat === undefined || chat.rated.has(turn)) return false;
    if (!chat.asked.delete(turn)) {
      if (chat.unnamed === 0) return false;
      chat.unnamed -= 1;
    }
    keep(chat.rated, turn);
    return true;
  }
}
