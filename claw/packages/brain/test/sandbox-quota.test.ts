// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The control plane's per-person quota and the creates Claw sends.
//
//   Q1 a timeout above the caller's lifetime cap (403 timeout_not_allowed) is sent
//      once more at the cap the refusal names, for a Hands sandbox and a cluster
//   Q2 a refusal that names no lower cap is not retried
//   Q3 a used-up quota (429 grant_quota_exceeded) ends the run as
//      sandbox_quota_exceeded with the platform's words, and is not redelivered
//   Q4 another 429 stays retryable

import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import type { ExecuteRequest } from "@claw/protocol";

process.env.SAFE_API_URL ??= "http://control-plane.test";
process.env.AUTH_INTERNAL_TOKEN ??= "test-internal-token";

const { SafeWorkloadProvider, SHUTDOWN_BUFFER_SECONDS } = await import("../src/sandbox/safe-workload-provider.js");
const { E2bMultiNodeProvider } = await import("../src/sandbox/multi-node/e2b-provider.js");
const { SandboxProvisionTerminalError, SANDBOX_QUOTA_EXCEEDED, sandboxUnavailableOf } = await import("../src/sandbox/errors.js");

const KEY = "safe-key-0b1c2d3e4f5a6b7c";

let realFetch: typeof fetch | null = null;
let sent: Array<Record<string, unknown>> = [];
afterEach(() => {
  if (realFetch) globalThis.fetch = realFetch;
  realFetch = null;
  sent = [];
});

/** Answer each create with the next of `answers`; the last one repeats. */
function answers(...list: Array<[number, unknown]>): void {
  realFetch = globalThis.fetch;
  let next = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const [status, body] = list[Math.min(next++, list.length - 1)]!;
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

/** The control plane's error body. */
function refusal(status: number, reason: string, detail: string): [number, unknown] {
  return [status, { code: status, reason, error_code: reason, message: `${reason}: ${detail}` }];
}

const REFUSED = refusal(400, "invalid_sandbox", "stand-in");
const params = (timeoutSec: number) => ({
  sessionId: "s", namespace: "default", image: "img:1", resources: { cpu: "1" }, env: {}, platformKey: KEY, timeoutSec,
});

test("Q1 Hands: a timeout above the cap is sent once more at the cap the refusal names", async () => {
  const wanted = 86_400;
  answers(refusal(403, "timeout_not_allowed", `timeout ${wanted + SHUTDOWN_BUFFER_SECONDS} exceeds the grant cap 43200`), REFUSED);
  await new SafeWorkloadProvider().create(params(wanted)).then(() => null, (e: unknown) => e);
  assert.deepEqual(sent.map((b) => b.timeout), [wanted + SHUTDOWN_BUFFER_SECONDS, 43_200]);
});

test("Q2 Hands: a refusal that names no lower cap is not retried and ends as sandbox_rejected", async () => {
  for (const detail of ["timeout 3600 exceeds the grant cap 7200", "no number here"]) {
    sent = [];
    answers(refusal(403, "timeout_not_allowed", detail));
    const err = await new SafeWorkloadProvider().create(params(0)).then(() => null, (e: unknown) => e);
    assert.equal(sent.length, 1, detail);
    assert.ok(err instanceof SandboxProvisionTerminalError, detail);
    assert.equal(err.reason, "sandbox_rejected");
  }
});

test("Q3 Hands: a used-up quota ends the run as sandbox_quota_exceeded with the platform's words", async () => {
  answers(refusal(429, "grant_quota_exceeded", "user gpus: requested 8, in use 8, limit 8"));
  const events: Array<Record<string, unknown>> = [];
  const err = await new SafeWorkloadProvider()
    .create({ ...params(600), onEvent: async (e) => { events.push(e); } })
    .then(() => null, (e: unknown) => e);
  assert.equal(sent.length, 1);
  assert.ok(err instanceof SandboxProvisionTerminalError);
  assert.equal(err.reason, SANDBOX_QUOTA_EXCEEDED);
  assert.match(err.message, /user gpus: requested 8, in use 8, limit 8/);
  assert.equal(sandboxUnavailableOf(err), err);
  assert.deepEqual(events.filter((e) => e.status === "failed").map((e) => e.reason), [SANDBOX_QUOTA_EXCEEDED]);
});

test("Q4 Hands: another 429 stays retryable", async () => {
  answers([429, { message: "slow down" }]);
  const err = await new SafeWorkloadProvider().create(params(600)).then(() => null, (e: unknown) => e) as Error;
  assert.ok(!(err instanceof SandboxProvisionTerminalError));
  assert.ok(err.message.startsWith("Create Hands failed: HTTP 429"), err.message);
});

function clusterRequest(): ExecuteRequest {
  return {
    session_id: "sess-quota",
    message_id: "msg-quota",
    workspace_id: "gpu-ws",
    prompt: "optimize --nodes 2 --mn-backend rayjob --mn-image img:1",
    user_id: "u1",
    platform_key: KEY,
    timeout: 86_400,
  } as ExecuteRequest;
}

test("Q1 cluster: a timeout above the cap is sent once more at the cap, with the same idempotency key", async () => {
  answers(refusal(403, "timeout_not_allowed", "timeout 90000 exceeds the grant cap 43200"), REFUSED);
  await new E2bMultiNodeProvider().ensure("sess-quota", clusterRequest(), async () => {}).catch(() => {});
  assert.deepEqual(sent.map((b) => b.timeout), [86_400 + SHUTDOWN_BUFFER_SECONDS, 43_200]);
  const keys = sent.map((b) => (b.metadata as Record<string, string>)["agent-sandbox.io/idempotency-key"]);
  assert.deepEqual(keys, ["msg-quota", "msg-quota"]);
});

test("Q3 cluster: a used-up quota ends the run as sandbox_quota_exceeded", async () => {
  answers(refusal(429, "grant_quota_exceeded", "user gpus: requested 16, in use 0, limit 8"));
  const err = await new E2bMultiNodeProvider().ensure("sess-quota", clusterRequest(), async () => {}).then(() => null, (e: unknown) => e);
  assert.equal(sent.length, 1);
  assert.ok(err instanceof SandboxProvisionTerminalError, String(err));
  assert.equal(err.reason, SANDBOX_QUOTA_EXCEEDED);
  assert.match(err.message, /requested 16, in use 0, limit 8/);
});
