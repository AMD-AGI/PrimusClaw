// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The model gateway's refusal of the user's own key, as a failed turn reports it. Pure, so the re-run on the fallback model
 * (`model-fallback.ts`) and the notice for a router turn that could not be run again (`router-turn-end.ts`) read a turn's end the same
 * way.
 *
 * What a refusal is, and the two kinds (`missing`: no subscription key bound; `invalid`: the one bound is refused), is defined once, in
 * `@claw/protocol` (`claw-api/model-key.ts`), because Brain classifies the failure with the same rule and ends the turn with a code
 * (`model_key_missing`, `model_key_invalid`). A turn from a Brain that does not classify yet carries the gateway's words instead, as its
 * text or failure reason, and they are read the same way.
 */
import { modelKeyRefusalOf, modelKeyRefusalOfCode, type ModelKeyRefusal } from "@claw/protocol";

export type KeyRefusal = ModelKeyRefusal;

/** Which refusal of the user's key a failure code or a failed turn's text is, or null for any other value. */
export function keyRefusalOf(text: unknown): KeyRefusal | null {
  return modelKeyRefusalOfCode(text) ?? modelKeyRefusalOf(text);
}

/** Which refusal a turn that failed ended with: its failure code or reason, else its text. */
export function keyRefusalOfEnd(end: { finalText?: string; failureReason?: string }): KeyRefusal | null {
  return keyRefusalOf(end.failureReason) ?? keyRefusalOf(end.finalText);
}
