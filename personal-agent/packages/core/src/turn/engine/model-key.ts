// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A turn the model gateway refused for the person's own key, read by Claw's code for it. The deployment's refusal policy
 * (`plugins/model-refusal-policy.ts`) reads the gateway's words in the answer; a Claw that classified the failure says it in the
 * turn's `failure_reason` and writes the person a sentence of its own as the answer, so the policy's words are not in it any more.
 * When the policy reads nothing and Claw's code names the refusal, the refusal is `missing` or `invalid` (the kinds the policy's
 * port names for the two refusals), so that the policy's own wording and its fallback model run still apply to a refusal whose words
 * it never saw. Where the policy has no wording for it (the public build's has none), the person is told in the catalog's.
 */

import { modelKeyText } from "../../locales/model-key.js";
import type { Lang } from "../../locales/lang.js";
import type { ModelRefusal } from "../../plugins/model-refusal-policy.js";
import { modelKeyRefusalOfCode } from "../../protocol.js";
import type { TurnState } from "../turn-state.js";
import type { TurnContext } from "./context.js";

/** The refusal a turn ended with: the policy's reading of its answer, else Claw's code for it. */
export function refusalOf(ctx: TurnContext, state: TurnState): ModelRefusal | undefined {
  const read = ctx.deps.refusals.classify(state.answer, state.failed);
  if (read !== undefined || state.failed === false) return read;
  const own = modelKeyRefusalOfCode(state.failureReason);
  return own === null ? undefined : { kind: own };
}

/** What the person is told instead of the refused answer (markdown, in `lang`): the policy's wording, else the catalog's. */
export function guidanceOf(ctx: TurnContext, refusal: ModelRefusal, lang: Lang): string {
  const own = ctx.deps.refusals.guidance(refusal, lang);
  if (own) return own;
  const text = modelKeyText.in(lang);
  return refusal.kind === "invalid" ? text.invalid : refusal.kind === "missing" ? text.missing : "";
}

/** The line in front of an answer the fallback model gave (markdown, in `lang`): the policy's wording, else the catalog's. */
export function leadOf(ctx: TurnContext, refusal: ModelRefusal, lang: Lang): string {
  const own = ctx.deps.refusals.fallbackLead(refusal, lang);
  if (own) return own;
  const text = modelKeyText.in(lang);
  return refusal.kind === "invalid" ? text.leadInvalid : refusal.kind === "missing" ? text.leadMissing : "";
}
