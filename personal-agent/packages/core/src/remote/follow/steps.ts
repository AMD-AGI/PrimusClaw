// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { type ToolUpdate } from "../events.js";

/** Steps remembered as running (a connector that never ends its steps cannot grow this). */
export const STEPS_KEPT = 200;

/** A step that has begun and not ended. */
export interface RunningStep {
  /** What it is, as the event that named it last says (a turn that starts meanwhile shows it). */
  readonly tool: ToolUpdate;
  /** This reader read its beginning (a step running when the chat attached holds no text back). */
  readonly begun: boolean;
}

/**
 * Fold one tool event into the steps that have begun and not ended, by id: the follower's, and the one made of a session's events
 * when a chat attaches (`tail.ts`), so that both say the same of the same events.
 */
export function noteStep(steps: Map<string, RunningStep>, tool: ToolUpdate): void {
  const { id: callId, status } = tool;
  if (status === "completed" || status === "failed") {
    steps.delete(callId);
    return;
  }
  // (an update that says no status, such as more output of a step, is no beginning: one after the end must not reopen it)
  if (!status) return;
  const known = steps.get(callId)?.tool;
  // (a step begun again keeps its place: the oldest beginning is what goes first; an update that does not name it keeps its name)
  steps.set(callId, { tool: tool.title || known === undefined ? tool : known, begun: true });
  while (steps.size > STEPS_KEPT) {
    const oldest = steps.keys().next();
    if (oldest.done === true) break;
    steps.delete(oldest.value);
  }
}
