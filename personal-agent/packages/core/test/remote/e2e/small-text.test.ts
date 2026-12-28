// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The small text under a running answer (Teams' informative updates) for a session open in a terminal, event by event: what it is
// doing now, in the person's language. The events are the ones the connector reads from the terminal's transcript
// (connector/src/attach.ts `transcriptUpdates`): the title is the tool's name and, after ": ", its description, command or file.
import assert from "node:assert/strict";
import { test } from "node:test";

import { type RemoteWorld, type WorldOptions, remoteWorld } from "../../../../../test-support/remote-world.js";
import { type At, attachedToTerminal, connect, quiet } from "./terminal.js";

const CHAT: WorldOptions = { direct: true, streaming: true };
type Json = Record<string, unknown>;

/** Each small text the chat was sent, in order: the one the stream opened with, then the updates. */
const small = (w: RemoteWorld, from = 0): string[] =>
  w.surface.outbox.slice(from).flatMap((r) => (r.op === "stream.open" || r.op === "stream.inform" ? [r.text] : []));

const step = (id: string, name: string, input: Json, what: string): Json => ({
  update: {
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: what ? `${name}: ${what}` : name,
    kind: "other",
    status: "in_progress",
    rawInput: input,
    _meta: { claudeCode: { toolName: name } },
  },
});
const bash = (id: string, about: string): Json => step(id, "Bash", { command: "make x", description: about }, about);
const ended = (id: string, status = "completed"): Json => ({
  update: { sessionUpdate: "tool_call_update", toolCallId: id, status, content: [] },
});
const thought = (text: string): Json => ({
  update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
});

/** One message sent, its turn read, and each event in turn: with the small text sent after each. */
async function replay(w: RemoteWorld, at: At, events: readonly (readonly [string, Json])[]): Promise<string[]> {
  const from = w.surface.outbox.length;
  const n = at.script.prompts.length;
  await w.send("跑一下测试，修掉失败的");
  await w.until(() => at.script.prompts.length === n + 1 && small(w, from).length > 0);
  for (const [type, data] of events) {
    await at.emit(type, data);
    await quiet(60);
  }
  return small(w, from);
}

test("the small text says the step running now and, between two steps, the one just done, never less than it said before", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const said = await replay(w, at, [
      ["agent_thought_chunk", thought("先看日志")],
      ["tool_call", bash("t1", "看构建日志")],
      ["tool_call_update", ended("t1")],
      ["agent_thought_chunk", thought("再看代码")],
      ["tool_call", step("t2", "Read", { file_path: "/home/me/repo/src/a.ts" }, "/home/me/repo/src/a.ts")],
      ["tool_call_update", ended("t2")],
      ["tool_call", step("t3", "Workflow", { script: "x" }, "")],
      ["tool_call", step("t4", "Bash", { command: "npm test" }, "npm test")],
      ["tool_call_update", ended("t4")],
      ["tool_call_update", ended("t3")],
      ["tool_call", bash("t5", "重新部署")],
      ["tool_call_update", ended("t5", "failed")],
      ["tool_call", bash("t6", "看部署状态")],
    ]);
    assert.deepEqual(said, [
      "思考中…",
      "⏳ 看构建日志",
      "✓ 看构建日志 · 思考中…",
      "⏳ 读取文件：a.ts",
      "✓ 读取文件：a.ts · 思考中…",
      "⏳ 执行子任务",
      "⏳ 执行命令：npm test",
      "⏳ 执行子任务",
      "✓ 执行子任务 · 思考中…",
      "⏳ 重新部署",
      "⚠️ 重新部署 失败了，继续执行",
      "⏳ 看部署状态",
    ]);
    // It stops with the turn.
    await at.emit("turn_end", { stopReason: "end_turn", cmd_seq: at.seq(0) });
    await w.idle();
    const over = small(w).length;
    await at.emit("tool_call", bash("t7", "收尾"));
    await quiet();
    assert.equal(small(w).length, over);
  }, CHAT));

test("the small text of a step that writes an item says what the step does, not what the item says", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const about = "把修好的版本发布到生产环境，".repeat(20); // (longer than a title: the connector cuts it)
    const said = await replay(w, at, [
      ["tool_call", step("t1", "TaskCreate", { subject: "发布", description: about }, `${about.slice(0, 80)}…`)],
      ["tool_call_update", ended("t1")],
      ["tool_call", step("t2", "mcp__tracker__create_issue", { description: "用户表清空了" }, "用户表清空了")],
      ["tool_call_update", ended("t2")],
      ["tool_call", step("t3", "Agent", { description: "查用户表", prompt: "x" }, "查用户表")],
    ]);
    assert.deepEqual(said, [
      "思考中…",
      "⏳ 处理中：task create",
      "✓ 处理中：task create · 思考中…",
      "⏳ 处理中：tracker create issue",
      "✓ 处理中：tracker create issue · 思考中…",
      "⏳ 查用户表",
    ]);
    await at.emit("turn_end", { stopReason: "end_turn", cmd_seq: at.seq(0) });
    await w.idle();
  }, CHAT));

test("a message sent while a step runs shows that step at once, and not a step of an earlier message's turn once that is over", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await replay(w, at, [["tool_call", bash("t1", "看构建日志")]]);
    await w.say("/agent detach");
    await connect(w);
    const said = await replay(w, at, []);
    assert.deepEqual(said, ["⏳ 看构建日志"]);
    // (the first message's turn ends with no end of that step: nothing runs for the second one yet)
    const from = w.surface.outbox.length;
    await at.emit("turn_end", { stopReason: "cancelled", cmd_seq: at.seq(0) });
    await w.until(() => small(w, from).length > 0);
    assert.deepEqual(small(w, from), ["思考中…"]);
    await at.emit("turn_end", { stopReason: "end_turn", cmd_seq: at.seq(1) });
    await w.idle();
  }, CHAT));

test("a step that was cut off before the message came is not shown again once the session begins another", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await at.emit("tool_call", bash("t0", "看旧日志")); // (someone's own turn at the terminal, broken off there: never ended)
    await quiet();
    const said = await replay(w, at, [
      ["tool_call", bash("t1", "看构建日志")],
      ["tool_call_update", ended("t1")],
    ]);
    assert.deepEqual(said, ["⏳ 看旧日志", "⏳ 看构建日志", "✓ 看构建日志 · 思考中…"]);
    await at.emit("turn_end", { stopReason: "end_turn", cmd_seq: at.seq(0) });
    await w.idle();
  }, CHAT));

test("a detach ends the small text: the stream is closed and no later step of the session shows", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await replay(w, at, [["tool_call", bash("t1", "看构建日志")]]);
    await w.say("/agent detach");
    await quiet();
    assert.equal(w.surface.outbox.filter((r) => r.op === "stream.finish").length, 1);
    const from = w.surface.outbox.length;
    await at.emit("tool_call_update", ended("t1"));
    await at.emit("tool_call", bash("t2", "跑测试"));
    await quiet();
    assert.deepEqual(small(w, from), []);
  }, CHAT));
