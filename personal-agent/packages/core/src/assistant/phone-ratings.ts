// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Which 1:1 chats were last written to from a phone, where the channel's own thumbs never reach the worker, so that the answer
 * carries the worker's own thumbs card instead. In memory: after a restart an answer has the channel's thumbs again.
 */
export class PhoneRatings {
  /** By conversation id. `due`: a message waits for its answer's card; `rated`: the turn that had the last one. */
  private readonly chats = new Map<string, { due: boolean; rated: string }>();

  /** The person wrote; `onPhone`: from a client that needs the worker's own thumbs. */
  heard(conversation: string, onPhone: boolean): void {
    if (!onPhone) this.chats.delete(conversation);
    else if (!this.chats.has(conversation)) this.chats.set(conversation, { due: false, rated: "" });
  }

  /** Their message is being handed to the assistant. */
  asked(conversation: string): void {
    const chat = this.chats.get(conversation);
    if (chat !== undefined) chat.due = true;
  }

  /** What the turn `turn` is to a phone: it had the card, a card is still due (it may be the answer), or neither. */
  of(conversation: string, turn: string): "rated" | "due" | undefined {
    const chat = this.chats.get(conversation);
    if (chat === undefined || !turn) return undefined;
    if (chat.rated === turn) return "rated";
    return chat.due ? "due" : undefined;
  }

  /** `turn` answered: true once per message asked. */
  claim(conversation: string, turn: string): boolean {
    const chat = this.chats.get(conversation);
    if (chat?.due !== true) return false;
    chat.due = false;
    chat.rated = turn;
    return true;
  }
}
