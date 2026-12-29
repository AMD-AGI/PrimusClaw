// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The failure code of a run whose model declined the request.
 *
 * The upstream ends such a turn with `stop_reason: "refusal"`, with nothing in it or part way through a tool call, and asking the
 * same model again gets the same answer. A deployment may name another model that is asked for some of these refusals
 * (`MODEL_REFUSAL_FALLBACK_MODEL`, `brain/src/config.ts`); for those, this code means that it gave no answer either. Brain ends the
 * run failed with this code (`ModelRefusedError`, `brain/src/agent/agent-loop.ts`) and a sentence in the user's language as the run's
 * text, so that what reads the end of a turn (the API's assistant, a chat client) can tell the model's refusal from a fault of Claw's by
 * the code, not by the words.
 */
export const MODEL_REFUSED = "model_refused";
