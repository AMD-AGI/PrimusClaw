// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// agent-loop-tool-input-max-tokens.test.ts
//
// A tool call longer than the turn's output budget used to be asked again with the same budget (TOOL_INPUT_EMPTY is a "cut
// stream" to the loop), 5, 15 and 30 s apart, and it was cut at the same place each time: a review of a 380-file pull request
// failed after four attempts and eight minutes. The cut now carries TOOL_INPUT_MAX_TOKENS: the loop asks once more at once,
// with the larger budget the provider names, and a cut that was already at that budget, or at a model with none to offer,
// ends the turn instead of repeating itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolSchema } from "@claw/protocol";

import { buildAnthropicSession } from "../src/llm/anthropic-provider.js";
import type { LlmSession, LlmTurnResult, StreamTurnOptions } from "../src/llm/provider.js";
import type { ToolRouter } from "../src/tools/router.js";
import { agentLoop, type LoopOptions } from "../src/agent/agent-loop.js";

const usage = { input_tokens: 10, output_tokens: 1, cache_create: 0, cache_read: 0 };
const REPLY = { content: [{ type: "text", text: "review submitted" }], stopReason: "end_turn", usage, firstByteMs: 1, promptTokens: 10 } as unknown as LlmTurnResult;

function cut(maxTokens: number, retryMaxTokens?: number): Error {
  const err: any = new Error(`tool_use[gh_review_submit] was cut off at the output limit (max_tokens=${maxTokens}) before its input was complete`);
  err.code = "TOOL_INPUT_MAX_TOKENS";
  err.tool = "gh_review_submit";
  err.maxTokens = maxTokens;
  err.retryMaxTokens = retryMaxTokens;
  return err;
}

function loopOptions(session: LlmSession): LoopOptions {
  return {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 5, depth: 0,
    router: ({ route: async () => "tool ok", setHands: () => {} }) as unknown as ToolRouter,
    sessionId: "s-cut", userId: "u", llmSession: session,
    onEvent: async () => {},
  };
}

function run(session: LlmSession) {
  return agentLoop([{ role: "user", content: "review it" } as Message], [] as ToolSchema[], loopOptions(session));
}

// No timer is mocked: a retry that waited out the 2.5 s minimum of the loop's backoff would miss this deadline.
const FAST = { timeout: 2000 };

test("a cut tool call is asked again at once with the larger budget", FAST, async () => {
  const budgets: Array<number | undefined> = [];
  const session: LlmSession = {
    async streamTurn(_m, _t, _s, options?: StreamTurnOptions) {
      budgets.push(options?.maxTokens);
      if (budgets.length === 1) throw cut(16384, 32768);
      return REPLY;
    },
    async complete() { return "summary"; },
  };
  const result = await run(session);
  assert.deepEqual(budgets, [undefined, 32768]);
  assert.equal(result.finalText, "review submitted");
});

test("a call cut at the larger budget too ends the turn: it is not asked a third time", FAST, async () => {
  let calls = 0;
  const session: LlmSession = {
    async streamTurn(_m, _t, _s, options?: StreamTurnOptions) {
      calls++;
      throw options?.maxTokens ? cut(options.maxTokens) : cut(16384, 32768);
    },
    async complete() { return "summary"; },
  };
  await assert.rejects(run(session), (e: any) => e.code === "TOOL_INPUT_MAX_TOKENS" && e.maxTokens === 32768);
  assert.equal(calls, 2);
});

test("the larger budget is for the turn that was cut: the next turn starts at the default again", FAST, async () => {
  const budgets: Array<number | undefined> = [];
  const session: LlmSession = {
    async streamTurn(_m, _t, _s, options?: StreamTurnOptions) {
      budgets.push(options?.maxTokens);
      if (budgets.length === 1) throw cut(16384, 32768);
      if (budgets.length === 2) {
        return { content: [{ type: "tool_use", id: "c1", name: "ls", input: {} }], stopReason: "tool_use", usage, firstByteMs: 1, promptTokens: 10 } as unknown as LlmTurnResult;
      }
      return REPLY;
    },
    async complete() { return "summary"; },
  };
  const result = await run(session);
  assert.deepEqual(budgets, [undefined, 32768, undefined]);
  assert.equal(result.finalText, "review submitted");
});

