// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a conversation open in a terminal waits on (the calls it has no result for), read from the end of its transcript (pending-tool.ts). The entries are the shapes
 * Claude Code 2.1.332 was measured to write: every content block of an assistant message is a line of its own, a tool call is
 * written before the dialog that asks about it opens, and its result is a `user` line of `tool_result` blocks after it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { pendingToolsIn, pendingToolsOfTail, waitingOn } from "../src/pending-tool.js";
import { tmpdir } from "./support/tmp.js";

const jl = (...entries: Array<Record<string, unknown>>) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
const call = (id: string, name: string, input: Record<string, unknown>) =>
  ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (...ids: string[]) =>
  ({ type: "user", message: { role: "user", content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "ok" })) }, toolUseResult: {} });
const text = (t: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: t }] } });
const prompt = (t: string) => ({ type: "user", message: { role: "user", content: t }, promptSource: "user" });
const NOISE = [{ type: "system", subtype: "turn_duration" }, { type: "last-prompt", lastPrompt: "x" }, { type: "api-request" }, { type: "cost-state" }];

const names = (calls: Array<{ tool_name: string }>) => calls.map((c) => c.tool_name);

describe("the tool calls a conversation waits on", () => {
  test("the call with no result yet, whatever else Claude Code wrote after it", () => {
    const tail = jl(prompt("clean up"), text("I will remove them."), call("t1", "Bash", { command: "rm -rf $VICTIM/*", description: "d" }), ...NOISE);
    assert.deepEqual(pendingToolsOfTail(tail), [{ tool_name: "Bash", tool_input: { command: "rm -rf $VICTIM/*", description: "d" } }]);
  });

  test("none once its result is written, or when the turn ends on words or a new prompt", () => {
    assert.deepEqual(pendingToolsOfTail(jl(prompt("go"), call("t1", "Bash", { command: "ls" }), result("t1"), ...NOISE)), []);
    assert.deepEqual(pendingToolsOfTail(jl(prompt("go"), call("t1", "Bash", { command: "ls" }), result("t1"), text("done"))), []);
    assert.deepEqual(pendingToolsOfTail(jl(call("t1", "Bash", { command: "ls" }), prompt("never mind"))), []);
    assert.deepEqual(pendingToolsOfTail(""), []);
  });

  test("calls made together are answered in any order: the ones without a result are named, oldest first", () => {
    const both = jl(prompt("go"), text("two things"), call("a", "Bash", { command: "first" }), call("b", "Edit", { file_path: "/w/x.ts" }), ...NOISE);
    assert.deepEqual(names(pendingToolsOfTail(both)), ["Bash", "Edit"], "both ask: both named");
    assert.deepEqual(names(pendingToolsOfTail(jl(prompt("go"), call("a", "Bash", { command: "first" }), call("b", "Edit", { file_path: "/w/x.ts" }), result("a")))), ["Edit"]);
    // The later call finished (a read needs no question) while the earlier one still asks: it is the earlier one that waits.
    assert.deepEqual(names(pendingToolsOfTail(jl(prompt("go"), text("two things"), call("a", "Bash", { command: "rm -rf $X/*" }), call("b", "Read", { file_path: "/w/x.ts" }), result("b"), ...NOISE))), ["Bash"]);
    assert.deepEqual(pendingToolsOfTail(jl(prompt("go"), call("a", "Bash", { command: "first" }), call("b", "Edit", { file_path: "/w/x.ts" }), result("a", "b"))), []);
    // A run of calls over several messages with no words between them: the answered ones are skipped, the one that asks is found.
    assert.deepEqual(names(pendingToolsOfTail(jl(prompt("go"), call("a", "Read", { file_path: "/w/a" }), result("a"), call("b", "Read", { file_path: "/w/b" }), result("b"), call("c", "Bash", { command: "ls" })))), ["Bash"]);
  });

  test("an earlier call that was never answered does not count once a later turn went on", () => {
    assert.deepEqual(pendingToolsOfTail(jl(call("old", "Bash", { command: "ls" }), prompt("skip it"), text("ok"), call("t2", "Bash", { command: "pwd" }), result("t2"))), []);
    assert.deepEqual(names(pendingToolsOfTail(jl(call("old", "Bash", { command: "ls" }), text("on to the next"), call("t2", "Bash", { command: "pwd" })))), ["Bash"]);
    assert.equal(pendingToolsOfTail(jl(call("old", "Bash", { command: "ls" }), text("on to the next"), call("t2", "Edit", { file_path: "/w/x" })))[0]!.tool_name, "Edit", "only the newest run");
  });

  test("a line cut in the middle (the tail starts anywhere), lines that are not JSON, and meta lines are ignored", () => {
    const tail = `ssage":{"content":"cut"}}\nnot json\n` + jl(call("t1", "Write", { file_path: "/w/new.ts", content: "x" }), { type: "user", isMeta: true, message: { role: "user", content: "<system-reminder>x</system-reminder>" } });
    assert.deepEqual(names(pendingToolsOfTail(tail)), ["Write"]);
  });

  test("said as the card says it: the tool and what it would do, one line; a question by its words; several joined, the rest counted", () => {
    const one = (tool_name: string, tool_input: Record<string, unknown>) => waitingOn([{ tool_name, tool_input }]);
    assert.equal(one("Bash", { command: "rm -rf\n  $VICTIM/*" }), "Run: rm -rf $VICTIM/*");
    assert.equal(one("Edit", { file_path: "/w/x.ts" }), "Edit /w/x.ts");
    assert.equal(one("mcp__fs__read", {}), "MCP tool fs / read");
    assert.equal(one("AskUserQuestion", { questions: [{ question: "Which color?", options: [] }] }), "Question: Which color?");
    assert.equal(one("AskUserQuestion", {}), "AskUserQuestion");
    assert.equal(one("ExitPlanMode", {}), "ExitPlanMode");
    const c = (n: number) => ({ tool_name: "Bash", tool_input: { command: `cmd${n}` } });
    assert.equal(waitingOn([c(1), c(2)]), "Run: cmd1; Run: cmd2");
    assert.equal(waitingOn([c(1), c(2), c(3), c(4), c(5)]), "Run: cmd1; Run: cmd2; Run: cmd3; +2 more");
  });

  test("a file: only its end is read, and a missing or unreadable one says nothing", () => {
    const dir = tmpdir("cc-pend-");
    const f = path.join(dir, "t.jsonl");
    // Far more than the window before the call: the cut first line is dropped, the call is found.
    fs.writeFileSync(f, jl(...Array.from({ length: 4000 }, (_, i) => text(`filler ${i} ${"x".repeat(200)}`))) + jl(call("t1", "Bash", { command: "make" })));
    assert.deepEqual(names(pendingToolsIn(f)), ["Bash"]);
    assert.deepEqual(pendingToolsIn(path.join(dir, "missing.jsonl")), []);
    assert.deepEqual(pendingToolsIn(dir), [], "a directory is no transcript");
  });
});
