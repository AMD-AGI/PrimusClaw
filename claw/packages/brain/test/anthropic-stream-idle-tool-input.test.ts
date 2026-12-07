// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// anthropic-stream-idle-tool-input.test.ts
//
// While the model writes a tool call's input the API sends nothing: measured through the gateway, a 43 KB call arrived as 70
// bytes, then 113 s of silence, then the rest in one burst, and a call that ran to max_tokens went 100 s without one byte.
// The idle watchdog counted that silence as a hang. The deployment sets STREAM_IDLE_TIMEOUT_MS=120000, and a call of ~19,000
// output tokens takes ~120 s to write, so a longer call than the one measured was aborted as "stream idle timeout" and
// asked again, the same way every time.
//
// The settings are read when config loads, so they are set before the provider is imported.
process.env.STREAM_IDLE_TIMEOUT_MS = "150";
process.env.STREAM_FIRST_BYTE_TIMEOUT_MS = "3000";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolSchema } from "@claw/protocol";

const { buildAnthropicSession } = await import("../src/llm/anthropic-provider.js");

const BASH: ToolSchema = {
  name: "bash", description: "run",
  input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
} as ToolSchema;

const MSGS: Message[] = [{ role: "user", content: "go" }];

/** Wait `ms`, or until the request is aborted: what a real response body does when its request's signal fires. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

/** One block of `kind` that opens, goes quiet for `quietMs`, then finishes. */
function quietBlock(kind: "tool_use" | "text", quietMs: number) {
  return (signal: AbortSignal) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { model: "claude-opus-5.5", usage: { input_tokens: 7 } } };
      if (kind === "tool_use") {
        yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "bash", input: {} } };
        await pause(quietMs, signal);
        yield { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command": "ls"}' } };
        yield { type: "content_block_stop", index: 0 };
        yield { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } };
      } else {
        yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
        await pause(quietMs, signal);
        yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } };
        yield { type: "content_block_stop", index: 0 };
        yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } };
      }
      yield { type: "message_stop" };
    },
  });
}

function sessionOf(stream: (signal: AbortSignal) => unknown) {
  const client = { messages: { create: async (_body: unknown, opts: { signal: AbortSignal }) => stream(opts.signal) } };
  return buildAnthropicSession(client as any, "claude-opus-5.5", {} as any);
}

test("silence while a tool call's input is being written is not a hang", async () => {
  // Quiet for 400 ms against an idle limit of 150 ms: aborted before, because the tool block was open and nothing arrived.
  const res = await sessionOf(quietBlock("tool_use", 400)).streamTurn(MSGS, [BASH] as any, undefined);
  const call = res.content.find((b: any) => b.type === "tool_use") as any;
  assert.deepEqual(call.input, { command: "ls" });
});

test("a tool call that stays silent past the longer limit is still aborted", async () => {
  await assert.rejects(
    sessionOf(quietBlock("tool_use", 5000)).streamTurn(MSGS, [BASH] as any, undefined),
    (e: any) => /stream idle timeout after 3000ms/.test(String(e?.message ?? e)),
  );
});

test("silence inside a text block is still an idle stream", async () => {
  await assert.rejects(
    sessionOf(quietBlock("text", 600)).streamTurn(MSGS, [BASH] as any, undefined),
    (e: any) => /stream idle timeout after 150ms/.test(String(e?.message ?? e)),
  );
});
