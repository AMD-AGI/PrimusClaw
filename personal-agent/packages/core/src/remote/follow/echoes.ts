// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The chat messages that show what was typed at the terminal the chat shares, by the id the prompt has in the terminal's
 * conversation. A prompt typed there is shown in the chat as it is typed (one message for each block of text in it); when the
 * terminal takes it back (the person pressed Esc before anything came of it and Claude Code put the text back into the box), the
 * messages are taken away, so the chat shows what the terminal shows. Kept in memory for the few prompts a person has under way: a
 * worker that restarts has forgotten them, and what it showed before stays.
 */
import type { MessageId } from "../../ports/surface.js";

/** How many prompts' messages are kept per chat. */
export const ECHOES_KEPT = 16;
/** How many messages of one prompt are kept (a prompt has a few blocks of text at most). */
export const ECHOES_PER_PROMPT = 8;

export class TypedEchoes {
  private readonly posted = new Map<string, MessageId[]>();

  /** `message` shows `prompt` (or one more block of it). */
  remember(prompt: string, message: MessageId): void {
    const shown = this.posted.get(prompt) ?? [];
    this.posted.delete(prompt); // (the newest prompt goes last, so the oldest is the one let go)
    if (shown.length < ECHOES_PER_PROMPT) shown.push(message);
    this.posted.set(prompt, shown);
    for (const oldest of this.posted.keys()) {
      if (this.posted.size <= ECHOES_KEPT) break;
      this.posted.delete(oldest);
    }
  }

  /** The messages that show `prompt`, oldest first; none when it was not shown (or was let go). */
  of(prompt: string): readonly MessageId[] {
    return this.posted.get(prompt) ?? [];
  }

  /** `left` are the messages of `prompt` still to be taken away (a taking away that failed): none forgets the prompt. */
  settle(prompt: string, left: readonly MessageId[]): void {
    if (left.length === 0) this.posted.delete(prompt);
    else if (this.posted.has(prompt)) this.posted.set(prompt, [...left]);
  }
}
