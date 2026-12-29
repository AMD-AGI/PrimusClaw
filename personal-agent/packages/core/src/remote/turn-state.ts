// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { SseEvent } from "../claw/model.js";
import type { PublicErrors } from "../public-error/public-errors.js";
import { type RemoteStep, NOTHING, decode, remoteStep } from "./events.js";
import { SEEN_KEPT, SEGMENT_KEEP_CHARS } from "./limits.js";
import { cpLength, cpSlice, pyStrip } from "../text/py-text.js";

/** Claw's number of the prompt an event says is over (its turn ended, or the machine refused it), null when it says neither. */
export function endedPrompt(step: RemoteStep): number | null {
  if (step.replay) return null;
  if (step.finished) return step.endsSeq;
  return step.rejected?.type === "prompt" ? step.rejected.cmdSeq : null;
}

/**
 * One turn of a remote agent, folded event by event. The stream is read from the cursor after the previous turn's end, so every
 * message chunk until the turn's end is this turn's. Like Claw's own turns, the answer is the agent's last piece of text: the text
 * before a tool call is narration, shown while it runs. (A message that was in front of this one and ends while this one is read has
 * its answer there too, before this one's.) What it holds is bounded, however long a turn runs.
 */
export class RemoteTurnState {
  /** Event ids already seen, oldest first (at most SEEN_KEPT). */
  readonly seen = new Set<string>();
  /** Message text, one entry per stretch between tool calls (the newest, `dropOld`). */
  readonly segments: string[] = [];
  /** The answers of the messages in front of this one, which ended while it was read. */
  private before = "";
  stopReason = "";
  ended = false;
  folded = false;
  wholeReply = false;
  closed: string | null = null;
  note: string | null = null;
  /** The machine refused this turn's own prompt: it never ran. */
  refused = false;
  private toolSinceText = true;

  constructor(
    private readonly errors: PublicErrors,
    /**
     * Claw's number of the prompt this turn answers, read at each event (a queued message's reader may start before its send has
     * answered): the connector's refusal of it ends the turn (no `turn_end` follows one).
     */
    private readonly seqOf: () => number | undefined = () => undefined,
    /** Told of every prompt of the session that is over, this turn's or not (`endedPrompt`), and why the machine refused it. */
    private readonly onEnded: (cmdSeq: number, refused: string | null) => void = () => undefined,
  ) {}

  feed(event: SseEvent): RemoteStep {
    if (event.id && this.seen.has(event.id)) return NOTHING;
    if (event.id) this.remember(event.id);
    const step = decode(event, this.errors);
    if (step.replay) return step;
    this.noteEnded(step);
    // (the end of another prompt's turn, one queued in front of this one: not this turn's, and what it answered is kept)
    if (this.othersEnd(step)) {
      this.keepAnswer(step.wholeReply);
      return remoteStep({ endsSeq: step.endsSeq, wholeReply: this.keepsEnd });
    }
    if (step.chunk?.kind === "message") {
      this.addText(step.chunk.text);
    } else if (step.tool) {
      this.toolSinceText = true;
    }
    if (step.finished) this.end(step.stopReason, step.note);
    this.mark(step);
    if (step.closed !== null) this.closed = step.closed;
    // (the connector refused this turn's own prompt: no turn_end follows that)
    if (this.refusedOwn(step)) {
      this.refused = true;
      this.end("error", step.rejected?.reason ?? null);
    }
    return step;
  }

  private noteEnded(step: RemoteStep): void {
    const over = endedPrompt(step);
    if (over !== null) this.onEnded(over, step.rejected?.reason ?? null);
  }

  /** What a turn's end says of how its reply is told. */
  private mark(step: RemoteStep): void {
    if (step.folded) this.folded = true;
    if (step.wholeReply) this.wholeReply = true;
  }

  /** A turn end that names another prompt than this turn's, or none: a turn the agent took by itself, that this message waited for. */
  private othersEnd(step: RemoteStep): boolean {
    const mine = this.seqOf();
    return step.finished && mine !== undefined && step.endsSeq !== null && step.endsSeq !== mine;
  }

  /** The connector refused the prompt this turn answers. */
  private refusedOwn(step: RemoteStep): boolean {
    const mine = this.seqOf();
    return step.rejected?.type === "prompt" && mine !== undefined && step.rejected.cmdSeq === mine;
  }

  private end(stopReason: string, note: string | null): void {
    this.ended = true;
    this.stopReason = stopReason;
    this.note = note;
  }

  /**
   * The agent's last piece of text, stripped; every piece, for a turn that says its whole text is the reply. The answers of the
   * messages in front of this one come first, a paragraph each.
   */
  get answer(): string {
    return this.said(this.wholeReply);
  }

  /** Of an answer too long for the chat the end is kept: it holds more than one message's, or all the agent wrote is the reply. */
  get keepsEnd(): boolean {
    return this.wholeReply || this.before !== "";
  }

  private said(whole: boolean): string {
    const pieces = this.segments.map((text) => pyStrip(text)).filter(Boolean);
    return [this.before, ...(whole ? pieces : pieces.slice(-1))].filter(Boolean).join("\n\n");
  }

  /** The answer so far, and the text is forgotten (the event ids already seen are not): what a reader that goes on after a
   * piece of the agent's output was delivered folds the next piece from. */
  takeAnswer(): string {
    const text = this.answer;
    this.before = "";
    this.segments.length = 0;
    this.toolSinceText = true;
    this.ended = false;
    this.folded = false;
    this.wholeReply = false;
    this.stopReason = "";
    this.note = null;
    return text;
  }

  private remember(id: string): void {
    this.seen.add(id);
    for (const oldest of this.seen) {
      if (this.seen.size <= SEEN_KEPT) break;
      this.seen.delete(oldest);
    }
  }

  /** Forgets the oldest text that the newer text leaves no room for in the messages of a reply. */
  private dropOld(): void {
    let kept = 0;
    let from = this.segments.length;
    while (from > 0 && kept < SEGMENT_KEEP_CHARS) kept += cpLength(this.segments[(from -= 1)] ?? "");
    this.segments.splice(0, from);
  }

  /**
   * A message in front of this one is over: what it was answered stays, whatever is written next (of too much, the end). `whole`:
   * its turn took other messages in, this one perhaps, and all it wrote is the reply.
   */
  private keepAnswer(whole: boolean): void {
    this.before = cpSlice(this.said(whole), -SEGMENT_KEEP_CHARS);
    this.segments.length = 0;
    this.toolSinceText = true;
  }

  private addText(text: string): void {
    if (this.toolSinceText || this.segments.length === 0) {
      this.dropOld();
      this.segments.push("");
      this.toolSinceText = false;
    }
    const last = this.segments.length - 1;
    this.segments[last] = cpSlice((this.segments[last] ?? "") + text, 0, SEGMENT_KEEP_CHARS);
  }
}
