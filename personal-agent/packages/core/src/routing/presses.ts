// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { errorName } from "../errors.js";
import type { Clock } from "../ports/clock.js";
import type { Logger } from "../ports/logger.js";
import type { Conversation, InboundAction } from "../ports/surface.js";

/**
 * How long after a press was handled the same press is still that one: a double tap, or a client that sent it twice, comes up to
 * 1.5 s after the first, so sooner than that after its end. A person who presses again because of the result has to see it first
 * (and mostly presses the new card, which is another press).
 */
export const REPEAT_MS = 1_500;

interface Press {
  /** Settles once it has been handled: false when that failed. */
  readonly handled: Promise<boolean>;
  /** When it had been handled (monotonic); undefined while it is being handled. */
  endedAt: number | undefined;
}

/**
 * Every button press is handled once, however often it arrives: the same person, chat, card and button data (with what was typed or
 * chosen on the card), while the first is being handled or within REPEAT_MS after it. The channel gives each arrival an id of its
 * own, so its id cannot tell. A press whose handling failed was not handled: the same press, or its redelivery, tries again.
 */
export class Presses {
  private readonly recent = new Map<string, Press>();

  constructor(
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  async once(action: InboundAction, conversation: Conversation, handle: () => Promise<void>): Promise<void> {
    const key = keyOf(action);
    for (let first = this.find(key); first !== undefined; first = this.find(key)) {
      if (await first.handled) return this.again(action, conversation);
    }
    const done = handle();
    const handled = done.then(
      () => true,
      () => false,
    );
    const press: Press = { handled, endedAt: undefined };
    this.recent.set(key, press);
    try {
      await done;
      press.endedAt = this.clock.monotonicMs();
    } finally {
      if (press.endedAt === undefined) this.recent.delete(key);
    }
  }

  /** The same press, being handled or handled just now; what is older is forgotten. */
  private find(key: string): Press | undefined {
    const now = this.clock.monotonicMs();
    for (const [other, press] of this.recent)
      if (press.endedAt !== undefined && now - press.endedAt >= REPEAT_MS) this.recent.delete(other);
    return this.recent.get(key);
  }

  /**
   * The press came again: nothing is done or said. The channel may have put its placeholder on the card for this arrival too
   * (`InboundAction.invoke`), so a card that was answered in place is shown as it is.
   */
  private async again(action: InboundAction, conversation: Conversation): Promise<void> {
    this.logger.info("a press that arrived again was already handled", { verb: action.verb });
    if (!action.invoke || !action.cardMessageId) return;
    try {
      await conversation.redraw?.(action.cardMessageId);
    } catch (error) {
      this.logger.warn("a card pressed twice could not be shown as it is", { error: errorName(error) });
    }
  }
}

function keyOf(action: InboundAction): string {
  return JSON.stringify([action.sender.id, action.conversation.id, action.cardMessageId, action.verb, action.data]);
}
