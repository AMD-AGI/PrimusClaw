// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A multi-node failure has to name the cluster it may have left behind.
 *
 * The failure event is the only place a GPU cluster's handle reaches anyone: on
 * this path the run is over, so whatever is still holding nodes is found by
 * reading `workload_name` out of that event and deleting it by hand. An event
 * that names nothing costs whatever the cluster costs until someone goes
 * looking through SaFE for it.
 *
 * Two things can be true at once here: no id was returned, and a cluster
 * exists. A create that answers 2xx with no `sandboxID`, or a POST that throws
 * after the request arrived, leaves nothing to report and something to delete.
 * The message id is the create's idempotency key and the cluster's
 * `PRIMUS_CLAW_MESSAGE_ID` env, so the message id is the handle, and the
 * question the event answers is whether a create was asked for rather than
 * whether one came back.
 *
 * The other direction -- a failure before any create, which must name nothing
 * rather than invent a handle -- is pinned by the shared-root test, where the
 * refusal arrives with both name fields empty.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ExecuteRequest } from "@claw/protocol";

// Read when the provider module loads.
process.env.SAFE_API_URL = "http://safe.test";
const { E2bMultiNodeProvider } = await import("../src/sandbox/multi-node/e2b-provider.js");

const REQUEST = {
  session_id: "sess-mn",
  message_id: "msg-mn",
  workspace_id: "ws-mn",
  platform_key: "safe-key",
  prompt: "optimize --nodes 2 --mn-backend rayjob --mn-image img:1",
} as ExecuteRequest;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Answer the control plane from the method and path, so a create can land without answering. */
function stubSafe(t: TestContext, reply: (method: string, url: string, init?: RequestInit) => Response): void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    reply(String(init?.method ?? "GET"), String(input), init)) as typeof globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
}

/** Run an ensure that is expected to fail, and return the one failure event. */
async function failureEvent(
  t: TestContext,
  expected: RegExp,
  reply: (method: string, url: string) => Response,
): Promise<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  stubSafe(t, reply);
  await assert.rejects(
    () => new E2bMultiNodeProvider().ensure(
      "sess-mn", REQUEST, async (e) => { events.push(e as Record<string, unknown>); },
    ),
    expected,
  );
  const failed = events.filter((e) => String(e.status).endsWith("_failed"));
  assert.equal(failed.length, 1, "a failed ensure sends exactly one failure event");
  return failed[0]!;
}

test("a cluster that answered with an id is named by it when it then fails", async (t) => {
  const event = await failureEvent(t, /terminal phase/, (method, url) => {
    if (method === "POST" && url.endsWith("/sandboxes")) return json({ sandboxID: "sbx-1" }, 202);
    if (method === "DELETE") return new Response(null, { status: 204 });
    return json({ sandboxID: "sbx-1", state: "ended", endReason: "error" });
  });

  assert.equal(event.phase, "terminal");
  assert.deepEqual([event.ray_job_name, event.workload_name], ["sbx-1", "sbx-1"],
    "the id the create returned is the handle, and the failure carries it");
});

test("a create that landed without answering names the cluster by message id", async (t) => {
  // A 2xx with no `sandboxID` in it: the POST was accepted, so the control
  // plane may well be starting the cluster, and the id the provider would have
  // reported never arrived.
  const event = await failureEvent(t, /no sandboxID/, (method) => {
    if (method === "POST") return json({}, 202);
    return json({ message: "not found" }, 404);
  });

  assert.equal(event.phase, "create");
  assert.deepEqual([event.ray_job_name, event.workload_name], ["msg-mn", "msg-mn"],
    "which is the idempotency key and the message env the cluster is found by");
});

