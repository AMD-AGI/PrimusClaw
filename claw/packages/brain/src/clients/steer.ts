// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The messages that the user sends while a turn runs, for a turn that reads them (`ExecuteRequest.steerable`).
 *
 * The API keeps them in the queue of the session and answers with all that wait, so a read takes nothing away: this side holds which
 * ones are in the conversation, a checkpoint carries them, and the completion names those that the model was shown. Every other message
 * becomes the next turn.
 */
import type { ExecuteRequest, SteerMessage, SteerMessagesResponse } from "@claw/protocol";
import pino from "pino";

const logger = pino({ name: "steer" });

/** How long a turn waits for the answer between two steps. Without one it goes on, and asks again after the next step. */
const READ_TIMEOUT_MS = 3_000;

/** How much text a run keeps of all its messages for its completion, which has to fit into one NATS message. The API has the whole text. */
const MAX_KEPT_CHARS = 32_000;

/** A message in the conversation of a run. */
export interface SteeredMessage extends SteerMessage {
  /** The model was asked with it. */
  shown?: boolean;
}

export class SteerInbox {
  /** The messages in the conversation, in order. */
  private taken: SteeredMessage[] = [];

  private constructor(private readonly url: string, private readonly token: string | undefined, private readonly sessionId: string) {}

  /** The inbox of a run, or undefined for one that reads no messages. */
  static of(request: ExecuteRequest): SteerInbox | undefined {
    const lease = request.run_lease;
    if (!request.steerable || !lease?.url?.endsWith("/lease")) return undefined;
    return new SteerInbox(lease.url.replace(/\/lease$/, "/steer"), lease.token, request.session_id);
  }

  /** The messages that the model was shown. */
  get read(): SteerMessage[] {
    return shownOf(this.taken);
  }

  /** What a checkpoint carries: the messages in its conversation. */
  state(): SteeredMessage[] {
    return this.taken.map((m) => ({ ...m }));
  }

  /** Take over what was in the conversation of the checkpoint that the run is resumed from. */
  restore(taken: SteeredMessage[] | undefined): void {
    this.taken = (taken ?? []).map((m) => ({ ...m }));
  }

  /** The messages that are not in the conversation yet. None when the API does not answer, or the run is stopped meanwhile. */
  async next(signal?: AbortSignal): Promise<SteerMessage[]> {
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    try {
      const resp = await fetch(this.url, {
        headers: this.token ? { Authorization: `Bearer ${this.token}` } : {}, signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const { messages } = await resp.json() as SteerMessagesResponse;
      return signal?.aborted ? [] : messages.filter((m) => !this.taken.some((seen) => seen.id === m.id));
    } catch (err) {
      if (!signal?.aborted) logger.warn({ err: err instanceof Error ? err.message : String(err), sessionId: this.sessionId }, "steer.read_failed");
      return [];
    }
  }

  /** Record that these messages are in the conversation now. */
  take(messages: SteerMessage[]): void {
    for (const { id, content } of messages) {
      const left = MAX_KEPT_CHARS - this.taken.reduce((sum, m) => sum + m.content.length, 0);
      // Not half of a character, which no store takes.
      this.taken.push({ id, content: content.slice(0, Math.max(left, 0)).replace(/[\uD800-\uDBFF]$/, "") });
    }
  }

  /** Record that the model is asked with everything in the conversation. */
  show(): void {
    for (const message of this.taken) message.shown = true;
  }
}

/** The messages that the model was shown, as a completion names them. */
export function shownOf(taken: SteeredMessage[] | undefined): SteerMessage[] {
  return (taken ?? []).filter((m) => m.shown).map(({ id, content }) => ({ id, content }));
}
