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

const { clusterTemplateKey } = await import("../src/sandbox/multi-node/e2b-body.js");

/** The create body of a prompt, with the defaults the other tests share. */
function bodyOf(prompt: string, nodeLabels?: Record<string, string>): Record<string, unknown> {
  const spec = parseMultiNodePromptFlags(prompt);
  assert.ok(spec, prompt);
  return buildClusterCreateBody({
    spec, templateID: "tpl", namespace: "ws", image: "img:1", sessionId: "s", messageId: "m",
    idempotencyKey: "m.1", timeoutSec: 3600, ...(nodeLabels ? { nodeLabels } : {}),
  }, 100);
}

const rolesOf = (body: Record<string, unknown>) =>
  (body.topology as { roles: Record<string, Record<string, unknown>> }).roles;

test("the template key is the backend, with aggregated Infera apart", () => {
  assert.equal(clusterTemplateKey({ backend: "rayjob", pdMode: "aggregated" }), "rayjob");
  assert.equal(clusterTemplateKey({ backend: "infera", pdMode: "aggregated" }), "infera-aggregated");
  assert.equal(clusterTemplateKey({ backend: "infera", pdMode: "disaggregated" }), "infera");
  assert.equal(clusterTemplateKey({ backend: "atomesh", pdMode: "disaggregated" }), "atomesh");
});

test("a RayJob cluster is one head and nodes-1 workers, each sized as a GPU node", () => {
  const roles = rolesOf(bodyOf("train --nodes 3 --gpus-per-node 4 --mn-backend rayjob --mn-image img:1"));
  assert.deepEqual(Object.keys(roles).sort(), ["head", "worker"]);
  assert.equal(roles.head!.replicas, 1);
  assert.equal(roles.worker!.replicas, 2);
  assert.equal(roles.worker!.gpus, 4);
  assert.equal(roles.worker!.ephemeralStorage, "100Gi");
});

test("an aggregated Infera cluster is a frontend and a multinode worker group", () => {
  const roles = rolesOf(bodyOf("serve --nodes 2 --mn-backend infera --model org/m --mn-image img:1"));
  assert.deepEqual(Object.keys(roles).sort(), ["frontend", "worker"]);
  assert.deepEqual(roles.frontend!.env, { SGL_MODEL: "org/m" });
  assert.equal(roles.worker!.replicas, 2);
  assert.equal(roles.worker!.multinode, true);
});

test("the body carries the correlation labels and env, the idempotency key and the placement", () => {
  const body = bodyOf("train --nodes 2 --mn-backend rayjob --mn-image img:1", { "example.com/pool": "a" });
  const md = metadataOf(body);
  assert.equal(md["agent-sandbox.io/label.primus-claw/session-id"], "s");
  assert.equal(md["agent-sandbox.io/label.primus-claw/message-id"], "m");
  assert.equal(md["agent-sandbox.io/label.primus-claw/mn-backend"], "rayjob");
  assert.equal(md["agent-sandbox.io/idempotency-key"], "m.1");
  assert.equal(md["agent-sandbox.io/async"], "true");
  assert.equal(md["agent-sandbox.io/workspace"], "ws");
  assert.equal(md["agent-sandbox.io/node-labels"], "example.com/pool=a");
  assert.deepEqual(body.envVars, { CLAW_SESSION_ID: "s", PRIMUS_CLAW_MESSAGE_ID: "m", PRIMUS_CLAW_MN_BACKEND: "rayjob" });
  assert.equal(body.templateID, "tpl");
  assert.equal(body.image, "img:1");
  assert.equal(body.timeout, 3600);
});

test("--extra-env reaches the topology env without control-plane or correlation names", () => {
  const body = bodyOf(
    "train --nodes 2 --mn-backend rayjob --mn-image img:1 --extra-env NCCL_DEBUG=INFO "
    + "--extra-env MN_TP=9 --extra-env SGL_TP=9 --extra-env CLAW_SESSION_ID=x --extra-env E2B_SANDBOX_ID=y",
  );
  assert.deepEqual((body.topology as { env?: Record<string, string> }).env, { NCCL_DEBUG: "INFO" });
});

test("no role or cluster env name is one the control plane reserves", () => {
  const reserved = (name: string) => name.startsWith("MN_") || name === "E2B_SANDBOX_ID";
  for (const prompt of [
    "train --nodes 2 --mn-backend rayjob --mn-image img:1",
    "serve --nodes 2 --mn-backend infera --model org/m --mn-image img:1",
    "serve --nodes 2 --mn-backend infera --model org/m --pd-mode disaggregated --mn-image img:1",
    "serve --nodes 2 --mn-backend atomesh --model /models/m --mn-image img:1",
    "serve --nodes 2 --mn-backend sglangrouter --model /models/m --pd-mode disaggregated --mn-image img:1",
  ]) {
    const body = bodyOf(prompt);
    const names = [
      ...Object.keys((body.topology as { env?: Record<string, string> }).env ?? {}),
      ...Object.values(rolesOf(body)).flatMap((role) => Object.keys((role.env as Record<string, string> | undefined) ?? {})),
    ];
    assert.deepEqual(names.filter(reserved), [], prompt);
  }
});

test("a PD engine role carries its launch settings as SGL_ env", () => {
  const roles = rolesOf(bodyOf("serve --nodes 2 --mn-backend sglangrouter --model /models/m --pd-mode disaggregated --mn-image img:1"));
  const env = roles.prefill!.env as Record<string, string>;
  assert.equal(env.SGL_MODEL, "/models/m");
  assert.ok(env.SGL_TP && env.SGL_KV_BACKEND !== undefined && "SGL_SERVER_ARGS" in env && "SGL_IB_DEVICE" in env, JSON.stringify(env));
});
