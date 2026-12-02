// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a failed turn is as an Anthropic Managed Agents event (`mapPrimusEventToAnthropic`): `session.error`, whose message is the
 * run's failure code, and the idle that ends the turn. A run whose model key the gateway refused carries the sentence the user was
 * told instead, because its code says nothing they can act on.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mapPrimusEventToAnthropic } from "../src/routes/anthropic-managed-agents.js";

const TOLD = "The model access key bound to your account in the LLM gateway was refused, so the model could not be called. "
  + "Update it in the LLM gateway settings in SaFE, then try again.";

const failed = (over: Record<string, unknown>) => ({ type: "exec_complete", failed: true, final_text: TOLD, ...over });
const errorMessageOf = (evt: Record<string, unknown>): unknown => {
  const [error, idle] = mapPrimusEventToAnthropic(evt, "evt-1");
  assert.equal(error.type, "session.error");
  assert.equal(idle.type, "session.status_idle");
  return (error.error as { message: unknown }).message;
};

test("a run whose key the gateway refused says what to do about it in its session.error", () => {
  assert.equal(errorMessageOf(failed({ failure_reason: "model_key_invalid", failure_message: TOLD })), TOLD);
  assert.equal(errorMessageOf(failed({ failure_reason: "model_key_missing", failure_message: TOLD })), TOLD);
  // Without the sentence (a completion that carries only the code): the code, as for any failure.
  assert.equal(errorMessageOf(failed({ failure_reason: "model_key_invalid" })), "model_key_invalid");
});

test("every other failure keeps its message", () => {
  assert.equal(errorMessageOf(failed({ failure_reason: "agent_error", failure_message: "Update your key" })), "agent_error");
  assert.equal(errorMessageOf(failed({ failure_reason: "sandbox_unschedulable", failure_message: "no capacity" })), "sandbox_unschedulable");
  assert.equal(errorMessageOf(failed({ error_message: "boom" })), "boom");
  assert.equal(errorMessageOf(failed({})), "task execution failed");
  assert.equal(mapPrimusEventToAnthropic({ type: "exec_complete", failed: false }, "evt-2")[0].type, "session.status_idle");
});
