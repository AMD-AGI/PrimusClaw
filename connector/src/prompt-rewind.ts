// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A prompt Claude Code took back into the terminal's box, told from the transcript.
 *
 * A person types a prompt, presses Esc before anything has come back, and Claude Code puts the text back into the box (the turn
 * is cancelled and the prompt is as if never sent). They edit it and send it again. The terminal then shows one prompt. The
 * transcript is appended to, never rewritten, so it holds both: the first prompt stays in the file, with nothing after it but
 * attachments, and the second is written as a new branch of the conversation, as one does when a conversation is rewound to just
 * before the first prompt: its parent (`parentUuid`) is where the conversation stood before the first prompt, which is
 *
 * - the parent the first prompt had (every prompt after the first of a conversation, and the first one too when no hook is installed),
 *   or
 * - the last attachment under the first prompt (the first prompt of a conversation, where Claude Code attaches its context, when
 *   a hook is installed: it keeps what it attached and goes on from there).
 *
 * Measured on Claude Code 2.1.334 and 2.1.335 in a tmux pane. Nothing else marks that the prompt was put back: no interrupt note is
 * written (that is written only when something had already come back, and then Claude Code leaves the prompt on the screen and does
 * not restore it).
 *
 * So a prompt is taken back when a later prompt has its parent, or follows its attachments, and nothing came of it: no entry under it
 * but attachments. Anything else under it, an assistant entry, a tool's result, the note of an interrupt, a command's output, means
 * Claude Code went on with it, and it is never taken back: the terminal keeps showing it, and so does the chat. A prompt written
 * right under another (nothing between them) is the conversation going on, never a rewind, and neither is a conversation rewound
 * over turns that were answered (the terminal's own rewind).
 *
 * Read-only and bounded: only the prompts nothing has come of yet, and the attachments hanging from them, are remembered.
 */

/** What the watch takes of one transcript entry that has an id. */
export interface RewindEntry {
  uuid: string;
  /** The entry it follows (`parentUuid`): null for the first of a conversation. */
  parent: string | null;
  /**
   * `prompt`: a prompt a person gave (one the chat shows). `attachment`: context Claude Code adds, which nothing is made of. `other`:
   * anything else (an answer, a tool's result, a note): what a prompt that was acted on has under it.
   */
  kind: "prompt" | "attachment" | "other";
}

/** How many prompts with nothing under them are remembered; a person types one at a time, so this is only a bound. */
const MAX_PROMPTS = 16;
/** How many attachments under those are remembered (the first prompt of a conversation has about ten). */
const MAX_ATTACHMENTS = 256;

export class PromptRewinds {
  /** Prompts nothing has come of yet, oldest first, by the entry each follows. */
  private readonly prompts = new Map<string, string | null>();
  /** Attachments under one of them (or under such an attachment), by the prompt they hang from. */
  private readonly attachments = new Map<string, string>();

  /** Forget everything (the transcript was rewritten, or a new watch starts). */
  reset(): void {
    this.prompts.clear();
    this.attachments.clear();
  }

  /** The ids of the prompts this entry takes back, oldest first; the entry is then remembered as one nothing has come of. */
  see(entry: RewindEntry): string[] {
    if (entry.kind !== "prompt") {
      this.settle(entry);
      return [];
    }
    // (the prompt whose attachments this one follows: Claude Code kept the context it attached to a prompt it put back)
    const following = entry.parent === null ? undefined : this.attachments.get(entry.parent);
    const taken: string[] = [];
    for (const [id, parent] of this.prompts) if (id !== entry.uuid && (parent === entry.parent || id === following)) taken.push(id);
    // (a prompt written right under a prompt nothing had come of is the conversation going on from it, not a rewind)
    if (entry.parent !== null && this.prompts.has(entry.parent)) this.forget(entry.parent);
    for (const id of taken) this.forget(id);
    this.prompts.delete(entry.uuid);
    this.prompts.set(entry.uuid, entry.parent);
    for (const oldest of this.prompts.keys()) {
      if (this.prompts.size <= MAX_PROMPTS) break;
      this.forget(oldest);
    }
    return taken;
  }

  /** An entry that is not a prompt: under a prompt nothing has come of it keeps that so (an attachment) or ends it (anything else). */
  private settle(entry: RewindEntry): void {
    if (entry.parent === null) return;
    const from = this.prompts.has(entry.parent) ? entry.parent : this.attachments.get(entry.parent);
    if (from === undefined) return;
    if (entry.kind === "other") {
      this.forget(from);
      return;
    }
    this.attachments.set(entry.uuid, from);
    for (const oldest of this.attachments.keys()) {
      if (this.attachments.size <= MAX_ATTACHMENTS) break;
      this.attachments.delete(oldest);
    }
  }

  private forget(prompt: string): void {
    this.prompts.delete(prompt);
    for (const [id, from] of this.attachments) if (from === prompt) this.attachments.delete(id);
  }
}