// ── Both layers together: the incident's stream, through the real provider ─────────────────────────────────────────────

/** What the gateway sent at max_tokens 16384, and what it sends when the budget allows the whole call. */
function gatewayStream(maxTokens: number) {
  const whole = maxTokens >= 32768;
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { model: "claude-opus-5.5", usage: { input_tokens: 7 } } };
      yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "gh_review_submit", input: {} } };
      yield { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: whole ? '{"pr": "x/y#1", "body": "ok", "coverage": []}' : '{"pr": "x/y#1", "body": "ok"' } };
      if (whole) yield { type: "content_block_stop", index: 0 };
      yield { type: "message_delta", delta: { stop_reason: whole ? "tool_use" : "max_tokens" }, usage: { output_tokens: whole ? 18550 : maxTokens } };
      yield { type: "message_stop" };
    },
  };
}

const SUBMIT_TOOL: ToolSchema = {
  name: "gh_review_submit", description: "post a review",
  input_schema: { type: "object", properties: { pr: { type: "string" }, body: { type: "string" } }, required: ["pr", "body"] },
} as ToolSchema;

test("the provider's cut stream, through the loop: the call is delivered on the second request", async (t) => {
  const sent: number[] = [];
  const client = {
    messages: {
      create: async (body: { max_tokens: number; messages: unknown[] }) => {
        sent.push(body.max_tokens);
        // Once the call has run, the model answers; before that it writes the call.
        return body.messages.length > 1 ? answerStream() : gatewayStream(body.max_tokens);
      },
    },
  };
  const routed: Array<Record<string, unknown>> = [];
  const opts = loopOptions(buildAnthropicSession(client as any, "claude-opus-5.5", {} as any));
  opts.router = ({ route: async (_n: string, input: Record<string, unknown>) => { routed.push(input); return "posted"; }, setHands: () => {} }) as unknown as ToolRouter;
  // The backoff the loop waited out before this change is advanced instead of slept, so the old behaviour fails fast, not slowly.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const finished = agentLoop([{ role: "user", content: "review it" } as Message], [SUBMIT_TOOL], opts).finally(() => { settled = true; });
  for (let i = 0; i < 200 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(10_000);
  }
  const result = await finished;
  assert.deepEqual(sent, [16384, 32768, 16384], "the cut turn is asked again once, with the larger budget; the next turn starts at the default");
  assert.deepEqual(routed, [{ pr: "x/y#1", body: "ok", coverage: [] }]);
  assert.equal(result.finalText, "review submitted");
});

function answerStream() {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { model: "claude-opus-5.5", usage: { input_tokens: 9 } } };
      yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "review submitted" } };
      yield { type: "content_block_stop", index: 0 };
      yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } };
      yield { type: "message_stop" };
    },
  };
}

test("a model that is not offered a larger budget fails on the first cut instead of repeating it", async (t) => {
  const sent: number[] = [];
  const client = { messages: { create: async (body: { max_tokens: number }) => { sent.push(body.max_tokens); return gatewayStream(body.max_tokens); } } };
  const opts = loopOptions(buildAnthropicSession(client as any, "glm-5-3", {} as any));
  // Advance the clock so that a loop which does wait out its backoff and repeat the request fails here, quickly.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const finished = agentLoop([{ role: "user", content: "review it" } as Message], [SUBMIT_TOOL], opts)
    .finally(() => { settled = true; });
  const outcome = finished.then(() => null, (e) => e);
  for (let i = 0; i < 200 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(10_000);
  }
  const err: any = await outcome;
  assert.equal(err?.code, "TOOL_INPUT_MAX_TOKENS");
  assert.deepEqual(sent, [16384], "the same request was not sent again");
});
