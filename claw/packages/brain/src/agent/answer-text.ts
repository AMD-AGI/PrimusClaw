// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A run's `finalText` is everything the model wrote, including the line it often writes to itself before calling a tool ("Need the
 * policy first."). A reader handed that as the answer sees the working note ahead of it. `answerText` is the text without those notes.
 */

/**
 * The longest text taken for a working note, in characters. A note is one short sentence on what comes next; this leaves a long one
 * ample room, while a paragraph of real content is longer and stays. The rule errs towards keeping: a note left in is a blemish, an
 * answer dropped is lost.
 */
export const WORKING_NOTE_MAX_CHARS = 300;

/**
 * The longest `answerText` carried. It goes on the completion beside `final_text`, and a completion too large to publish would cost
 * the whole turn; past this, readers fall back to `final_text`.
 */
export const ANSWER_TEXT_MAX_CHARS = 64 * 1024;

/**
 * `textParts` without the working notes, or undefined when nothing is left out (or the result is too long to carry).
 *
 * A part is a note only when all of these hold: its model turn also called a tool (`toolTurnParts`, by index), it is one line, it is
 * at most WORKING_NOTE_MAX_CHARS long, and it is shorter than `closing`, what the turn that ended the run wrote. With no closing
 * text there is nothing to compare with and nothing is left out: the earlier text may be the answer itself.
 */
export function answerWithoutNotes(
  textParts: readonly string[], toolTurnParts: ReadonlySet<number>, closing: string,
): string | undefined {
  if (!closing) return undefined;
  const kept = textParts.filter((part, i) => {
    const note = part.trim();
    return !(toolTurnParts.has(i) && !/[\r\n]/.test(note)
      && note.length <= WORKING_NOTE_MAX_CHARS && note.length < closing.length);
  });
  if (kept.length === textParts.length) return undefined;
  const answer = kept.join("\n").trim();
  if (answer === textParts.join("\n").trim() || answer.length > ANSWER_TEXT_MAX_CHARS) return undefined;
  return answer;
}
