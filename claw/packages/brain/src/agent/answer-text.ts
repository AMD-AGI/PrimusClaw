// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A run's `finalText` is everything the model wrote, including the line it often writes to itself before calling a tool ("Need the
 * policy first."). To someone who asked in Chinese, that English line ahead of the answer is noise. `answerText` is the text without
 * those lines.
 *
 * The rule errs towards keeping: a note left in is a blemish, an answer dropped is lost. A one-line text before a tool call can also be
 * the answer itself ("42", then a call that saves it, then "saved"), and in one language nothing tells the two apart. So a line is
 * taken for a note only when it is in another language than the answer that follows it.
 */

/** The longest text taken for a working note, in characters: a note is one short sentence, and a paragraph of real content is longer. */
export const WORKING_NOTE_MAX_CHARS = 300;
/** The fewest words of a working note. A name, a number, a path or a command is no sentence, and it may be the answer. */
const WORKING_NOTE_MIN_WORDS = 3;

/**
 * The longest `answerText` carried. It goes on the completion beside `final_text`, and a completion too large to publish would cost
 * the whole turn; past this, readers fall back to `final_text`.
 */
export const ANSWER_TEXT_MAX_CHARS = 64 * 1024;

const EAST_ASIAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LATIN_WORD = /[A-Za-z][A-Za-z'’]+/g;
/** One line that starts with a capital letter and ends as a sentence does. */
const SENTENCE = /^[A-Z][^\r\n]*[.!…:]$/;
/** A word that stands alone between spaces: `claw/packages/api` and `kubectl-ctx` have none. */
const PROSE_WORD = /(?<!\S)["'(“]?[A-Za-z][A-Za-z'’]*[.,:;!…)"'”]*(?!\S)/g;
/** Four words in a row with nothing else between them: English prose, not a name or a command inside a sentence of another language. */
const LATIN_PHRASE = /[A-Za-z][A-Za-z'’]*(?:[ ,;:]+[A-Za-z][A-Za-z'’]*){3}/;
const count = (text: string, what: RegExp): number => text.match(what)?.length ?? 0;

/**
 * `textParts` without the working notes, or undefined when nothing is left out (or the result is too long to carry).
 *
 * A part is a note only when all of these hold: its model turn also called a tool (`toolTurnParts`, by index); it is one sentence on
 * one line (`SENTENCE`), of at least WORKING_NOTE_MIN_WORDS words that stand alone and at most WORKING_NOTE_MAX_CHARS characters, none
 * of them Chinese, Japanese or Korean; and
 * `closing`, what the turn that ended the run wrote, is longer and written in one of those languages throughout, with no English phrase
 * in it. With no closing text there is nothing to compare with and nothing is left out: the earlier text may be the answer itself.
 */
export function answerWithoutNotes(
  textParts: readonly string[], toolTurnParts: ReadonlySet<number>, closing: string,
): string | undefined {
  // Names, commands and units stay Latin in such an answer, so it is compared by characters against words.
  const written = count(closing, EAST_ASIAN);
  if (written === 0 || written < count(closing, LATIN_WORD) || LATIN_PHRASE.test(closing)) return undefined;
  const kept = textParts.filter((part, i) => {
    const note = part.trim();
    return !(toolTurnParts.has(i) && note.length <= WORKING_NOTE_MAX_CHARS && note.length < closing.length
      && SENTENCE.test(note) && count(note, EAST_ASIAN) === 0 && count(note, PROSE_WORD) >= WORKING_NOTE_MIN_WORDS);
  });
  if (kept.length === textParts.length) return undefined;
  const answer = kept.join("\n").trim();
  if (answer === textParts.join("\n").trim() || answer.length > ANSWER_TEXT_MAX_CHARS) return undefined;
  return answer;
}
