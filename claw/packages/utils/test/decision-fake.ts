// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { DecisionRequest, DecisionTarget } from "../src/decision/types.js";

export const TARGET: DecisionTarget = { baseUrl: "https://example.invalid", apiKey: "EXAMPLE-KEY" };

export const QUESTIONS = {
  merge: { type: "noul", instructions: "Does the message ask to merge?" },
  team: { type: "choice", instructions: "Which team?", criteria: { billing: "Payments", engineering: "Bugs" } },
  severity: { type: "score", instructions: "How severe?", criteria: ["Minor", "Major", "Critical"] },
} as const satisfies DecisionRequest["questions"];

export const REQUEST: DecisionRequest = { state: "the state of the question", questions: QUESTIONS };

/** What the gateway's two decision models returned for this shape of question, with the numbers changed. */
export function goodBody(): Record<string, unknown> {
  return {
    model: "decision-model",
    answers: {
      merge: { type: "noul", noul: 0.9 },
      team: {
        type: "choice", choice: "engineering", confidence: 0.8, probabilities: { billing: 0.2, engineering: 0.8 },
      },
      severity: {
        type: "score", score: 1.2, confidence: 0.5, legend: { "0": "Minor", "1": "Major", "2": "Critical" },
        probabilities: { "0": 0.1, "1": 0.6, "2": 0.3 },
      },
    },
    usage: { input_tokens: 120, output_tokens: 3 },
  };
}

export function json(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

export type Step = (init: RequestInit) => Promise<Response> | Response;

/** A fetch that plays the steps in order and records what it was asked. */
export function scripted(...steps: Step[]): { fetch: typeof fetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init: init ?? {} });
    const step = steps[Math.min(calls.length, steps.length) - 1];
    if (!step) throw new Error("the fake fetch has no step for this call");
    return step(init ?? {});
  };
  return { fetch: impl as typeof fetch, calls };
}

/** A call that never answers but, as a real fetch does, ends when its signal aborts. */
export function hangsUntilAborted(init: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
}

/** Wait on a condition, a turn of the event loop at a time. */
export async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !condition(); turn++) await new Promise((resolve) => setImmediate(resolve));
  if (!condition()) throw new Error("the condition never held");
}
