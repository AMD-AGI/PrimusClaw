// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A turn the model gateway refused for the person's own key, read by Claw's code for it. The deployment's refusal policy
 * (`plugins/model-refusal-policy.ts`) reads the gateway's words in the answer; a Claw that classified the failure says it in the
 * turn's `failure_reason`, and then no words are read: the same two kinds, in the person's language. The policy keeps what it
 * recognises, with its own wording; this adds the rest, so that a refusal whose words the policy does not match (the gateway wraps
 * them in more than one JSON) is told as what it is and still runs again on the fallback model.
 */

import { modelKeyText } from "../../locales/model-key.js";
import type { Lang } from "../../locales/lang.js";
import type { ModelRefusal } from "../../plugins/model-refusal-policy.js";
import { modelKeyFailureCode, modelKeyRefusalOfCode } from "../../protocol.js";
import type { TurnState } from "../turn-state.js";
import type { TurnContext } from "./context.js";

/** The refusal a turn ended with: the policy's reading of its answer, else Claw's code for it (`kind` is then the code itself). */
export function refusalOf(ctx: TurnContext, state: TurnState): ModelRefusal | undefined {
  const read = ctx.deps.refusals.classify(state.answer, state.failed);
  if (read !== undefined || state.failed === false) return read;
  const own = modelKeyRefusalOfCode(state.failureReason);
  return own === null ? undefined : { kind: modelKeyFailureCode(own) };
}

/** What the person is told instead of the refused answer (markdown, in `lang`). */
export function guidanceOf(ctx: TurnContext, refusal: ModelRefusal, lang: Lang): string {
  const own = modelKeyRefusalOfCode(refusal.kind);
  return own === null ? ctx.deps.refusals.guidance(refusal, lang) : modelKeyText.in(lang)[own];
}

/** The line in front of an answer the fallback model gave (markdown, in `lang`). */
export function leadOf(ctx: TurnContext, refusal: ModelRefusal, lang: Lang): string {
  const own = modelKeyRefusalOfCode(refusal.kind);
  if (own === null) return ctx.deps.refusals.fallbackLead(refusal, lang);
  const text = modelKeyText.in(lang);
  return own === "invalid" ? text.leadInvalid : text.leadMissing;
}
