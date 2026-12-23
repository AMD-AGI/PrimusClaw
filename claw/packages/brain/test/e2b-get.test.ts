// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The status of a Hands sandbox, read from the sandbox control plane
// (`GET /ext/v1/sandboxes/{id}`).

import test from "node:test";
import assert from "node:assert/strict";

process.env.E2B_API_URL = "http://e2b.test";
const { E2bSandboxProvider } = await import("../src/sandbox/e2b-sandbox-provider.js");

const inst = { provider: "e2b", id: "sbx-1", sandboxName: "sbx-1", namespace: "ws", handsBaseUrl: "", platformKey: "pk" } as const;

const CASES: Array<[string, number, Record<string, unknown>, Record<string, unknown>]> = [
  ["running", 200, { state: "running" }, { running: true, healthy: true, state: "running" }],
  ["pending", 200, { state: "pending" }, { running: false, healthy: false, state: "unknown" }],
  ["killed", 200, { state: "ended", endReason: "killed" }, { running: false, healthy: false, state: "absent" }],
  ["missing", 200, { state: "ended", endReason: "missing" }, { running: false, healthy: false, state: "absent" }],
  ["reclaimed", 200, { state: "ended", endReason: "reclaimed" }, { running: false, healthy: false, state: "absent" }],
  ["expired", 200, { state: "ended", endReason: "expired" },
    { running: false, healthy: false, state: "terminal", reason: "sandbox_timed_out" }],
  ["not found", 404, {}, { running: false, healthy: false, state: "absent" }],
  ["server error", 500, {}, { running: false, healthy: false, state: "unknown" }],
  ["finished", 200, { state: "ended", endReason: "workload_finished: workload sbx-1 phase Stopped: the workload has timed out" },
    { running: false, healthy: false, state: "terminal", reason: "sandbox_timed_out" }],
];

for (const [name, status, body, want] of CASES) {
  test(`get: ${name}`, async () => {
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ sandboxID: "sbx-1", ...body }), { status });
    }) as typeof fetch;
    try {
      assert.deepEqual(await new E2bSandboxProvider().get(inst), want);
      assert.deepEqual(urls, ["http://e2b.test/ext/v1/sandboxes/sbx-1"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}
