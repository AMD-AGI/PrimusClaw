// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * How the assistant reads a failed turn's end as a refusal of the user's own key (`src/assistant/key-refusal.ts`): by the code
 * Brain ends the turn with, or by the gateway's own words when the turn carries them (a Brain that does not classify yet, a
 * worker's failure reason that is the raw text). No database: the completion handler's whole path is `assistant-model-choice.test.ts`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { keyRefusalOf, keyRefusalOfEnd } from "../src/assistant/key-refusal.js";

/** The error of a user whose bound key was refused, as the SDK's error text carried it to the web UI. */
const LIVE_INVALID = "401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"litellm.AuthenticationError: AnthropicException - "
  + "{ \"statusCode\": 401, \"message\": \"Access denied due to invalid subscription key. Make sure to provide a valid key for an active subscription.\" }"
  + "\\n\\nLiteLLM: model group 'claude-sonnet-5.5' failed with the error above and no fallback model group was found for it ...\"}}";
const NO_BINDING = "403 {\"error\":\"No APIM Key binding found. Please upload your APIM Key on the SaFE platform first.\"}";
const TOLD = "The model access key bound to your account in the LLM gateway was refused, so the model could not be called.";

test("the live error is the invalid refusal, the sentence that sits further in than the shapes of older gateways", () => {
  assert.equal(keyRefusalOf(LIVE_INVALID), "invalid");
  assert.equal(keyRefusalOf(`litellm.AuthenticationError: ${LIVE_INVALID}`), "invalid");
  assert.equal(keyRefusalOf(NO_BINDING), "missing");
});

test("Brain's code is read as the same refusal, and nothing else is", () => {
  assert.equal(keyRefusalOf("model_key_invalid"), "invalid");
  assert.equal(keyRefusalOf("model_key_missing"), "missing");
  for (const other of ["agent_error", "upstream_overloaded", "model_key", "model_key_invalid: more", undefined, null, 401]) {
    assert.equal(keyRefusalOf(other), null, String(other));
  }
});

test("a turn's end is read by its code first, then by its words, whichever carries the refusal", () => {
  assert.equal(keyRefusalOfEnd({ finalText: TOLD, failureReason: "model_key_invalid" }), "invalid");
  assert.equal(keyRefusalOfEnd({ finalText: TOLD, failureReason: "model_key_missing" }), "missing");
  assert.equal(keyRefusalOfEnd({ finalText: LIVE_INVALID, failureReason: "agent_error" }), "invalid", "a Brain that does not classify");
  assert.equal(keyRefusalOfEnd({ finalText: "ok", failureReason: LIVE_INVALID }), "invalid", "a failure reason that is the raw text");
  assert.equal(keyRefusalOfEnd({ finalText: TOLD, failureReason: "agent_error" }), null);
  assert.equal(keyRefusalOfEnd({ finalText: `The gateway said: ${LIVE_INVALID}` }), null, "an answer that quotes the refusal is an answer");
  assert.equal(keyRefusalOfEnd({}), null);
});
