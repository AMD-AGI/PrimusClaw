// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The gateway's refusal of the user's own key, where Brain reads it: the failure's classifier (`classifyTaskFailure`), the sentence
 * the user is told in each language, and the two places a failed model call could be tried again (the agent loop's stream retry and
 * the task's redelivery), which must not.
 *
 * What the user saw before: the SDK's raw `401 {...}` as the session's error, JSON and all, with only that user affected. The whole
 * run through the task runner is in `task-runner-lifecycle.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message, ToolSchema } from "@claw/protocol";
import type { LlmSession, LlmTurnResult } from "../src/llm/provider.js";
import type { ToolRouter } from "../src/tools/router.js";
import { agentLoop, type LoopOptions } from "../src/agent/agent-loop.js";
import { isRetryable } from "../src/infra/retry.js";
import { modelKeyFailureText, writesChinese } from "../src/llm/model-key-text.js";
import { __test__ } from "../src/tasks/runner.js";
import { INVALID_KEY_ERROR, MISSING_KEY_ERROR, NO_BINDING_ERROR, sdkError } from "./model-key-fixtures.js";

const { classifyTaskFailure } = __test__;
const OWN_KEY = { userKey: true, prompt: "what projects do we have?" };

test("the exact error of the user whose bound key was refused is classified, and the user is told what to do", () => {
  const { reason, userText } = classifyTaskFailure(INVALID_KEY_ERROR, sdkError(INVALID_KEY_ERROR, 401), OWN_KEY);
  assert.equal(reason, "model_key_invalid");
  assert.equal(
    userText,
    "The model access key bound to your account in the LLM gateway was refused, so the model could not be called. "
    + "Update it in the LLM gateway settings in SaFE, then try again.",
  );
  for (const gone of ["{", "statusCode", "litellm", "LiteLLM", "claude-sonnet-5.5"]) assert.ok(!userText.includes(gone), gone);
});

test("every shape of a refusal of the user's key is classified: a bound key refused, and none bound", () => {
  for (const [text, status, reason] of [
    [INVALID_KEY_ERROR, 401, "model_key_invalid"],
    [`litellm.AuthenticationError: ${INVALID_KEY_ERROR}`, 401, "model_key_invalid"],
    [NO_BINDING_ERROR, 403, "model_key_missing"],
    [MISSING_KEY_ERROR, 401, "model_key_missing"],
  ] as const) {
    assert.equal(classifyTaskFailure(text, sdkError(text, status), OWN_KEY).reason, reason, text.slice(0, 60));
  }
});

test("the sentence is the user's language, and names the page where the key is bound when the deployment has one", () => {
  const url = "https://console.example.com/llm-gateway";
  assert.equal(
    modelKeyFailureText("invalid", true, ""),
    "模型调用被拒绝：你在 LLM 网关中绑定的模型访问 Key 无效或已过期。请到 SaFE 的 LLM 网关设置中更新后重试。",
  );
  assert.equal(
    modelKeyFailureText("missing", true, ""),
    "模型调用被拒绝：你的账号还没有在 LLM 网关中绑定模型访问 Key。请到 SaFE 的 LLM 网关设置中添加后重试。",
  );
  assert.equal(
    modelKeyFailureText("missing", false, ""),
    "No model access key is bound to your account in the LLM gateway, so the model could not be called. "
    + "Add one in the LLM gateway settings in SaFE, then try again.",
  );
  assert.equal(
    modelKeyFailureText("invalid", false, url),
    "The model access key bound to your account in the LLM gateway was refused, so the model could not be called. "
    + `Update it in the LLM gateway settings in SaFE, then try again.\n${url}`,
  );
  assert.equal(
    modelKeyFailureText("invalid", true, url),
    `模型调用被拒绝：你在 LLM 网关中绑定的模型访问 Key 无效或已过期。请到 SaFE 的 LLM 网关设置中更新后重试。\n${url}`,
  );
  // Through the classifier: the language is the user's message's.
  const zh = classifyTaskFailure(INVALID_KEY_ERROR, undefined, { userKey: true, prompt: "帮我看看这个 PR 有什么问题" });
  assert.match(zh.userText, /^模型调用被拒绝/);
  const en = classifyTaskFailure(INVALID_KEY_ERROR, undefined, { userKey: true, prompt: "please look at this PR" });
  assert.match(en.userText, /^The model access key/);
});

test("which language a message is in: Chinese words, not a Chinese word, and English when nothing is said", () => {
  assert.equal(writesChinese("你好，我们现在有哪些项目？"), true);
  assert.equal(writesChinese("帮我 check the build and then fix it"), true, "opens in Chinese");
  assert.equal(writesChinese("review https://example.com/a/b 这个 PR"), true, "a link is no language");
  assert.equal(writesChinese("What does 你好 mean in this sentence?"), false, "a Chinese word in an English sentence");
  assert.equal(writesChinese("please look at this PR"), false);
  assert.equal(writesChinese("これを見てください"), false, "Japanese is not Chinese");
  assert.equal(writesChinese("ok"), false);
  assert.equal(writesChinese(""), false);
  assert.equal(writesChinese(undefined), false);
  assert.equal(writesChinese("```\n你好你好你好\n```\nplease run this"), false, "code is no language");
  const started = performance.now();
  assert.equal(writesChinese("```".repeat(300_000)), false);
  assert.ok(performance.now() - started < 500, "a long message is read from its ends");
});

