// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `finalText` is everything the model wrote. `answerText` leaves out the one-line working notes written ahead of tool calls, and
 * nothing that could be the answer.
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
const ANSWER = "You have no personal GPU limit set, and two workloads are running right now.";

test("a note ahead of a tool call is left out of the answer and kept in the final text", async () => {
  const result = await run([working(NOTE), closing(ANSWER)]);
  assert.equal(result.finalText, `${NOTE}\n${ANSWER}`);
  assert.equal(result.answerText, ANSWER);
});

test("with no note there is no separate answer", async () => {
  assert.equal((await run([closing(ANSWER)])).answerText, undefined);
});

test("a multi-line answer written before a memory call is kept, however short the closing line", async () => {
  const full = "Here is the status:\n- two workloads running\n- no personal limit";
  const result = await run([working(NOTE), working(full), closing("Done, saved.")]);
  assert.equal(result.answerText, undefined, "neither is shorter than the closing line and one line");
  const longer = await run([working(NOTE), working(full), closing("I have saved that preference for next time, too.")]);
  assert.equal(longer.answerText, `${full}\nI have saved that preference for next time, too.`);
});

test("a line longer than the closing text, or than the note limit, is kept", async () => {
  assert.equal((await run([working(ANSWER), closing("Done.")])).answerText, undefined);
  const long = "a".repeat(WORKING_NOTE_MAX_CHARS + 1);
  assert.equal((await run([working(long), closing("b".repeat(WORKING_NOTE_MAX_CHARS + 50))])).answerText, undefined);
});

test("nothing is left out when the closing turn wrote nothing", async () => {
  // An empty turn is nudged once; the second ends the run on what was said before.
  const result = await run([working(NOTE), closing(), closing()]);
  assert.equal(result.finalText, NOTE);
  assert.equal(result.answerText, undefined);
});

test("nothing is left out when the turn that ended the run also called a tool", async () => {
  const result = await run([working("Checking."), { content: [text(ANSWER), call()], stopReason: "end_turn" }]);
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
  const later = await run([working("Checking again."), closing(ANSWER)], { resumeFrom });
  assert.equal(later.answerText, `${NOTE}\n${ANSWER}`);
});
