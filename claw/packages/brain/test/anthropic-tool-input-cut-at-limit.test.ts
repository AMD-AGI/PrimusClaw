// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// anthropic-tool-input-cut-at-limit.test.ts
//
// A tool call too long for the turn's output budget was read as an empty one and asked again, unchanged, until the
// retries ran out. Measured on the gateway with `claude-opus-5.5`: a `gh_review_submit` whose `coverage` lists 380 files
// is some 18,500 output tokens; at `max_tokens` 16384 the stream is
//
//   message_start, thinking block (opened, closed), tool_use block opened, a 70-byte prefix of its input,
//   NO content_block_stop for the tool block, message_delta stop_reason "max_tokens", message_stop,
//
// about 100 s after the request, with nothing arriving in between (the API holds a call's input back and sends it whole).
// The tool block was never closed, so its input stayed the `{}` of content_block_start: `TOOL_INPUT_EMPTY`, which the loop
// files as a cut stream and sends again: four identical attempts of ~107 s, then the run failed. The same request at
// `max_tokens` 48000 returned the whole call, 43 KB of valid JSON, in 120 s.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolSchema } from "@claw/protocol";
import { buildAnthropicSession } from "../src/llm/anthropic-provider.js";
import { buildOpenAiSession } from "../src/llm/openai-provider.js";

const SUBMIT: ToolSchema = {
  name: "gh_review_submit",
  description: "post a review",
  input_schema: {
    type: "object",
    properties: { pr: { type: "string" }, body: { type: "string" }, coverage: { type: "array", items: { type: "object" } } },
    required: ["pr", "body"],
  },
} as ToolSchema;

/** `ls`: nothing required, so an empty input is a legitimate call. */
const LS: ToolSchema = {
  name: "ls", description: "list", input_schema: { type: "object", properties: { path: { type: "string" } } },
} as ToolSchema;

/** The events the gateway sent for the cut call: the tool block opens, a prefix of its input arrives, and it is never closed. */
function cutStream(name: string, opts: { closeBlock?: boolean; inputJson?: string } = {}) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { model: "claude-opus-5.5", usage: { input_tokens: 7 } } };
      yield { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } };
      yield { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } };
      yield { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } };
      yield { type: "content_block_stop", index: 0 };
      yield { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name, input: {} } };
      yield { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: opts.inputJson ?? '{"pr": "x/y#1", "body": "repro"' } };
      if (opts.closeBlock) yield { type: "content_block_stop", index: 1 };
      yield { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 16384 } };
      yield { type: "message_stop" };
    },
  };
}

function session(model: string, stream: unknown, bodies: Array<Record<string, unknown>> = []) {
  const client = { messages: { create: async (body: Record<string, unknown>) => { bodies.push(body); return stream; } } };
  return buildAnthropicSession(client as any, model, {} as any);
}

const MSGS: Message[] = [{ role: "user", content: "review it" }];

test("a tool call cut off at max_tokens is reported as that, not as an empty input", async () => {
  await assert.rejects(session("claude-opus-5.5", cutStream("gh_review_submit")).streamTurn(MSGS, [SUBMIT] as any, undefined), (e: any) => {
    assert.equal(e.code, "TOOL_INPUT_MAX_TOKENS");
    assert.equal(e.tool, "gh_review_submit");
    assert.equal(e.maxTokens, 16384);
    assert.match(e.message, /was cut off at the output limit \(max_tokens=16384\)/);
    return true;
  });
});

test("a cut call of a tool that requires nothing is not delivered as a call with no arguments", async () => {
  // Before: the block's input stayed `{}`, and a tool with no required argument ran with it.
  await assert.rejects(
    session("claude-opus-5.5", cutStream("ls", { inputJson: '{"path": "/very/lo' })).streamTurn(MSGS, [LS] as any, undefined),
    (e: any) => e.code === "TOOL_INPUT_MAX_TOKENS" && e.tool === "ls",
  );
});

test("a Claude model is offered a larger budget to ask again with; nothing is offered once it was used", async () => {
  await assert.rejects(session("claude-opus-5.5", cutStream("gh_review_submit")).streamTurn(MSGS, [SUBMIT] as any, undefined), (e: any) => {
    assert.equal(e.retryMaxTokens, 32768);
    return true;
  });
  await assert.rejects(
    session("claude-opus-5.5", cutStream("gh_review_submit")).streamTurn(MSGS, [SUBMIT] as any, undefined, { maxTokens: 32768 }),
    (e: any) => {
      assert.equal(e.code, "TOOL_INPUT_MAX_TOKENS");
      assert.equal(e.maxTokens, 32768);
      assert.equal(e.retryMaxTokens, undefined, "the raised budget was the last one");
      return true;
    },
  );
});