test("a key held by another request kills the message's cluster before the next key", async (t) => {
  const calls: string[] = [];
  const event = await failureEvent(t, /terminal phase/, (method, url) => {
    calls.push(`${method} ${new URL(url).pathname}`);
    if (method === "POST") {
      return calls.filter((c) => c.startsWith("POST")).length === 1
        ? json({ code: "idempotency_request_mismatch" }, 409)
        : json({ sandboxID: "sbx-new" }, 202);
    }
    if (method === "GET" && url.includes("?")) {
      assert.match(decodeURIComponent(decodeURIComponent(url)), /primus-claw\/message-id=msg-mn/);
      return json([{ sandboxID: "sbx-old", state: "running", metadata: {
        "agent-sandbox.io/label.primus-claw/mn-backend": "rayjob",
        "agent-sandbox.io/idempotency-key": "msg-mn",
      } }]);
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return json({ sandboxID: "sbx-new", state: "ended", endReason: "error" });
  });

  assert.equal(event.workload_name, "sbx-new");
  const kill = calls.indexOf("DELETE /sandboxes/sbx-old");
  const posts = calls.flatMap((c, i) => (c.startsWith("POST") ? [i] : []));
  assert.ok(kill > posts[0]! && kill < posts[1]!, `the old cluster is killed between the two creates: ${calls.join(", ")}`);
});

test("a key held by another request fails when the message's clusters cannot be listed", async (t) => {
  let posts = 0;
  await failureEvent(t, /idempotency key msg-mn/, (method, url) => {
    if (method === "POST") {
      posts += 1;
      return json({ code: "idempotency_request_mismatch" }, 409);
    }
    if (method === "GET" && url.includes("?")) return json({ message: "down" }, 503);
    return json({ message: "not found" }, 404);
  });
  assert.equal(posts, 1, "no second cluster is created beside one that may still run");
});

test("a cluster create answered without a sandboxID quotes none of its body", async (t) => {
  await failureEvent(t, /^(?![\s\S]*ssh-key-secret)[\s\S]*no sandboxID/, (method) => {
    if (method === "POST") return json({ sshPrivateKey: "ssh-key-secret" }, 202);
    return json({ message: "not found" }, 404);
  });
});


test("a later redelivery that hits 409 again does not kill a cluster under a later key", async (t) => {
  // A 409 key stays 409 forever (service.go returns mismatch before replay). After
  // the first redelivery creates under <msg>.1, a second one hits 409 on <msg>
  // again and must kill only clusters of that key -- not the healthy <msg>.1 one.
  const deletes: string[] = [];
  const posts: string[] = [];
  let delivery = 0;
  stubSafe(t, (method, url, init) => {
    if (method === "POST" && url.endsWith("/sandboxes")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { metadata?: Record<string, string> };
      const key = body.metadata?.["agent-sandbox.io/idempotency-key"] ?? "";
      posts.push(key);
      if (key === "msg-mn") return json({ code: "idempotency_request_mismatch" }, 409);
      if (key === "msg-mn.1") return json({ sandboxID: "sbx-1" }, 202);
      return json({ message: `unexpected key ${key}` }, 500);
    }
    if (method === "GET" && url.includes("?")) {
      return json(delivery === 0
        ? [{ sandboxID: "sbx-old", state: "running", metadata: {
            "agent-sandbox.io/label.primus-claw/mn-backend": "rayjob",
            "agent-sandbox.io/idempotency-key": "msg-mn",
          } }]
        : [{ sandboxID: "sbx-1", state: "running", metadata: {
            "agent-sandbox.io/label.primus-claw/mn-backend": "rayjob",
            "agent-sandbox.io/idempotency-key": "msg-mn.1",
          } }]);
    }
    if (method === "DELETE") {
      deletes.push(url.split("/").pop()!);
      return new Response(null, { status: 204 });
    }
    // Detail for waitForCluster: a running cluster with one role.
    return json({
      sandboxID: "sbx-1", state: "running",
      cluster: { kind: "rayjob", serviceURL: "http://svc", roles: { head: [{ ip: "10.0.0.1", sshPort: 22 }] } },
    });
  });

  const provider = new E2bMultiNodeProvider();
  const onEvent = async () => {};
  delivery = 0;
  await provider.ensure("sess-mn", REQUEST, onEvent);
  assert.deepEqual(deletes, ["sbx-old"], "first redelivery kills only the mismatched key's cluster");

  delivery = 1;
  await provider.ensure("sess-mn", REQUEST, onEvent);
  assert.deepEqual(deletes, ["sbx-old"], "second redelivery must not kill the cluster under msg-mn.1");
  assert.ok(posts.filter((k) => k === "msg-mn").length >= 2, "both deliveries hit the spent key");
  assert.ok(posts.filter((k) => k === "msg-mn.1").length >= 2, "both deliveries create or replay under the next key");
});
