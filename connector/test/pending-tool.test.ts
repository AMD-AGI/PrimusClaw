// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a conversation open in a terminal waits on, read from the end of its transcript (pending-tool.ts). The entries are the shapes
 * Claude Code 2.1.332 was measured to write: every content block of an assistant message is a line of its own, a tool call is
 * written before the dialog that asks about it opens, and its result is a `user` line of `tool_result` blocks after it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { pendingToolIn, pendingToolOfTail, waitingOn } from "../src/pending-tool.js";
import { tmpdir } from "./support/tmp.js";

const jl = (...entries: Array<Record<string, unknown>>) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
const call = (id: string, name: string, input: Record<string, unknown>) =>
  ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (...ids: string[]) =>
  ({ type: "user", message: { role: "user", content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "ok" })) }, toolUseResult: {} });
const text = (t: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: t }] } });
const prompt = (t: string) => ({ type: "user", message: { role: "user", content: t }, promptSource: "user" });
const NOISE = [{ type: "system", subtype: "turn_duration" }, { type: "last-prompt", lastPrompt: "x" }, { type: "api-request" }, { type: "cost-state" }];

describe("the tool call a conversation waits on", () => {
  test("the newest tool call with no result yet, whatever else Claude Code wrote after it", () => {
    const tail = jl(prompt("clean up"), text("I will remove them."), call("t1", "Bash", { command: "rm -rf $VICTIM/*", description: "d" }), ...NOISE);
    assert.deepEqual(pendingToolOfTail(tail), { tool_name: "Bash", tool_input: { command: "rm -rf $VICTIM/*", description: "d" } });
  });

  test("none once its result is written, or when the turn ends on words or a new prompt", () => {
    assert.equal(pendingToolOfTail(jl(prompt("go"), call("t1", "Bash", { command: "ls" }), result("t1"), ...NOISE)), null);
    assert.equal(pendingToolOfTail(jl(prompt("go"), call("t1", "Bash", { command: "ls" }), result("t1"), text("done"))), null);
    assert.equal(pendingToolOfTail(jl(call("t1", "Bash", { command: "ls" }), prompt("never mind"))), null);
    assert.equal(pendingToolOfTail(""), null);
  });

  test("of several calls made together, the first without a result: the one the dialog asks about", () => {
    const both = jl(prompt("go"), text("two things"), call("a", "Bash", { command: "first" }), call("b", "Edit", { file_path: "/w/x.ts" }), ...NOISE);
    assert.equal(pendingToolOfTail(both)?.tool_name, "Bash");
    assert.equal(pendingToolOfTail(jl(prompt("go"), call("a", "Bash", { command: "first" }), call("b", "Edit", { file_path: "/w/x.ts" }), result("a")))?.tool_name, "Edit");
    assert.equal(pendingToolOfTail(jl(prompt("go"), call("a", "Bash", { command: "first" }), call("b", "Edit", { file_path: "/w/x.ts" }), result("a", "b"))), null);
  });

  test("an earlier call that was never answered does not count once a later turn went on", () => {
    assert.equal(pendingToolOfTail(jl(call("old", "Bash", { command: "ls" }), prompt("skip it"), text("ok"), call("t2", "Bash", { command: "pwd" }), result("t2"))), null);
  });

  test("a line cut in the middle (the tail starts anywhere), and lines that are not JSON, are ignored", () => {
    const tail = `ssage":{"content":"cut"}}\nnot json\n` + jl(call("t1", "Write", { file_path: "/w/new.ts", content: "x" }));
    assert.equal(pendingToolOfTail(tail)?.tool_name, "Write");
  });

  test("said as the card says it: the tool and what it would do, one line; a question by its words", () => {
    assert.equal(waitingOn({ tool_name: "Bash", tool_input: { command: "rm -rf\n  $VICTIM/*" } }), "Run: rm -rf $VICTIM/*");
    assert.equal(waitingOn({ tool_name: "Edit", tool_input: { file_path: "/w/x.ts" } }), "Edit /w/x.ts");
    assert.equal(waitingOn({ tool_name: "mcp__fs__read", tool_input: {} }), "MCP tool fs / read");
    assert.equal(waitingOn({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which color?", options: [] }] } }), "Question: Which color?");
    assert.equal(waitingOn({ tool_name: "AskUserQuestion", tool_input: {} }), "AskUserQuestion");
    assert.equal(waitingOn({ tool_name: "ExitPlanMode", tool_input: {} }), "ExitPlanMode");
  });

  test("a file: only its end is read, and a missing or unreadable one says nothing", () => {
    const dir = tmpdir("cc-pend-");
    const f = path.join(dir, "t.jsonl");
    // Far more than the window before the call: the cut first line is dropped, the call is found.
    fs.writeFileSync(f, jl(...Array.from({ length: 4000 }, (_, i) => text(`filler ${i} ${"x".repeat(200)}`))) + jl(call("t1", "Bash", { command: "make" })));
    assert.equal(pendingToolIn(f)?.tool_name, "Bash");
    assert.equal(pendingToolIn(path.join(dir, "missing.jsonl")), null);
    assert.equal(pendingToolIn(dir), null, "a directory is no transcript");
  });
});
