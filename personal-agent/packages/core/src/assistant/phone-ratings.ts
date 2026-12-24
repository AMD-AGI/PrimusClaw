// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** How many messages waiting for an answer, and turns that had their card, are remembered per chat (the oldest go first). */
const KEPT_MAX = 32;

interface PhoneChat {
  /** The person's latest message came from a phone. */
  onPhone: boolean;
  /** Ids of the messages from a phone that Claw took and whose answers have had no card yet (the turn that answers one carries its id). */
  readonly asked: Set<string>;
  /** Messages from a phone that are being handed over: their ids are not known yet. */
  sending: number;
  /** The turns that had their card. */
  readonly rated: Set<string>;
}

/** What came of a message handed to the assistant. */
export interface Asked {
  /** Claw took it, as `messageId` (none: Claw named no id, so its answer cannot be told from others and gets no card). */
  taken(messageId: string | undefined): void;
  notTaken(): void;
}

function keep(set: Set<string>, value: string): void {
  set.add(value);
  const oldest = set.values().next();
  if (set.size > KEPT_MAX && oldest.done !== true) set.delete(oldest.value);
}

/**
 * Which 1:1 chats are written to from a phone, where the channel's own thumbs never reach the worker and show the person an error:
 * nothing said there carries them while the latest message came from one, and the answer to each message sent from one gets the
 * worker's own thumbs card. In memory: after a restart an answer has the channel's thumbs again.
 */
export class PhoneRatings {
  /** By conversation id. */
  private readonly chats = new Map<string, PhoneChat>();

  /** The person wrote; `onPhone`: from a client that needs the worker's own thumbs. */
  heard(conversation: string, onPhone: boolean): void {
    const chat = this.chats.get(conversation);
    if (chat !== undefined) chat.onPhone = onPhone;
    else if (onPhone) this.chats.set(conversation, { onPhone, asked: new Set(), sending: 0, rated: new Set() });
  }

  onPhone(conversation: string): boolean {
    return this.chats.get(conversation)?.onPhone === true;
  }

  /** The message just heard is being handed to the assistant. */
  asking(conversation: string): Asked {
    const chat = this.chats.get(conversation);
    if (chat?.onPhone !== true) return { taken: () => undefined, notTaken: () => undefined };
    chat.sending += 1;
    const handed = (): void => {
      chat.sending = Math.max(0, chat.sending - 1);
    };
    return {
      taken: (messageId) => {
        // (an answer that came first has used the message's place already)
        if (messageId && chat.rated.has(messageId)) return;
        handed();
        if (messageId) keep(chat.asked, messageId);
      },
      notTaken: handed,
    };
  }

  /**
   * Whether the turn `turn` answers a message that waits for its card: "asked", or "maybe" while a message is being handed over.
   * Undefined for no, and for a turn that had its card.
   */
  waits(conversation: string, turn: string): "asked" | "maybe" | undefined {
    const chat = this.chats.get(conversation);
    if (chat === undefined || !turn || chat.rated.has(turn)) return undefined;
    if (chat.asked.has(turn)) return "asked";
    return chat.sending > 0 ? "maybe" : undefined;
  }

  /** `turn` answered: true once, and only for a turn that answers a message of theirs. */
  claim(conversation: string, turn: string): boolean {
    const chat = this.chats.get(conversation);
    if (chat === undefined || chat.rated.has(turn)) return false;
    if (!chat.asked.delete(turn)) {
      if (chat.sending === 0) return false;
      chat.sending -= 1;
    }
    keep(chat.rated, turn);
    return true;
  }
}