test("every other failure is classified as it was", () => {
  const cases: Array<[string, string, number | undefined]> = [
    // The platform's own key at the provider, and a 401 the router files for an upstream connect failure.
    ['401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', "agent_error", 401],
    ['401 {"error":{"message":"litellm.AuthenticationError: All connection attempts failed"}}', "upstream_unreachable", 401],
    // The refusal's sentence from a 5xx is the platform's, not the user's.
    [INVALID_KEY_ERROR.replace(/^401/, "502"), "agent_error", 502],
    ["529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}", "upstream_overloaded", 529],
    ["Request timeout after 600s", "upstream_timeout", undefined],
    // An answer that quotes the refusal is not the refusal.
    [`The gateway said: ${INVALID_KEY_ERROR}`, "agent_error", undefined],
  ];
  for (const [text, reason, status] of cases) {
    const err = status === undefined ? new Error(text) : sdkError(text, status);
    const out = classifyTaskFailure(text, err, OWN_KEY);
    assert.equal(out.reason, reason, text.slice(0, 70));
    assert.equal(out.userText, classifyTaskFailure(text, err).userText, "the same text with or without the run's context");
  }
});

test("a refusal of the deployment's own key is not told to the user as theirs", () => {
  const out = classifyTaskFailure(INVALID_KEY_ERROR, sdkError(INVALID_KEY_ERROR, 401), { userKey: false, prompt: "hi" });
  assert.equal(out.reason, "agent_error");
  assert.equal(out.userText, INVALID_KEY_ERROR.slice(0, 500));
  assert.equal(classifyTaskFailure(INVALID_KEY_ERROR, sdkError(INVALID_KEY_ERROR, 401)).reason, "agent_error", "no context: nothing is said of whose key");
});

// ── a refused key is not tried again ──────────────────────────────────────────────────────────────────────────

test("the task is not redelivered for a refusal, whatever else its text says; every other 401 and 5xx is as before", () => {
  assert.equal(isRetryable(sdkError(INVALID_KEY_ERROR, 401)), false);
  assert.equal(isRetryable(sdkError(`${INVALID_KEY_ERROR} (request req-503-77, connection reset by gateway)`, 401)), false);
  assert.equal(isRetryable(sdkError(NO_BINDING_ERROR, 403)), false);
  // The nearest cases it must leave alone: the same words from a 5xx, and a 401 that is not about the user's key.
  assert.equal(isRetryable(sdkError(INVALID_KEY_ERROR.replace(/^401/, "503"), 503)), true);
  assert.equal(isRetryable(sdkError("503 Service Unavailable", 503)), true);
  assert.equal(isRetryable(sdkError('401 {"error":{"message":"invalid x-api-key"}}', 401)), false);
  assert.equal(isRetryable(new Error("fetch failed")), true);
});

const usage = { input_tokens: 10, output_tokens: 1, cache_create: 0, cache_read: 0 };
const prompt = [{ role: "user", content: "do the thing" } as Message];

/** A session that fails with each of `errors` in turn, then answers; `calls` counts the model calls made. */
function failing(errors: Error[]) {
  const state = { calls: 0 };
  const session: LlmSession = {
    async streamTurn() {
      state.calls += 1;
      const err = errors.shift();
      if (err) throw err;
      return { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage, firstByteMs: 1, promptTokens: 10 } as unknown as LlmTurnResult;
    },
    async complete() { return "summary"; },
  };
  return { state, session };
}

function options(session: LlmSession): LoopOptions {
  return {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 10, depth: 0,
    router: ({ route: async () => "tool ok", setHands: () => {} }) as unknown as ToolRouter,
    sessionId: "s-key", userId: "u", llmSession: session,
    onEvent: async () => {},
  };
}

/** Run the loop on a clock the test moves: a retry waits seconds, and the test must not. */
async function run(t: { mock: { timers: { enable(o: { apis: ["setTimeout"] }): void; tick(ms: number): void } } }, session: LlmSession) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finished = false;
  const outcome = agentLoop(prompt, [] as ToolSchema[], options(session)).then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  void outcome.then(() => { finished = true; });
  for (let i = 0; i < 100 && !finished; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(31_000);
  }
  return outcome;
}

test("a refused key is asked once, even when the gateway wraps the refusal in words that read as a transient fault", async (t) => {
  // "temporarily unavailable" on a 401 is what the stream retry reads as a LiteLLM connect failure (`isUpstreamConnectError`).
  const text = `${INVALID_KEY_ERROR} Received Model Group=claude-sonnet-5.5; the model group is temporarily unavailable`;
  const { state, session } = failing([sdkError(text, 401), sdkError(text, 401), sdkError(text, 401), sdkError(text, 401)]);
  const out = await run(t, session);
  assert.equal(state.calls, 1, "not tried again");
  assert.ok("error" in out && (out.error as Error).message === text, "the refusal is what the run fails with");
});

test("a 5xx is still tried again, and a run that recovers goes on", async (t) => {
  const { state, session } = failing([sdkError("503 Service Unavailable", 503)]);
  const out = await run(t, session);
  assert.equal(state.calls, 2);
  assert.ok("result" in out && out.result.finalText === "done");
});
