// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// tool-input-refusal.test.ts
//
// A turn refused while a tool call was being written ends with that call half written. It was read as a cut stream
// (`TOOL_INPUT_EMPTY`), asked again until the retries ran out, and the run failed as an agent error.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolSchema } from "@claw/protocol";
import { agentLoop, ModelRefusedError } from "../src/agent/agent-loop.js";
import { isRetryable } from "../src/infra/retry.js";
import type { LlmSession } from "../src/llm/provider.js";
import type { ToolRouter } from "../src/tools/router.js";
import { buildAnthropicSession } from "../src/llm/anthropic-provider.js";
import { buildOpenAiSession } from "../src/llm/openai-provider.js";

const SAY = {
  name: "say",
  description: "say",
  input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
} as ToolSchema;

const MSGS: Message[] = [{ role: "user", content: "hello" }];

/** The call opens, a prefix of its input arrives, it is never closed, and the turn ends refused. */
function anthropic(text?: string) {
  const stream = {
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { model: "claude-sonnet-5", usage: { input_tokens: 7 } } };
      if (text) {
        yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
        yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
        yield { type: "content_block_stop", index: 0 };
      }
      yield { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "say", input: {} } };
      yield { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"text": "No' } };
      yield { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 3 } };
      yield { type: "message_stop" };
    },
  };
  return buildAnthropicSession({ messages: { create: async () => stream } } as any, "claude-sonnet-5", {} as any);
}

function openai(finish: string, text?: string) {
  const create = async () => ({
    async *[Symbol.asyncIterator]() {
      if (text) yield { choices: [{ delta: { content: text }, finish_reason: null }] };
      yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "t0", function: { name: "say", arguments: '{"text": "No' } }] }, finish_reason: null }] };
      yield { choices: [{ delta: {}, finish_reason: finish }] };
    },
  });
  return buildOpenAiSession({ chat: { completions: { create } } } as any, "claude-sonnet-5");
}

test("a refusal that stopped a tool call is a refusal with nothing to run, not a cut stream", async () => {
  for (const s of [anthropic(), openai("refusal"), openai("content_filter")]) {
    const res = await s.streamTurn(MSGS, [SAY] as any, undefined);
    assert.equal(res.stopReason, "refusal");
    assert.equal(res.refusedToolCalls, true);
    assert.deepEqual(res.content, []);
  }
});

test("the text of a refused turn is kept, and its call is not", async () => {
  for (const s of [anthropic("I can't."), openai("content_filter", "I can't.")]) {
    const res = await s.streamTurn(MSGS, [SAY] as any, undefined);
    assert.equal(res.stopReason, "refusal");
    assert.equal(res.refusedToolCalls, true);
    assert.deepEqual(res.content, [{ type: "text", text: "I can't." }]);
  }
});

/** The agent loop over a real provider session that gives `turns` in order. */
async function run(turns: LlmSession[], depth = 0) {
  const events: Array<{ type: string; data?: { content?: Array<{ text?: string }> } }> = [];
  let ran = 0;
  const session: LlmSession = {
    streamTurn: (...args) => turns.shift()!.streamTurn(...args),
    async complete() { return "summary"; },
  };
  const outcome = agentLoop([{ role: "user", content: "hello" } as Message], [SAY] as ToolSchema[], {
    model: "claude-sonnet-5", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 10, depth,
    router: ({ route: async () => { ran++; return "tool ok"; }, setHands: () => {} }) as unknown as ToolRouter,
    sessionId: "s-refused", userId: "u", llmSession: session,
    onEvent: async (e) => { events.push(e as never); },
  });
  await assert.rejects(outcome, (err: unknown) => err instanceof ModelRefusedError && err.duringToolCall && !isRetryable(err));
  assert.equal(events.filter((e) => e.type === "ResultMessage").length, 0, "no success result");
  return { ran, said: events.filter((e) => e.type === "AssistantMessage").map((e) => e.data?.content?.[0]?.text) };
}

const wires = [
  { name: "anthropic", refused: (text?: string) => anthropic(text) },
  { name: "openai", refused: (text?: string) => openai("content_filter", text) },
];

for (const { name, refused } of wires) {
  test(`${name}: a refused tool call fails a run that has said nothing`, async () => {
    assert.deepEqual(await run([refused()]), { ran: 0, said: [] });
  });

  test(`${name}: and one with text in the same turn, which is still shown`, async () => {
    assert.deepEqual(await run([refused("Let me write that file.")]), { ran: 0, said: ["Let me write that file."] });
  });

  test(`${name}: and one that reported something in an earlier turn`, async () => {
    const earlier = {
      async streamTurn() {
        return {
          content: [{ type: "text", text: "Checking first." }, { type: "tool_use", id: "t9", name: "say", input: { text: "hi" } }],
          stopReason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_create: 0, cache_read: 0 }, firstByteMs: 1,
        };
      },
    } as unknown as LlmSession;
    assert.deepEqual(await run([earlier, refused()]), { ran: 1, said: ["Checking first."] });
  });
}

test("a sub-agent refused while calling a tool fails too, so its caller is not given its text as an answer", async () => {
  await run([anthropic("Let me write that file.")], 1);
});

test("a refusal with text and no tool call is not marked: it is the answer, as before", async () => {
  const stream = {
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { model: "claude-sonnet-5", usage: { input_tokens: 7 } } };
      yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "I can't." } };
      yield { type: "content_block_stop", index: 0 };
      yield { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 3 } };
      yield { type: "message_stop" };
    },
  };
  const session = buildAnthropicSession({ messages: { create: async () => stream } } as any, "claude-sonnet-5", {} as any);
  const events: Array<{ type: string; data?: unknown }> = [];
  const result = await agentLoop(MSGS, [SAY] as ToolSchema[], {
    model: "claude-sonnet-5", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 10, depth: 0,
    router: ({ route: async () => "tool ok", setHands: () => {} }) as unknown as ToolRouter,
    sessionId: "s-refused", userId: "u", llmSession: session,
    onEvent: async (e) => { events.push(e as never); },
  });
  assert.equal(result.finalText, "I can't.");
  assert.deepEqual(events.find((e) => e.type === "ResultMessage")?.data, { subtype: "success", stop_reason: "refusal" });
});
