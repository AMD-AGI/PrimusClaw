// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The `POST /sandboxes` bodies Claw sends for a Hands sandbox and a cluster.

import test from "node:test";
import assert from "node:assert/strict";

process.env.AUTH_INTERNAL_TOKEN ??= "test-internal-token";
process.env.SANDBOX_START_TIMEOUT_SECONDS = "900";

const { e2bCreateBody } = await import("../src/sandbox/safe-workload-provider.js");
const { buildClusterCreateBody } = await import("../src/sandbox/multi-node/e2b-body.js");
const { parseMultiNodePromptFlags } = await import("../src/sandbox/multi-node/prompt-flags.js");

const PENDING = "agent-sandbox.io/pending-timeout";

const handsParams = { sessionId: "s", namespace: "ws", image: "img:1", resources: { cpu: "1" }, env: {} };

function clusterBody(pendingTimeoutSec?: number): Record<string, unknown> {
  const spec = parseMultiNodePromptFlags("train --nodes 2 --mn-backend rayjob --mn-image img:1");
  assert.ok(spec);
  return buildClusterCreateBody({
    spec, templateID: "e2b-claw-rayjob", namespace: "ws", image: "img:1", sessionId: "s", messageId: "m",
    idempotencyKey: "m", timeoutSec: 3600, ...(pendingTimeoutSec === undefined ? {} : { pendingTimeoutSec }),
  }, 100);
}

const metadataOf = (body: Record<string, unknown>) => body.metadata as Record<string, string>;

test("the pending timeout is always sent: the wait in whole seconds, 86400 when the wait is unbounded", () => {
  // Hands: the queue ceiling plus the start ceiling (900s).
  for (const [waitMs, want] of [[90_500, "991"], [1, "901"], [10 * 86_400_000, "86400"], [0, "86400"]] as const) {
    assert.equal(metadataOf(e2bCreateBody(handsParams, "ws", "e2b-claw-hands", 3600, waitMs))[PENDING], want, `hands ${waitMs}`);
  }
  for (const [waitSec, want] of [[90.5, "91"], [200_000, "86400"], [0, "86400"], [undefined, "86400"]] as const) {
    assert.equal(metadataOf(clusterBody(waitSec))[PENDING], want, `cluster ${waitSec}`);
  }
});
