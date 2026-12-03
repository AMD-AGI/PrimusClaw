// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The chat messages that show what was typed at the terminal the chat shares, by the id the prompt has in the terminal's
 * conversation. A prompt typed there is shown in the chat as it is typed (one message for each block of text in it); when the
 * terminal takes it back (the person pressed Esc before anything came of it and Claude Code put the text back into the box), the
 * messages are taken away, so the chat shows what the terminal shows. A message that could not be taken away stays here, marked, for
 * the next try. Kept in memory for the few prompts a person has under way: a worker that restarts has forgotten them, and what it
 * showed before stays.
 */
import type { MessageId } from "../../ports/surface.js";

/** How many prompts' messages are kept per chat. */
export const ECHOES_KEPT = 16;

interface Shown {
  messages: MessageId[];
  /** The terminal took the prompt back: how many tries (after the first) its messages have had since; null while it stands. */
  tries: number | null;
}

export class TypedEchoes {
  private readonly posted = new Map<string, Shown>();
  /** Prompts the terminal took back before any message of theirs was recorded (a post that landed late may still be). */
  private readonly early = new Set<string>();

  /** `message` shows `prompt` (or one more block of it). */
  remember(prompt: string, message: MessageId): void {
    const shown = this.posted.get(prompt) ?? { messages: [], tries: this.early.delete(prompt) ? 0 : null };
    this.posted.delete(prompt); // (the newest prompt goes last, so the oldest is the one let go)
    shown.messages.push(message);
    this.posted.set(prompt, shown);
    for (const oldest of this.posted.keys()) {
      if (this.posted.size <= ECHOES_KEPT) break;
      this.posted.delete(oldest);
    }
  }

  /** The messages that show `prompt`, oldest first; none when it was not shown (or was let go). */
  of(prompt: string): readonly MessageId[] {
    return this.posted.get(prompt)?.messages ?? [];
  }

  /**
   * The terminal took `prompt` back: false when it was not shown (nothing to take away now). One whose post is still in flight (it
   * lands after the reader was cancelled) is remembered as taken back, so that its message goes as soon as it is recorded.
   */
  takeBack(prompt: string): boolean {
    const shown = this.posted.get(prompt);
    if (shown === undefined) {
      this.early.delete(prompt);
      this.early.add(prompt);
      for (const oldest of this.early) {
        if (this.early.size <= ECHOES_KEPT) break;
        this.early.delete(oldest);
      }
      return false;
    }
    shown.tries ??= 0;
    return true;
  }

  /** The prompts the terminal took back whose messages are still to be taken away, with the tries each has had since the first. */
  pending(): ReadonlyMap<string, number> {
    const pending = new Map<string, number>();
    for (const [prompt, shown] of this.posted) if (shown.tries !== null) pending.set(prompt, shown.tries);
    return pending;
  }

  /** Another try at `prompt` is made: counted. */
  tried(prompt: string): void {
    const shown = this.posted.get(prompt);
    if (shown?.tries != null) shown.tries += 1;
  }

  /** `left` are the messages of `prompt` still to be taken away (a taking away that failed): none forgets the prompt. */
  settle(prompt: string, left: readonly MessageId[]): void {
    const shown = this.posted.get(prompt);
    if (shown === undefined) return;
    if (left.length === 0) this.posted.delete(prompt);
    else shown.messages = [...left];
  }
}
