// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { readCapped } from "../identity/http.js";
import { readDecisionResult } from "./answers.js";
import { DecisionError, type DecisionRequest, type DecisionResult, type DecisionTarget } from "./types.js";

/**
 * The deadline of one call, both attempts together, when the caller names none. The System One SDKs wait 10 s; the
 * gateway's two decision models answered a one-line state in 0.15 to 0.7 s. A caller that sends a long state names its own.
 */
export const DECISION_TIMEOUT_MS = 10_000;

/** Answers are a few numbers per question; an upstream that sends more than this is not answering. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

const ATTEMPTS = 2;

/**
 * The statuses that are tried once more. A 502 or a 503 comes from a gateway that had no backend to hand the request to, and
 * a connection that failed before any answer never delivered it. A 504 or a timeout is the other case: the backend may still
 * be computing the first request, so a second adds load to it; nothing else is retried either, since a 4xx, another 5xx or a
 * malformed answer would be met the same way again.
 */
const RETRY_STATUSES: ReadonlySet<number> = new Set([502, 503]);

export interface SystemOneCall {
  target: DecisionTarget;
  model: string;
  request: DecisionRequest;
  timeoutMs?: number;
  /** Replaceable so a test serves answers without a network. */
  fetch?: typeof fetch;
}

/**
 * Where System One is served for a base URL as the other model calls take it, with or without the `/v1` it may already end
 * in. A loop rather than a regex: the base is configuration, but the pattern would be quadratic on a long run of slashes.
 */
export function systemOneUrl(baseUrl: string): string {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 0x2f) end--;
  const base = baseUrl.slice(0, end);
  return `${base.endsWith("/v1") ? base : `${base}/v1`}/systemone`;
}

/** The body of an answer that will not be read: released, so that the connection can be reused. */
async function discard(resp: Response): Promise<void> {
  await resp.body?.cancel().catch(() => undefined);
}

/**
 * `send` once, and once more after a 502, a 503 or a failure to get any answer at all (see {@link RETRY_STATUSES}). The
 * answer to a retry is the answer: a second 502 is returned as it is.
 */
async function sendWithRetry(send: () => Promise<Response>, deadline: AbortSignal): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const last = attempt === ATTEMPTS;
    let resp: Response;
    try {
      resp = await send();
    } catch (err) {
      if (last || deadline.aborted) throw err;
      continue;
    }
    if (last || !RETRY_STATUSES.has(resp.status)) return resp;
    await discard(resp);
  }
}

function parse(body: string | null): unknown {
  if (body === null) throw new DecisionError("format", "the answer is larger than any answer can be");
  try {
    return JSON.parse(body);
  } catch {
    throw new DecisionError("format", "the answer is not JSON");
  }
}

function refusal(status: number): DecisionError {
  if (status === 401 || status === 403) return new DecisionError("auth", `the credentials were refused (HTTP ${status})`, status);
  if (status === 429) return new DecisionError("rate_limit", "the call was rate limited (HTTP 429)", status);
  return new DecisionError("upstream", `the upstream answered HTTP ${status}`, status);
}

/**
 * Ask the decision model and return its checked answers. Rejects only with a {@link DecisionError}: no credentials or a
 * refusal (`auth`), a rate limit, any other failing status or an unreachable upstream (`upstream`; one retry first for a 502,
 * a 503 or no answer at all), the deadline (`timeout`), or an answer that does not fit the questions (`format`). The error
 * carries a status at most, never what the upstream said: the body of a failing answer is not read, and a validation error
 * from the server may quote the state.
 */
export async function callSystemOne(call: SystemOneCall): Promise<DecisionResult> {
  const { target, model, request } = call;
  if (!target.baseUrl || !target.apiKey) throw new DecisionError("auth", "there are no credentials for the decision model");
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, call.timeoutMs ?? DECISION_TIMEOUT_MS);
  try {
    const url = systemOneUrl(target.baseUrl);
    const init: RequestInit = {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.apiKey}` },
      body: JSON.stringify({ model, state: request.state, questions: request.questions }),
      // The request carries a credential: a redirect is a misconfiguration to report, not another host to hand it to. Handed
      // back as the 3xx it is (an `error` redirect would reject like a lost connection and be sent again).
      redirect: "manual",
      signal: controller.signal,
    };
    const resp = await sendWithRetry(() => (call.fetch ?? fetch)(url, init), controller.signal);
    if (!resp.ok) {
      await discard(resp);
      throw refusal(resp.status);
    }
    return readDecisionResult(request.questions, parse(await readCapped(resp, MAX_RESPONSE_BYTES)));
  } catch (err) {
    if (timedOut) throw new DecisionError("timeout", "the call did not finish in time");
    throw err instanceof DecisionError ? err : new DecisionError("upstream", "the upstream could not be reached");
  } finally {
    clearTimeout(timer);
  }
}
