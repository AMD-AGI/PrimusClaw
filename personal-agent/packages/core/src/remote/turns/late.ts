// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { type RemoteStep } from "../events.js";
import type { FinishWith, TurnDisplay } from "./display.js";

/** A turn that has shown nothing for this long is begun all the same, so that the chat sees it is being worked on. */
export const LATE_BEGIN_MS = 2000;

/**
 * A display begun only once there is something to show (or after `wait`), for a message sent behind another one into a terminal:
 * when that one's turn took it in, its end comes at once with nothing to say, and nothing must have been opened in the chat.
 */
export class LateTurn implements TurnDisplay {
  private begun = false;
  private closed = false;
  private readonly timer = new AbortController();

  constructor(
    private readonly inner: TurnDisplay,
    private readonly wait: (signal: AbortSignal) => Promise<void>,
  ) {}

  get tail(): string {
    return this.inner.tail;
  }

  set tail(line: string) {
    this.inner.tail = line;
  }

  begin(): void {
    this.wait(this.timer.signal).then(
      () => {
        this.open();
      },
      () => undefined, // (aborted: begun or closed meanwhile)
    );
  }

  progress(step: RemoteStep): void {
    const shown = [step.chunk, step.tool, step.plan, step.permission, step.queued, step.note];
    if (!step.finished && shown.some((one) => one !== null)) this.open();
    if (this.begun) this.inner.progress(step);
  }

  close(hard?: boolean): void {
    this.closed = true;
    this.timer.abort();
    if (this.begun) this.inner.close(hard);
  }

  movedOn(): void {
    if (this.begun) this.inner.movedOn?.();
  }

  finish(parts: readonly string[], options: FinishWith): Promise<void> {
    if (!this.begun && parts.length === 0) {
      this.close();
      return Promise.resolve();
    }
    this.open();
    this.closed = true;
    return this.inner.finish(parts, options);
  }

  async handOver(): Promise<void> {
    if (this.begun) await this.inner.handOver?.();
  }

  private open(): void {
    if (this.begun || this.closed) return;
    this.begun = true;
    this.timer.abort();
    this.inner.begin();
  }
}
