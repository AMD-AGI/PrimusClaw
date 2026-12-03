// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The chat messages that show what was typed at the terminal the chat shares, by the id the prompt has in the terminal's
 * conversation. A prompt typed there is shown in the chat as it is typed; when the terminal takes it back (the person pressed Esc
 * before anything came of it and Claude Code put the text back into the box), the message is taken away, so the chat shows what the
 * terminal shows. Kept in memory for the few prompts a person has under way: a worker that restarts has forgotten them, and what it
 * showed before stays.
 */
import type { MessageId } from "../../ports/surface.js";

/** How many prompts' messages are kept per chat. */
export const ECHOES_KEPT = 16;

export class TypedEchoes {
  private readonly posted = new Map<string, MessageId>();

  remember(prompt: string, message: MessageId): void {
    this.posted.delete(prompt);
    this.posted.set(prompt, message);
    for (const oldest of this.posted.keys()) {
      if (this.posted.size <= ECHOES_KEPT) break;
      this.posted.delete(oldest);
    }
  }

  /** The message that shows `prompt`, which is then forgotten; undefined when none was shown (or it was let go). */
  take(prompt: string): MessageId | undefined {
    const message = this.posted.get(prompt);
    this.posted.delete(prompt);
    return message;
  }
}
