// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Taking away the chat messages that show a prompt the terminal took back (`TypedEchoes`): by the follower, which reads the session
 * between turns, and by a turn's reader, which reads it while a message of the chat's own runs (a retraction that comes then is not
 * said again).
 */
import { errorName } from "../../errors.js";
import type { Lang } from "../../locales/lang.js";
import type { Clock } from "../../ports/clock.js";
import type { Logger } from "../../ports/logger.js";
import { type Conversation, richMessage } from "../../ports/surface.js";
import { typedTakenBackLine } from "../lines.js";
import type { TypedEchoes } from "./echoes.js";
import { RETRACT_RETRY_MS } from "./timings.js";

/** How many times the messages of a prompt the terminal took back are tried at once, and how many later events try them once more. */
export const RETRACT_TRIES = 3;
export const RETRACT_DRAINS = 5;

/** What taking a message away needs. */
export interface RetractContext {
  readonly clock: Clock;
  readonly logger: Logger;
  /** The wait before the second try (doubled for the third); `RETRACT_RETRY_MS` when not given. */
  readonly retryMs?: number;
  readonly lang: () => Lang;
  /** Aborted when the reader is cancelled: what waits is given up (the message stays kept for whoever reads on). */
  readonly cutOff?: AbortSignal;
}

/**
 * `work`, or a rejection as soon as `signal` aborts (the work itself is left to settle on its own). Every wait of a reader's on the
 * chat goes through it: a cancelled reader is never held by one that does not come back (Python's task cancel ends any await).
 */
export function unlessCutOff<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(new Error("cut off"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error("cut off"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/** Delete the message, or edit it down to the line that says the terminal took the prompt back; true when it is gone either way. */
async function takeAway(to: Conversation, message: string, tries: number, cx: RetractContext): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (attempt > 0) {
      try {
        await unlessCutOff(cx.clock.sleep((cx.retryMs ?? RETRACT_RETRY_MS) * attempt), cx.cutOff);
      } catch {
        return false;
      }
    }
    try {
      if ((await unlessCutOff(to.delete(message), cx.cutOff)).ok) return true;
      // (the chat cannot delete it)
      await unlessCutOff(to.update(message, richMessage(typedTakenBackLine(cx.lang()))), cx.cutOff);
      return true;
    } catch (error) {
      cx.logger.warn("a prompt the terminal took back could not be taken away", { error: errorName(error) });
    }
  }
  return false;
}

/** Take away what shows the prompt `prompt`, each message in up to `tries` tries; what stays is kept for the next try. */
export async function takeAwayAll(
  echoes: TypedEchoes,
  prompt: string,
  to: Conversation,
  tries: number,
  cx: RetractContext,
): Promise<void> {
  const left: string[] = [];
  for (const message of echoes.of(prompt)) if (!(await takeAway(to, message, tries, cx))) left.push(message);
  echoes.settle(prompt, left);
}

/** One more try at every prompt the terminal took back whose messages stay; a prompt that has had `RETRACT_DRAINS` of them is let go. */
export async function drainTakenBack(echoes: TypedEchoes, to: Conversation, cx: RetractContext): Promise<void> {
  for (const [prompt, tries] of echoes.pending()) {
    if (tries >= RETRACT_DRAINS) {
      cx.logger.warn("a prompt the terminal took back could not be taken away: given up");
      echoes.settle(prompt, []);
    } else {
      echoes.tried(prompt);
      await takeAwayAll(echoes, prompt, to, 1, cx);
    }
  }
}
