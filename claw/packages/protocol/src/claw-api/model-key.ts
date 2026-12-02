// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The model gateway's refusal of the user's own key, and the codes a failed turn names it by.
 *
 * Claw calls a model with the user's key, and the gateway maps that key to the subscription key the user bound for the model's
 * provider. When that subscription key is refused (revoked, expired, mistyped) or was never bound, the call fails with a 401 or a
 * 403 whose body is the provider's and the router's sentences, and only the user can cure it. Brain classifies the failure
 * (`classifyTaskFailure`) and ends the turn with one of two codes, so that what reads the end of a turn (the API's assistant, the
 * personal agent) says what to do instead of showing the gateway's JSON.
 *
 * Two kinds:
 *  - `missing`: no subscription key is bound for the user: the gateway's 403 for a user with no binding at all, and the
 *    provider's 401 for a request that carried no subscription key;
 *  - `invalid`: a subscription key was bound and sent, and the provider refused it (401 "invalid subscription key").
 *
 * Nothing else is a refusal of the user's key: a 5xx, a 401 about the platform's own key (`invalid x-api-key`), and a 401 that
 * wraps an upstream connection failure keep their handling.
 */

/** The field of a failed turn's `ResultMessage` (and of its `exec_complete`) that names why the turn failed. */
export const TURN_FAILURE_REASON_FIELD = "failure_reason";

/** The failure code of a turn whose subscription key the gateway refused as invalid. */
export const MODEL_KEY_INVALID = "model_key_invalid";
/** The failure code of a turn the gateway refused because no subscription key is bound for the user. */
export const MODEL_KEY_MISSING = "model_key_missing";

export type ModelKeyRefusal = "missing" | "invalid";

/**
 * How a failed model call's text begins: an SDK's or the gateway's error class in front at most, then the status, then the
 * refusal's sentence somewhere in the body. The live body wraps the provider's sentence in the router's JSON (an error envelope,
 * `litellm.AuthenticationError: ...`), so the sentence is up to GAP characters behind the status. Anchored at the text's start: an
 * answer that quotes the refusal is an answer. Bounded and without nested quantifiers, so a hostile text costs linear time.
 */
// Every piece is String.raw, so `\s`, `\b` and `\n` below are the regular expression's own escapes and none is doubled.
const PREFIX = String.raw`^\s*(?:(?:API |[A-Za-z_.]{1,40})Error:\s*){0,3}`;
const GAP = String.raw`[^\n]{0,400}?`;
const MISSING_KEY = new RegExp(
  String.raw`${PREFIX}(?:403\b${GAP}No APIM Key binding found|401\b${GAP}missing subscription key)`,
  "i",
);
const INVALID_KEY = new RegExp(String.raw`${PREFIX}401\b${GAP}invalid subscription key`, "i");

/** Which refusal of the user's key a failed call's text is, or null for any other text. */
export function modelKeyRefusalOf(text: unknown): ModelKeyRefusal | null {
  if (typeof text !== "string") return null;
  if (MISSING_KEY.test(text)) return "missing";
  if (INVALID_KEY.test(text)) return "invalid";
  return null;
}

/** The failure code a refusal ends a turn with. */
export function modelKeyFailureCode(refusal: ModelKeyRefusal): string {
  return refusal === "invalid" ? MODEL_KEY_INVALID : MODEL_KEY_MISSING;
}

/** Which refusal a failure code names, or null for any other value. */
export function modelKeyRefusalOfCode(code: unknown): ModelKeyRefusal | null {
  if (code === MODEL_KEY_INVALID) return "invalid";
  if (code === MODEL_KEY_MISSING) return "missing";
  return null;
}
