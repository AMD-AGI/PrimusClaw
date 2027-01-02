// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The messages that the user sends while a turn runs, for a turn that reads them (`ExecuteRequest.steerable`).
 *
 * The API keeps them in the queue of the session and answers with all that wait, so a read takes nothing away: this side holds which
 * ones the turn has read, a checkpoint carries them, and the completion names them. A message the turn has not read becomes the next turn.
 */
import { type ExecuteRequest, type SteerMessage, type SteerMessagesResponse } from "@claw/protocol";
import pino from "pino";

const logger = pino({ name: "steer" });

/** How long a turn waits for the answer between two steps. Without one it goes on, and asks again after the next step. */
const READ_TIMEOUT_MS = 3_000;

export class SteerInbox {
  /** What the turn has read, in order. */
  readonly read: SteerMessage[] = [];

  private constructor(private readonly url: string, private readonly token: string | undefined, private readonly sessionId: string) {}

  /** The inbox of a run, or undefined for one that reads no messages. */
  static of(request: ExecuteRequest): SteerInbox | undefined {
    const lease = request.run_lease;
    if (!request.steerable || !lease?.url?.endsWith("/lease")) return undefined;
    return new SteerInbox(lease.url.replace(/\/lease$/, "/steer"), lease.token, request.session_id);
  }

  /** Take over what the turn had read before it was resumed from a checkpoint. */
  restore(read: SteerMessage[] | undefined): void {
    this.read.splice(0, this.read.length, ...(read ?? []));
  }

  /** The messages that have come since the last call. None when the API does not answer. */
  async next(): Promise<SteerMessage[]> {
    try {
      const resp = await fetch(this.url, {
        headers: this.token ? { Authorization: `Bearer ${this.token}` } : {}, signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const { messages } = await resp.json() as SteerMessagesResponse;
      const fresh = messages.filter((m) => !this.read.some((seen) => seen.id === m.id));
      this.read.push(...fresh);
      return fresh;
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), sessionId: this.sessionId }, "steer.read_failed");
      return [];
    }
  }
}