test("a model that is not Claude is not offered a budget it may not accept", async () => {
  await assert.rejects(session("glm-5-3", cutStream("gh_review_submit")).streamTurn(MSGS, [SUBMIT] as any, undefined), (e: any) => {
    assert.equal(e.code, "TOOL_INPUT_MAX_TOKENS");
    assert.equal(e.retryMaxTokens, undefined);
    return true;
  });
});

test("the request asks for 16384 tokens unless the turn is given another budget", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const whole = {
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { model: "claude-opus-5.5", usage: { input_tokens: 7 } } };
      yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } };
      yield { type: "content_block_stop", index: 0 };
      yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } };
      yield { type: "message_stop" };
    },
  };
  const s = session("claude-opus-5.5", whole, bodies);
  await s.streamTurn(MSGS, [SUBMIT] as any, undefined);
  await s.streamTurn(MSGS, [SUBMIT] as any, undefined, { maxTokens: 32768 });
  assert.deepEqual(bodies.map((b) => b.max_tokens), [16384, 32768]);
});

test("a call that was closed before the limit is still delivered", async () => {
  // The cut is in what comes after: the call itself is whole, and a whole call runs.
  const res = await session("claude-opus-5.5", cutStream("gh_review_submit", { closeBlock: true, inputJson: '{"pr": "x/y#1", "body": "done"}' }))
    .streamTurn(MSGS, [SUBMIT] as any, undefined);
  const call = res.content.find((b: any) => b.type === "tool_use") as any;
  assert.deepEqual(call.input, { pr: "x/y#1", body: "done" });
  assert.equal(res.stopReason, "max_tokens");
});

// ── The same on the OpenAI wire: finish_reason "length" with a half-written arguments string ─────────────────────────

/** A tool call whose arguments stop in the middle, ended by `finish_reason: "length"`. */
function openAiCutClient(name: string, args: string, bodies: Array<Record<string, unknown>> = []) {
  return {
    chat: { completions: { create: async (body: Record<string, unknown>) => {
      bodies.push(body);
      return {
        async *[Symbol.asyncIterator]() {
          yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "t0", function: { name, arguments: args } }] }, finish_reason: null }] };
          yield { choices: [{ delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 9, completion_tokens: 16384 } };
        },
      };
    } } },
  } as any;
}

test("openai wire: a call cut off by the length limit is reported as that, whichever half-written form it takes", async () => {
  for (const args of ['{"pr": "x/y#1", "bo', ""]) {
    await assert.rejects(
      buildOpenAiSession(openAiCutClient("gh_review_submit", args), "claude-opus-5.5").streamTurn(MSGS, [SUBMIT] as any, undefined),
      (e: any) => e.code === "TOOL_INPUT_MAX_TOKENS" && e.tool === "gh_review_submit" && e.retryMaxTokens === 32768,
      `arguments ${JSON.stringify(args)}`,
    );
  }
});

test("openai wire: the budget of the turn is the one asked for, and a model that is not Claude is offered no other", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  await assert.rejects(
    buildOpenAiSession(openAiCutClient("gh_review_submit", '{"pr": "x', bodies), "gpt-6-luna")
      .streamTurn(MSGS, [SUBMIT] as any, undefined, { maxTokens: 20000 }),
    (e: any) => e.code === "TOOL_INPUT_MAX_TOKENS" && e.maxTokens === 20000 && e.retryMaxTokens === undefined,
  );
  assert.equal(bodies[0].max_tokens, 20000);
});

test("openai wire: arguments that parse but lack a required one are cut too, and a whole call at the limit is delivered", async () => {
  // A gateway that closes what it cut leaves an object: the schema says what is missing.
  await assert.rejects(
    buildOpenAiSession(openAiCutClient("gh_review_submit", '{"pr": "x/y#1"}'), "claude-opus-5.5").streamTurn(MSGS, [SUBMIT] as any, undefined),
    (e: any) => e.code === "TOOL_INPUT_MAX_TOKENS" && e.tool === "gh_review_submit",
  );
  const res = await buildOpenAiSession(openAiCutClient("gh_review_submit", '{"pr": "x/y#1", "body": "done"}'), "claude-opus-5.5")
    .streamTurn(MSGS, [SUBMIT] as any, undefined);
  const call = res.content.find((b: any) => b.type === "tool_use") as any;
  assert.deepEqual(call.input, { pr: "x/y#1", body: "done" });
});
