// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Core's wrapper over the Surface's `LiveStream`: what the receipt tracks about a stream (the text streamed so far, its age,
 * whether a final was sent) is kept here, not by the port. The stream's own message id comes from the port: a final the channel
 * refuses is edited into that message, and what the turn amends or replaces after the stream closed edits it too.
 */
import type { Clock } from "../ports/clock.js";
import type {
  Conversation,
  LiveStream,
  MessageId,
  OutMessage,
  StreamRefused,
  StreamUpdateOptions,
} from "../ports/surface.js";
import type { Result } from "../result.js";
import type { ReceiptStream } from "./receipt.js";

export class TrackedStream implements ReceiptStream {
  open = true;
  streamed = "";
  readonly streamId: MessageId;
  private readonly started: number;

  constructor(
    private readonly live: LiveStream,
    private readonly conversation: Conversation,
    readonly replyTo: MessageId,
    private readonly clock: Clock,
  ) {
    this.started = clock.monotonicMs();
    this.streamId = live.id;
  }

  /**
   * The stream can be closed with the words streamed into it and its message edited by id after: the channel gave it an id, edits
   * messages (`SurfaceCaps.edit`), and it was not closed. On a channel that cannot, the reply itself is the only final to try.
   */
  get closable(): boolean {
    return this.open && this.streamId !== "" && this.conversation.caps.edit;
  }

  get lifetimeSeconds(): number {
    return this.conversation.caps.streamSeconds;
  }

  ageSeconds(): number {
    return (this.clock.monotonicMs() - this.started) / 1000;
  }

  inform(text: string, options?: StreamUpdateOptions): Promise<Result<void, StreamRefused>> {
    return this.live.inform(text, options);
  }

  async emit(text: string, options?: StreamUpdateOptions): Promise<Result<void, StreamRefused>> {
    const sent = await this.live.emit(text, options);
    if (sent.ok) this.streamed = text;
    return sent;
  }

  async final(message: OutMessage): Promise<Result<void, StreamRefused>> {
    const sent = await this.live.finish(message);
    if (sent.ok) this.open = false;
    return sent;
  }

  update(id: MessageId, message: OutMessage): Promise<void> {
    return this.conversation.update(id, message);
  }

  async delete(id: MessageId): Promise<void> {
    const deleted = await this.conversation.delete(id);
    if (!deleted.ok) throw new Error(deleted.error.reason);
  }
}

/** Opens the receipt's stream under the person's message `replyTo` in `conversation` (`Receipts.openIn`'s opener). */
export function streamOpener(conversation: Conversation, replyTo: MessageId, clock: Clock) {
  return async (status: string): Promise<ReceiptStream | undefined> => {
    if (!replyTo) return undefined;
    const opened = await conversation.openStream(replyTo, status);
    return opened.ok ? new TrackedStream(opened.value, conversation, replyTo, clock) : undefined;
  };
}
