// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a Claude Code agent's transcript says of its tool calls: each `tool_use` and, once the call is over, its `tool_result`.
 * Claude Code writes a result as soon as that call ends, while the hooks that follow one can be a long way off (`PostToolBatch`
 * comes when the whole batch is over). So approvals.ts reads it to tell that a request is over (measured on 2.1.355: the result of
 * a call Claude Code denied by itself is there within 0.2 s, while another call of its batch still runs).
 *
 * Read-only, and only what was appended since the last look. Anything that cannot be read says nothing.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isObject } from "./util.js";

/** The most of a transcript one look reads: a file that grew by more has its end read, as at the first look. */
export const TRANSCRIPT_READ_MAX = 4 * 1024 * 1024;
/** The most calls of one transcript kept: the older ones are forgotten. */
const USES_MAX = 1000;

/** `input` is the call's, as {@link canon} gives it. */
export interface ToolUse { id: string; name: string; input: string; at: number }
/** `rejected`: Claude Code marks the result as the person's own refusal (a call stopped while it ran is marked so too). */
export interface ToolResult { failed: boolean; text: string; at: number; rejected: boolean }

/** A hash of the canonical JSON of a call's input, to tell whether two say the same call without keeping it. */
export const canon = (v: unknown): string => createHash("sha256")
  .update(JSON.stringify(v, (_k, x) => (isObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x)) ?? "").digest("base64");

/** An agent's record: the conversation's (`transcriptPath`) for the main one, else the subagent's, a workflow agent's one level further. */
export async function agentTranscript(transcriptPath: string, agentId: string | null): Promise<string | null> {
  if (agentId === null) return transcriptPath;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(agentId)) return null;
  const dir = path.join(transcriptPath.slice(0, -".jsonl".length), "subagents");
  const name = `agent-${agentId}.jsonl`;
  const there = async (file: string) => (await fs.promises.stat(file).then((s) => s.isFile(), () => false) ? file : null);
  const own = await there(path.join(dir, name));
  if (own) return own;
  const runs = await fs.promises.readdir(path.join(dir, "workflows")).catch(() => [] as string[]);
  for (const run of runs) {
    const file = await there(path.join(dir, "workflows", run, name));
    if (file) return file;
  }
  return null;
}

/** One transcript, followed from the end it had at the first look. */
export class TranscriptCalls {
  /** The calls in the order written, and the results of those that are over, by call id. */
  readonly uses: ToolUse[] = [];
  readonly results = new Map<string, ToolResult>();
  private offset: number | null = null;
  private partial = Buffer.alloc(0);

  /** Read what was appended to `file`, which must lie under `projects` (links resolved). */
  async read(file: string, projects: string): Promise<void> {
    let handle: fs.promises.FileHandle | null = null;
    try {
      const real = await fs.promises.realpath(file);
      if (!real.startsWith((await fs.promises.realpath(projects)) + path.sep)) return;
      handle = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const st = await handle.stat();
      if (!st.isFile()) return;
      let from = this.offset ?? 0;
      // (cut mid-line: what is left of that line does not parse and is passed over)
      if (this.offset === null || st.size < from || st.size - from > TRANSCRIPT_READ_MAX) {
        from = Math.max(0, st.size - TRANSCRIPT_READ_MAX);
        this.partial = Buffer.alloc(0);
      }
      const buf = Buffer.alloc(st.size - from);
      const { bytesRead } = await handle.read(buf, 0, buf.length, from);
      this.offset = from + bytesRead;
      const all = Buffer.concat([this.partial, buf.subarray(0, bytesRead)]);
      const end = all.lastIndexOf(10) + 1;
      // (a line still being written waits for its end)
      this.partial = all.length - end > TRANSCRIPT_READ_MAX ? Buffer.alloc(0) : Buffer.from(all.subarray(end));
      for (const line of all.subarray(0, end).toString("utf8").split("\n")) this.take(line);
    } catch {
      // Missing or unreadable: the hooks' events still end the request.
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private take(line: string): void {
    if (!line.includes('"tool_use')) return;
    let doc: unknown;
    try { doc = JSON.parse(line); } catch { return; }
    if (!isObject(doc) || !isObject(doc.message) || !Array.isArray(doc.message.content)) return;
    const at = typeof doc.timestamp === "string" ? Date.parse(doc.timestamp) : NaN;
    if (!Number.isFinite(at)) return;
    for (const b of doc.message.content) {
      if (!isObject(b)) continue;
      if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
        this.uses.push({ id: b.id, name: b.name, input: canon(b.input), at });
        if (this.uses.length > USES_MAX) this.results.delete(this.uses.shift()!.id);
      } else if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
        const parts = Array.isArray(b.content) ? b.content : [b.content];
        const first = parts.map((c) => (typeof c === "string" ? c : isObject(c) && typeof c.text === "string" ? c.text : "")).join("");
        this.results.set(b.tool_use_id, { failed: b.is_error === true, text: first.slice(0, 200), at, rejected: doc.toolDenialKind === "user-rejected" });
      }
    }
  }
}
