// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The fenced code blocks of a text, read as the chat's rich text reads them, and a long text's blocks kept whole over a cut. */
import { cpLength, PY_SPACE, pyRstrip, pyStrip } from "./py-text.js";

/** What the chat's rich text drops before it reads anything: controls and bidi overrides (the rich text's own set). */
// eslint-disable-next-line no-control-regex -- the control characters are exactly what the rich text drops
export const DROPPED_BY_RICH_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;
/** A fence line as the rich text reads one. */
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)/su;
/** A table's separator line as the rich text reads one (`|---|:--:|`). */
export const TABLE_SEP = new RegExp(
  `^[${PY_SPACE}]*(?:\\|[${PY_SPACE}]*)?:?-+:?[${PY_SPACE}]*\\|(?:[${PY_SPACE}]*:?-+:?[${PY_SPACE}]*\\|)*(?:[${PY_SPACE}]*:?-+:?[${PY_SPACE}]*)?$`,
  "u",
);

/** `text`'s lines with their ends, a line ending at `\r\n`, `\r` or `\n` and nowhere else (unlike `str.splitlines`). */
export function linesOf(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text.charAt(at);
    if (ch === "\n" || (ch === "\r" && text.charAt(at + 1) !== "\n")) {
      lines.push(text.slice(start, at + 1));
      start = at + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

interface Fence {
  readonly marks: string;
  readonly info: string;
}

/** The fence a line is, as the rich text reads it (its end and the characters it drops taken off first); null for none. */
function fenceOf(line: string): Fence | null {
  const m = FENCE.exec(line.replace(/[\r\n]+$/u, "").replace(DROPPED_BY_RICH_TEXT, ""));
  return m ? { marks: m[2] ?? "", info: m[3] ?? "" } : null;
}

function closes(fence: Fence | null, marks: string): boolean {
  return (
    fence !== null &&
    fence.marks.charAt(0) === marks.charAt(0) &&
    fence.marks.length >= marks.length &&
    pyStrip(fence.info) === ""
  );
}

/** Whether a fence opens a code block (a backtick fence whose info string holds a backtick is no fence). */
function opens(fence: Fence | null): fence is Fence {
  return fence !== null && !(fence.marks.startsWith("`") && fence.info.includes("`"));
}

/** Whether lines[n], which opens no code block, is a table's head: it holds a `|` and a separator line follows. */
function isTableHead(lines: readonly string[], n: number): boolean {
  const line = lines[n] ?? "";
  const next = lines[n + 1];
  return pyStrip(line) !== "" && line.includes("|") && next !== undefined && TABLE_SEP.test(pyRstrip(next, "\r\n"));
}

/** `text` in pieces, each with whether it is a fenced code block (one that is not closed runs to the end), lines and fences read
 * as the rich text reads them: a backtick fence whose info string holds a backtick is no fence, and a table comes first (its
 * head, its separator line and the rows after it that hold a `|` are prose, a row that looks like a fence included). */
export function blocks(text: string): [string, boolean][] {
  const pieces: [string, boolean][] = [];
  let prose: string[] = [];
  let code: string[] = [];
  let marks = "";
  let inTable = false;
  const lines = linesOf(text);
  for (const [n, line] of lines.entries()) {
    inTable &&= pyStrip(line) !== "" && line.includes("|");
    const fence = fenceOf(line);
    if (inTable || (!marks && !opens(fence) && isTableHead(lines, n))) {
      prose.push(line);
      inTable = true;
    } else if (marks) {
      code.push(line);
      if (closes(fence, marks)) {
        pieces.push([code.join(""), true]);
        code = [];
        marks = "";
      }
    } else if (opens(fence)) {
      if (prose.length > 0) pieces.push([prose.join(""), false]);
      prose = [];
      marks = fence.marks;
      code = [line];
    } else {
      prose.push(line);
    }
  }
  if (code.length > 0) pieces.push([code.join(""), true]);
  if (prose.length > 0) pieces.push([prose.join(""), false]);
  return pieces;
}

/** Whether `text` holds a fenced code block. */
export function hasCode(text: string): boolean {
  return blocks(text).some(([, isCode]) => isCode);
}

/** A fenced code block of a text by its places in it: `start` to `end` (no end when it is not closed), its code from `from` to
 * `to`, and the lines around that. */
interface CodeBlock {
  readonly start: number;
  readonly from: number;
  readonly to: number;
  readonly end: number;
  readonly opening: string;
  readonly marks: string;
}

/** The longest opening line that is said again in every message (a language and a file name are far below it). */
const OPENING_CHARS_MAX = 500;

/** The fenced code blocks of `text`, without those whose opening line is too long to be said again. */
function codeBlocks(text: string): CodeBlock[] {
  const found: CodeBlock[] = [];
  let start = 0;
  for (const [piece, isCode] of blocks(text)) {
    const end = start + piece.length;
    const [first = "", ...code] = linesOf(piece);
    const opening = pyRstrip(first);
    if (isCode && cpLength(opening) <= OPENING_CHARS_MAX) {
      const marks = fenceOf(first)?.marks ?? "";
      const last = code.at(-1) ?? "";
      const closed = closes(fenceOf(last), marks);
      found.push({
        start,
        from: start + first.length,
        to: closed ? end - last.length : end,
        end: closed ? start + pyRstrip(piece).length : Infinity,
        opening,
        marks,
      });
    }
    start = end;
  }
  return found;
}

/**
 * `parts`, the messages `text` was cut into, each with the code blocks a cut went through closed at its end and opened again, with
 * the same opening line, at the start of the next: the chat reads each message on its own, and code outside a block loses its
 * indentation. A cut inside a block's first or last line leaves no piece of that line in the code. A message grows by those lines
 * only; "" for a part that held nothing else. A block whose opening line is over OPENING_CHARS_MAX stays as it was cut.
 */
export function carriedCode(parts: readonly string[], text: string): string[] {
  const code = parts.length < 2 ? [] : codeBlocks(text);
  if (code.length === 0) return [...parts];
  let at = 0;
  return parts.map((part) => {
    const start = Math.max(text.indexOf(part, at), at);
    const end = start + part.length;
    at = end;
    const before = code.find((b) => b.start < start && start < b.end);
    const after = code.find((b) => b.start < end && end < b.end);
    // (from here on the places of the part's own text, without the pieces of a block's first or last line)
    const from = before ? (start < before.to ? Math.max(start, before.from) : before.end) : start;
    const to = after ? Math.min(end, after.to) : end;
    const head = before && start < before.to ? `${before.opening}\n` : "";
    const own = (upTo: number): string => {
      const words = text.slice(from, upTo);
      return `${head}${before && !head ? words.replace(/^[\r\n]+/u, "") : words}`;
    };
    if (!after) return own(end);
    if (pyStrip(text.slice(Math.max(from, after.from), to))) return `${pyRstrip(own(to))}\n${after.marks}`;
    // (nothing of this block is in the part but its first line, which the next one opens with)
    return before === after ? "" : pyRstrip(own(after.start));
  });
}

/** `carriedCode` without the parts that held nothing else. */
export function carryCode(parts: readonly string[], text: string): string[] {
  return carriedCode(parts, text).filter((part) => part);
}
