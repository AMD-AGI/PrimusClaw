// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The page where a user binds the model key the gateway refused, as the deployment sets it (`CLAW_ASSISTANT_KEY_BINDING_URL`, the
 * setting the API reads for the assistant's notices): the sentence the user is told ends with it. Without the setting the sentence is
 * the same without the page (`model-key-failure.test.ts`).
 */
import "./model-key-url-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_KEY_BINDING_URL } from "../src/config.js";
import { __test__ } from "../src/tasks/runner.js";
import { INVALID_KEY_ERROR, sdkError } from "./model-key-fixtures.js";

const PAGE = "https://console.example.com/llm-gateway";
const EN = "The model access key bound to your account in the LLM gateway was refused, so the model could not be called. "
  + "Update it in the LLM gateway settings in SaFE, then try again.";
const ZH = "模型调用被拒绝：你在 LLM 网关中绑定的模型访问 Key 无效或已过期。请到 SaFE 的 LLM 网关设置中更新后重试。";

test("the setting is read as the deployment wrote it, blanks trimmed", () => {
  assert.equal(MODEL_KEY_BINDING_URL, PAGE);
});

test("a user whose key was refused is told where to bind it, in either language", () => {
  const en = __test__.classifyTaskFailure(INVALID_KEY_ERROR, sdkError(INVALID_KEY_ERROR, 401), { userKey: true, prompt: "hello" });
  assert.equal(en.reason, "model_key_invalid");
  assert.equal(en.userText, `${EN}\n${PAGE}`);
  const zh = __test__.classifyTaskFailure(INVALID_KEY_ERROR, sdkError(INVALID_KEY_ERROR, 401), { userKey: true, prompt: "你好" });
  assert.equal(zh.userText, `${ZH}\n${PAGE}`);
});
