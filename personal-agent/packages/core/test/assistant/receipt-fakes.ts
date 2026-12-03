// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A recording live stream with Teams' rules: text only grows, a final closes it, refusals on demand. */
import { err, ok, type Result } from "../../src/result.js";
import type { MessageId, OutMessage, StreamRefused, StreamUpdateOptions } from "../../src/ports/surface.js";
import type { ReceiptStream } from "../../src/assistant/receipt.js";

export type StreamOp =
  | { readonly op: "inform"; readonly text: string }
  | { readonly op: "emit"; readonly text: string }
  | { readonly op: "final"; readonly message: OutMessage }
  | { readonly op: "update"; readonly id: string; readonly message: OutMessage }
  | { readonly op: "delete"; readonly id: string };

const refused = (reason: string): Result<void, StreamRefused> =>
  err({ kind: "stream_refused", reason, status: 403, code: "ContentStreamNotAllowed" });

export class FakeReceiptStream implements ReceiptStream {
  open = true;
  streamed = "";
  streamId = "stream-1";
  replyTo = "act-1";
  closable = true;
  age = 0;
  readonly ops: StreamOp[] = [];
  /** A final whose text does not start with what was streamed is refused (as Teams may). */
  refuseShrinkingFinal = false;
  refuseUpdates = false;
  refuseAll = false;
  /** Updates are on their way and never answered: each ends only when its sender gives it up (refused then). */
  hangUpdates = false;
  /**
   * Teams' pacing, one request a second: an update waits for its turn (`releaseUpdate`) and is sent then. Given up while it waits
   * (its `signal` or its `beforeSend` aborts) it is refused and never sent; once sent only its `signal` gives it up.
   */
  holdUpdates = false;
  /** An update that was sent is answered only by `answerUpdate` (until then the words are not yet counted as streamed). */
  holdAnswers = false;
  /** The next finals are refused without ending the stream (a transient refusal: a 429, a 5xx), this many. */
  failFinals = 0;
  /** A final Teams refuses ends the stream for good (as `TeamsStream` does for 403 ContentStreamNotAllowed): it takes nothing more. */
  endsOnRefusedFinal = false;
  /** The finals that were refused, in order. */
  readonly refusedFinals: string[] = [];
  private over = false;
  private readonly waiting: (() => void)[] = [];
  private readonly unanswered: (() => void)[] = [];

  ageSeconds(): number {
    return this.age;
  }

  /** An update that is never answered: refused once `options.signal` aborts, else pending for good. */
  private hung(options: StreamUpdateOptions | undefined): Promise<Result<void, StreamRefused>> {
    return new Promise((resolve) => {
      options?.signal?.addEventListener("abort", () => {
        resolve(refused("given up"));
      });
    });
  }

  /** An update that waits for its turn, then for the answer: given up by `signal` at any time, by `beforeSend` until its turn comes. */
  private paced(
    op: { readonly op: "inform" | "emit"; readonly text: string },
    options: StreamUpdateOptions | undefined,
  ): Promise<Result<void, StreamRefused>> {
    return new Promise((resolve) => {
      let sent = false;
      let answer: (() => void) | undefined;
      const turn = (): void => {
        sent = true;
        this.ops.push(op);
        answer = () => {
          if (op.op === "emit") this.streamed = op.text;
          resolve(ok(undefined));
        };
        if (this.holdAnswers) this.unanswered.push(answer);
        else answer();
      };
      this.waiting.push(turn);
      const giveUp = (): void => {
        for (const list of [this.waiting, this.unanswered]) {
          const at = list.indexOf(turn);
          if (at >= 0) list.splice(at, 1);
        }
        if (answer !== undefined) {
          const at = this.unanswered.indexOf(answer);
          if (at >= 0) this.unanswered.splice(at, 1);
        }
        resolve(refused("given up"));
      };
      options?.signal?.addEventListener("abort", giveUp, { once: true });
      options?.beforeSend?.addEventListener(
        "abort",
        () => {
          if (!sent) giveUp();
        },
        { once: true },
      );
    });
  }

  /** The turn of the oldest update that waits for it comes (Teams' second has passed): it is sent. */
  releaseUpdate(): void {
    this.waiting.shift()?.();
  }

  /** The oldest update that was sent is answered. */
  answerUpdate(): void {
    this.unanswered.shift()?.();
  }

  /** How many updates wait for their turn. */
  get waitingUpdates(): number {
    return this.waiting.length;
  }

  /** How many updates were sent and wait for the answer. */
  get unansweredUpdates(): number {
    return this.unanswered.length;
  }

  inform(text: string, options?: StreamUpdateOptions): Promise<Result<void, StreamRefused>> {
    if (this.over) return Promise.resolve(refused("the stream is over"));
    if (this.holdUpdates) return this.paced({ op: "inform", text }, options);
    this.ops.push({ op: "inform", text });
    if (this.hangUpdates) return this.hung(options);
    return Promise.resolve(this.refuseAll ? refused("refused") : ok(undefined));
  }

  emit(text: string, options?: StreamUpdateOptions): Promise<Result<void, StreamRefused>> {
    if (this.over) return Promise.resolve(refused("the stream is over"));
    if (this.holdUpdates) {
      if (!text.startsWith(this.streamed)) return Promise.resolve(refused("shrinks"));
      return this.paced({ op: "emit", text }, options);
    }
    if (this.hangUpdates) {
      this.ops.push({ op: "emit", text });
      return this.hung(options);
    }
    if (this.refuseAll || !text.startsWith(this.streamed)) return Promise.resolve(refused("shrinks"));
    this.ops.push({ op: "emit", text });
    this.streamed = text;
    return Promise.resolve(ok(undefined));
  }

  final(message: OutMessage): Promise<Result<void, StreamRefused>> {
    const body = message.body;
    const text = body.type === "text" ? body.text : body.type === "rich" ? body.markdown : "";
    if (this.over) return Promise.resolve(refused("the stream is over"));
    if (this.failFinals > 0) {
      this.failFinals -= 1;
      this.refusedFinals.push(text);
      return Promise.resolve(refused("final"));
    }
    if (this.refuseAll || (this.refuseShrinkingFinal && this.streamed && !text.startsWith(this.streamed))) {
      this.refusedFinals.push(text);
      if (this.endsOnRefusedFinal) this.over = true;
      return Promise.resolve(refused("final"));
    }
    this.ops.push({ op: "final", message });
    this.open = false;
    return Promise.resolve(ok(undefined));
  }

  update(id: MessageId, message: OutMessage): Promise<void> {
    if (this.refuseUpdates) return Promise.reject(new Error("edit refused"));
    this.ops.push({ op: "update", id, message });
    return Promise.resolve();
  }

  delete(id: MessageId): Promise<void> {
    this.ops.push({ op: "delete", id });
    return Promise.resolve();
  }

  finals(): string[] {
    return this.ops.flatMap((o) => {
      if (o.op !== "final") return [];
      const b = o.message.body;
      return [b.type === "text" ? b.text : b.type === "rich" ? b.markdown : `view:${b.view.name}`];
    });
  }
}
