// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `finalText` is everything the model wrote. `answerText` leaves out the one-line working notes written ahead of tool calls when they
 * are in another language than the answer, and nothing that could be the answer.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolSchema } from "@claw/protocol";
import type { LlmSession, LlmTurnResult } from "../src/llm/provider.js";
import type { ToolRouter } from "../src/tools/router.js";
import type { CheckpointState } from "../src/agent/index.js";
import { agentLoop, type LoopOptions } from "../src/agent/agent-loop.js";
import { WORKING_NOTE_MAX_CHARS } from "../src/agent/answer-text.js";

const usage = { input_tokens: 10, output_tokens: 1, cache_create: 0, cache_read: 0 };
type Turn = { content: unknown[]; stopReason: string };
const text = (t: string) => ({ type: "text", text: t });
let calls = 0;
const call = () => ({ type: "tool_use", id: `t${++calls}`, name: "bash", input: { command: "true" } });
const working = (...said: string[]): Turn => ({ content: [...said.map(text), call()], stopReason: "tool_use" });
const closing = (...said: string[]): Turn => ({ content: said.map(text), stopReason: "end_turn" });

function run(turns: Turn[], extra: Partial<LoopOptions> = {}) {
  const session: LlmSession = {
    async streamTurn() {
      const next = turns.shift();
      if (!next) throw new Error("the loop asked for more turns than the script has");
      return { ...next, usage, firstByteMs: 1, promptTokens: 10 } as unknown as LlmTurnResult;
    },
    async complete() { return "summary"; },
  };
  return agentLoop([{ role: "user", content: "question" } as Message], [] as ToolSchema[], {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 10,
    router: ({ route: async () => "tool ok", setHands: () => {} }) as unknown as ToolRouter,
    sessionId: "s-answer", userId: "u", llmSession: session,
    onEvent: async () => {},
    ...extra,
  });
}

const NOTE = "Need personal policy and running workloads.";
// "You have no personal GPU limit, and two workloads are running now: `train-a` and `train-b`. Nothing is waiting in the queue."
const ANSWER = "你个人没有 GPU 数量上限，目前有两个任务在运行：`train-a` 和 `train-b`。队列里没有在等待的任务，需要的话我可以再查各个工作区的剩余配额。";

test("a note ahead of a tool call is left out of the answer and kept in the final text", async () => {
  const result = await run([working(NOTE), closing(ANSWER)]);
  assert.equal(result.finalText, `${NOTE}\n${ANSWER}`);
  assert.equal(result.answerText, ANSWER);
});

test("the notes seen in real runs are recognised", async () => {
  for (const note of ["Let me check the latest runs of plan 2.", "Likely defined in mcp.ts; verify.", "I'll read the policy first:",
    "I need the user's login; try pr_list without author first.", "Plan 45 is the release test. I'll check its recent runs."]) {
    assert.equal((await run([working(note), closing(ANSWER)])).answerText, ANSWER, note);
  }
});

test("with no note there is no separate answer", async () => {
  assert.equal((await run([closing(ANSWER)])).answerText, undefined);
});

test("a multi-line answer written before a memory call is kept, however short the closing line", async () => {
  const full = "Status of the run:\n- two workloads running\n- no personal limit";
  assert.equal((await run([working(NOTE), working(full), closing("好了。")])).answerText, undefined);
  const longer = await run([working(NOTE), working(full), closing(ANSWER)]);
  assert.equal(longer.answerText, `${full}\n${ANSWER}`);
});

test("a line longer than the closing text, or than the note limit, is kept", async () => {
  assert.equal((await run([working("The build is green on every platform."), closing("已经记下了。")])).answerText, undefined);
  const long = "word ".repeat(WORKING_NOTE_MAX_CHARS / 5) + "end";
  assert.equal((await run([working(long), closing(ANSWER.repeat(6))])).answerText, undefined);
});

test("an answer given before a call that saves it is kept", async () => {
  const saved = "已经把结果保存到报告里了，下次可以直接在报告里查看，需要修改的话告诉我。";
  for (const answer of ["42", "`train-a`", "DeepSeek-V4", "结果是 42，比上周多 3 个。", "claw/packages/api", "Docs/Setup/Guide.md: /a/b/c.",
    "kubectl get pods -n demo", "train the small model", "https://example.com/a/b/c"]) {
    assert.equal((await run([working(answer), closing(saved)])).answerText, undefined, answer);
  }
  // In the language of the closing text a line may be the answer, so it stays even when it reads like a note.
  const said = "I saved the result to the report, so you can look it up there whenever you need it.";
  assert.equal((await run([working("The answer is 42."), closing(said)])).answerText, undefined);
  assert.equal((await run([working("Let me check the runs."), closing(`${said} (报告)`)])).answerText, undefined);
  // Nor when the closing text is in both languages, however much of it is Chinese.
  const mixed = "I've finished the task and saved the report to your workspace. 通知状态正常，消息已发出，并且记录已保存。";
  assert.equal((await run([working("The budget cap is twelve."), closing(mixed)])).answerText, undefined);
});

test("nothing is left out when the closing turn wrote nothing", async () => {
  // An empty turn is nudged once; the second ends the run on what was said before.
  const result = await run([working(NOTE), closing(), closing()]);
  assert.equal(result.finalText, NOTE);
  assert.equal(result.answerText, undefined);
});

test("nothing is left out when the turn that ended the run also called a tool", async () => {
  const result = await run([working(NOTE), { content: [text(ANSWER), call()], stopReason: "end_turn" }]);
  assert.equal(result.answerText, undefined);
});

test("a resumed run still knows which earlier parts were notes", async () => {
  let saved: CheckpointState | undefined;
  await run([working(NOTE), closing(ANSWER)], {
    onCheckpoint: async (state) => { saved ??= structuredClone(state); },
  });
  assert.ok(saved, "a checkpoint was taken after the tool turn");
  assert.deepEqual(saved.tool_turn_parts, [0]);
  const result = await run([closing(ANSWER)], { resumeFrom: saved });
  assert.equal(result.finalText, `${NOTE}\n${ANSWER}`);
  assert.equal(result.answerText, ANSWER);
});

test("a checkpoint that does not say which parts were notes leaves them all in", async () => {
  const resumeFrom: CheckpointState = {
    messages: [{ role: "user", content: "question" } as Message], turns_completed: 1,
    usage: { ...usage, turns: 1 }, text_parts: [NOTE], error_count: 0, tool_calls_by_name: {}, total_tool_calls: 1,
    elapsed_ms_before: 0, setup_commands: [],
  };
  const result = await run([closing(ANSWER)], { resumeFrom });
  assert.equal(result.finalText, `${NOTE}\n${ANSWER}`);
  assert.equal(result.answerText, undefined);
  // Notes written after the resume are still recognised; the older part stays.
  const later = await run([working("Checking the runs again."), closing(ANSWER)], { resumeFrom });
  assert.equal(later.answerText, `${NOTE}\n${ANSWER}`);
});
