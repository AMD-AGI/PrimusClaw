// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The model gateway's refusal of the user's own key (`src/claw-api/model-key.ts`), against the error texts a failed model call
 * carries: the SDK's `401 <body>` with the router's JSON around the provider's sentence, and the shorter shapes older gateways sent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_KEY_INVALID, MODEL_KEY_MISSING, modelKeyFailureCode, modelKeyRefusalOf, modelKeyRefusalOfCode,
} from "../src/index.js";

/** What a user's turn failed with when the key bound for the model was refused (the text of the SDK's error, as it reached the web UI). */
const LIVE_INVALID =
  '401 {"type":"error","error":{"type":"authentication_error","message":"litellm.AuthenticationError: AnthropicException - '
  + '{ "statusCode": 401, "message": "Access denied due to invalid subscription key. Make sure to provide a valid key for an active '
  + 'subscription." }\\n\\nLiteLLM: model group \'claude-sonnet-5.5\' failed with the error above and no fallback model group was found for it ..."}}';

/** The same with the quotes of the nested JSON escaped, and real line breaks: how another logger writes it. */
const ESCAPED_INVALID = LIVE_INVALID.replace(/"statusCode": 401, "message": "Access denied due to invalid subscription key\./,
  '\\"statusCode\\": 401, \\"message\\": \\"Access denied due to invalid subscription key.').replace(/\\n/g, "\n");

const SHORT_INVALID = '401 {"error":{"message":"{ \\"statusCode\\": 401, \\"message\\": \\"Access denied due to invalid subscription key. '
  + 'Make sure to provide a valid key for an active subscription.\\" }"}}';
const NO_BINDING = '403 {"error":"No APIM Key binding found. Please upload your APIM Key on the SaFE platform first."}';
const NO_KEY_401 = 'litellm.AuthenticationError: 401 {"error":{"message":"{ \\"statusCode\\": 401, \\"message\\": \\"Access denied due to '
  + 'missing subscription key. Make sure to include subscription key when making requests to an API.\\" }"}}';

test("the live error of a user whose bound key was refused is the invalid refusal, wherever the sentence sits in the body", () => {
  assert.ok(LIVE_INVALID.indexOf("invalid subscription key") > 160, "the sentence is further in than the old reading reached");
  for (const text of [LIVE_INVALID, ESCAPED_INVALID, SHORT_INVALID, `litellm.AuthenticationError: ${LIVE_INVALID}`, `  ${SHORT_INVALID}`]) {
    assert.equal(modelKeyRefusalOf(text), "invalid", text);
  }
});

test("no key bound is the missing refusal, from the gateway's 403 and from the provider's 401", () => {
  assert.equal(modelKeyRefusalOf(NO_BINDING), "missing");
  assert.equal(modelKeyRefusalOf(NO_KEY_401), "missing");
  assert.equal(
    modelKeyRefusalOf('403 {"type":"error","error":{"type":"permission_error","message":"litellm.PermissionDeniedError: No APIM Key binding found. Upload one."}}'),
    "missing",
  );
});

test("anything else is not a refusal of the user's key", () => {
  for (const text of [
    "503 {\"error\":{\"message\":\"Access denied due to invalid subscription key\"}}", // a 5xx is the platform's
    "500 internal error: invalid subscription key",
    '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', // the platform's own key at the provider
    "401 {\"error\":{\"message\":\"Invalid API key\"}}",
    "401 {\"error\":{\"message\":\"litellm.AuthenticationError: All connection attempts failed\"}}", // an upstream connect failure LiteLLM files as a 401
    "403 {\"error\":\"forbidden\"}",
    `The gateway said: ${LIVE_INVALID}`, // an answer that quotes the refusal is an answer
    `Your key was refused: ${NO_BINDING}`,
    `401 ${"x".repeat(500)} invalid subscription key`, // the sentence is not in the body's first lines
    "invalid subscription key",
    "",
  ]) {
    assert.equal(modelKeyRefusalOf(text), null, text.slice(0, 80));
  }
  for (const value of [undefined, null, 401, {}, ["401 invalid subscription key"]]) assert.equal(modelKeyRefusalOf(value), null);
});

test("a hostile text costs linear time", () => {
  for (const text of [
    `${" ".repeat(200_000)}401 ${"x".repeat(200_000)}`,
    `${"API Error: ".repeat(20_000)}401`,
    `401 ${"{\"a\":".repeat(100_000)}`,
  ]) {
    const started = performance.now();
    assert.equal(modelKeyRefusalOf(text), null);
    assert.ok(performance.now() - started < 500, "a bounded scan, whatever the text");
  }
});

test("the codes name the two refusals and read back", () => {
  assert.equal(MODEL_KEY_INVALID, "model_key_invalid");
  assert.equal(MODEL_KEY_MISSING, "model_key_missing");
  assert.equal(modelKeyFailureCode("invalid"), MODEL_KEY_INVALID);
  assert.equal(modelKeyFailureCode("missing"), MODEL_KEY_MISSING);
  assert.equal(modelKeyRefusalOfCode(MODEL_KEY_INVALID), "invalid");
  assert.equal(modelKeyRefusalOfCode(MODEL_KEY_MISSING), "missing");
  for (const other of ["agent_error", "upstream_overloaded", "", undefined, null, "MODEL_KEY_INVALID", LIVE_INVALID]) {
    assert.equal(modelKeyRefusalOfCode(other), null, String(other));
  }
});
