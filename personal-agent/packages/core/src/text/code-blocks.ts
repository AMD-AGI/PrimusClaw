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

/** A longer opening line is not repeated: its marks alone open the block again. */
const OPENING_MAX = 100;

/** The code block `text` ends in without closing it: its opening line, its marks, and whether no code follows that line. */
function openBlock(text: string): { opening: string; marks: string; empty: boolean } | null {
  const last = blocks(text).at(-1);
  if (!last?.[1]) return null;
  const [first = "", ...code] = linesOf(last[0]);
  const marks = fenceOf(first)?.marks ?? "";
  if (code.length > 0 && closes(fenceOf(code.at(-1) ?? ""), marks)) return null;
  return { opening: pyRstrip(first), marks, empty: code.every((line) => pyStrip(line) === "") };
}

/**
 * `parts`, the messages one text was cut into, with every code block a cut went through closed at the end of its message and
 * opened again, with the same opening line, at the start of the next: the chat reads each message on its own, and code outside a
 * block loses its indentation. A message grows by those lines only; one part, or a text without code, is returned as it is.
 */
export function carryCode(parts: readonly string[]): string[] {
  if (parts.length < 2) return [...parts];
  const out: string[] = [];
  let open: ReturnType<typeof openBlock> = null;
  for (const part of parts) {
    let text = part;
    if (open) {
      const [first = "", ...rest] = linesOf(part);
      // (the cut was right before the block's end: closed above already)
      if (closes(fenceOf(first), open.marks)) text = rest.join("").replace(/^[\r\n]+/u, "");
      else text = `${cpLength(open.opening) > OPENING_MAX ? open.marks : open.opening}\n${part}`;
    }
    open = openBlock(text);
    if (open?.empty) text = pyRstrip(text.slice(0, text.lastIndexOf(open.opening)));
    else if (open) text += `\n${open.marks}`;
    if (text) out.push(text);
  }
  return out;
}
