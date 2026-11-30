// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a conversation open in a terminal waits on, read from the end of its transcript. Claude Code's own account of a wait is two
 * words ("permission prompt", "input needed": its session registry, attach.ts `liveActivity`), which does not tell the person on the
 * phone whether it is the `ls` or the `rm -rf`. The tool call is in the transcript: Claude Code writes it as a line of its own before
 * the dialog that asks about it opens (measured on 2.1.332: a safety check's dialog in bypass mode shows while the transcript's last
 * line is that `tool_use`), and the result as a `user` line of `tool_result` blocks after it. So what the conversation waits on is the
 * calls of its newest run of calls with no result yet. A run's calls can be answered in any order (a read finishes while a command
 * still asks), and one that has no result may be running rather than asking (a sub-agent), so all of them are named, oldest first.
 *
 * Read-only, from the end of the file only; none whenever that does not say (no file, nothing unanswered, a call larger than the tail).
 */
import fs from "node:fs";
import { isObject } from "./util.js";
import { oneLine, toolTitle, type ToolCall } from "./tool-title.js";

/** How much of the end of a transcript is read: far more than the line of one call, which is one assistant content block. */
export const PENDING_TAIL = 256 * 1024;

const blocksOf = (doc: Record<string, unknown>): Array<Record<string, unknown>> => {
  const content = isObject(doc.message) ? doc.message.content : undefined;
  return Array.isArray(content) ? content.filter(isObject) : [];
};

/** At most this many unanswered calls are named; more are counted. */
export const PENDING_CALLS_MAX = 3;

/**
 * The calls a turn has no result for yet, in transcript text (whole lines; the first may be cut and is ignored when it does not
 * parse), oldest first: going back from the end past whatever Claude Code writes around a call (hook summaries, snapshots, costs),
 * through the newest run of calls (results written after them name the ones that are answered) up to what starts the run, a prompt or
 * the words that open the message; none when the end is words, a prompt, or only answered calls.
 */
export function pendingToolsOfTail(text: string): ToolCall[] {
  const answered = new Set<string>();
  const found: ToolCall[] = [];
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let doc: unknown;
    try { doc = JSON.parse(line); } catch { continue; }
    if (!isObject(doc)) continue;
    const blocks = blocksOf(doc);
    if (doc.type === "user") {
      if (doc.isMeta === true) continue;
      const results = blocks.filter((b) => b.type === "tool_result" && typeof b.tool_use_id === "string");
      // Anything but results is a prompt: the turn started there, and nothing before it is waited on.
      if (results.length === 0 || results.length !== blocks.length) break;
      for (const r of results) answered.add(r.tool_use_id as string);
    } else if (doc.type === "assistant") {
      const calls = blocks.filter((b) => b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string");
      if (calls.length === 0) {
        // The words or thinking that open a message (before its calls), or that end the turn (after every call): the run of calls ends.
        if (blocks.some((b) => b.type === "text" || b.type === "thinking" || b.type === "redacted_thinking")) break;
        continue;
      }
      for (const b of calls.reverse()) {
        if (!answered.has(b.id as string)) found.push({ tool_name: b.name as string, tool_input: isObject(b.input) ? b.input : {} });
      }
    }
  }
  return found.reverse();
}

/** The calls a conversation has no result for, from the end of its transcript `file` (a regular file); none when it cannot be read. */
export function pendingToolsIn(file: string): ToolCall[] {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return [];
    const start = Math.max(0, st.size - PENDING_TAIL);
    const buf = Buffer.alloc(st.size - start);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    return pendingToolsOfTail(buf.subarray(0, got).toString("utf8"));
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* already gone */ }
  }
}

/** One call as the card says it; a question by its first words. */
function titleOf(call: ToolCall): string {
  if (call.tool_name === "AskUserQuestion") {
    const first = Array.isArray(call.tool_input.questions) ? call.tool_input.questions.find(isObject) : undefined;
    const q = first ? oneLine(first.question, 160) : "";
    if (q) return `Question: ${q}`;
  }
  return toolTitle(call);
}

/** What a conversation that waits on `calls` is told as: each as the card says it, up to {@link PENDING_CALLS_MAX}, the rest counted. */
export function waitingOn(calls: ToolCall[]): string {
  const shown = calls.slice(0, PENDING_CALLS_MAX).map(titleOf).join("; ");
  return calls.length > PENDING_CALLS_MAX ? `${shown}; +${calls.length - PENDING_CALLS_MAX} more` : shown;
}
