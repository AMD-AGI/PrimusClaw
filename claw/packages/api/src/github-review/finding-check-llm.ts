// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { CLAW_ASSISTANT_REVIEW_MODEL, MEMORY_LLM_MODEL } from "../config.js";
import { decisions } from "../llm/decision.js";
import { callLlmText } from "../llm/client.js";

/**
 * The independent finding check's model call (`ReviewDeps.completeFindingCheck`): the review's own model, on behalf of the person who
 * asked for the review. What a call took is recorded beside the decision model's calls for the same scenario, so that the two can be
 * compared on time and tokens; nothing is recorded while the decision models are off.
 */
export function completeFindingCheck(call: { system: string; prompt: string }, signal: AbortSignal, requesterUserId: string): Promise<string> {
  const model = CLAW_ASSISTANT_REVIEW_MODEL || MEMORY_LLM_MODEL;
  return callLlmText(requesterUserId, call.prompt, {
    system: call.system, model, maxTokens: 16_000, signal,
    onDone: (usage) => decisions.recordLegacy("finding_check", model, usage),
  });
}
