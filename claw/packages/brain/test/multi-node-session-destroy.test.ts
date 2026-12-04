// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Does session teardown admit when it did not finish?
 *
 * Every way it can fall short looks identical from outside unless it says so: no
 * platform key, a list that errored, a sandbox that refused to delete. The
 * caller decides exactly one thing from this result: a complete teardown lets
 * it delete the `hands.<sid>` handle, while an incomplete one leaves that
 * handle parked for the idle-reclaim sweeper. These pin each way it can be
 * incomplete, and what release and idle reclaim delete, over the E2B list.
 */

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

process.env.E2B_API_URL = "http://e2b.test";

const { E2bMultiNodeProvider, reclaimIdleSessionClusters } = await import(
  "../src/sandbox/multi-node/e2b-provider.js"
);

const SESSION = "sess-1";
const KEY = "user-key";
const LABEL = "agent-sandbox.io/label.";

interface StubbedCall {
  url: string;
  method: string;
}

/** A listed sandbox: its id and the labels it was created with. */
interface Listed {
  sandboxID: string;
  labels: Record<string, string>;
}

/** A cluster sandbox of the session, optionally of one message. */
function cluster(id: string, messageId = "msg-1", backend = "rayjob"): Listed {
  return {
    sandboxID: id,
    labels: { "primus-claw/session-id": SESSION, "primus-claw/message-id": messageId, "primus-claw/mn-backend": backend },
  };
}

/** A non-cluster sandbox of the session (`hands` or `app`). */
function sandbox(id: string, component: string): Listed {
  return { sandboxID: id, labels: { "primus-claw/session-id": SESSION, "primus-claw/component": component } };
}

/**
 * Install a fetch that serves the E2B list the way the control plane does:
 * filtered by the `metadata` query, `pageSize` rows per page chained by
 * `X-Next-Token`. Every DELETE answers `deleteStatus` (or the next of
 * `deleteStatuses`). Returns the calls made, and restores fetch on cleanup.
 */
function stubE2b(t: TestContext, opts: {
  list?: Listed[];
  listStatus?: number;
  listBody?: string;
  pageSize?: number;
  /** Answers every page with a next token, as a list that never ends. */
  endless?: boolean;
  deleteStatus?: number;
  deleteStatuses?: number[];
}): StubbedCall[] {
  const calls: StubbedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (method === "DELETE") {
      return new Response(null, { status: opts.deleteStatuses?.shift() ?? opts.deleteStatus ?? 204 });
    }
    if (opts.listStatus) return new Response("{}", { status: opts.listStatus });
    if (opts.listBody !== undefined) return new Response(opts.listBody, { status: 200 });
    const params = new URL(url).searchParams;
    const want = new URLSearchParams(params.get("metadata") ?? "");
    const all = (opts.list ?? []).filter((sb) =>
      [...want.entries()].every(([k, v]) => k.startsWith(LABEL) && sb.labels[k.slice(LABEL.length)] === v));
    const size = opts.pageSize ?? 100;
    const offset = Number(params.get("nextToken") ?? "0");
    const page = all.slice(offset, offset + size).map((sb) => ({
      sandboxID: sb.sandboxID,
      metadata: Object.fromEntries(Object.entries(sb.labels).map(([k, v]) => [`${LABEL}${k}`, v])),
    }));
    const next = opts.endless || offset + size < all.length ? String(offset + size) : "";
    return new Response(JSON.stringify(page), { status: 200, headers: next ? { "X-Next-Token": next } : {} });
  }) as typeof globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

/** The sandbox ids the calls deleted, in order. */
function deleted(calls: StubbedCall[]): string[] {
  return calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop()!);
}

test("a session with nothing running is complete", async (t) => {
  stubE2b(t, { list: [] });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.deepEqual(result, { complete: true, found: 0, deleted: 0 });
});

test("teardown deletes the session's clusters and Hands sandbox and spares its app sandbox", async (t) => {
  const calls = stubE2b(t, {
    list: [cluster("sbx-c1"), sandbox("sbx-hands", "hands"), sandbox("sbx-app", "app")],
  });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.deepEqual(result, { complete: true, found: 2, deleted: 2 });
  assert.deepEqual(deleted(calls).sort(), ["sbx-c1", "sbx-hands"]);
});

test("the list asks for running and pending sandboxes labelled with the session, with the user's key", async (t) => {
  const seen: Array<{ url: string; key: string | null }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), key: new Headers(init?.headers).get("X-API-Key") });
    return new Response("[]", { status: 200 });
  }) as typeof globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.equal(seen.length, 1);
  const params = new URL(seen[0]!.url).searchParams;
  assert.equal(seen[0]!.key, KEY);
  assert.equal(params.get("state"), "running,pending");
  assert.equal(params.get("metadata"), `${encodeURIComponent(`${LABEL}primus-claw/session-id`)}=${SESSION}`);
});

test("a sandbox already gone still counts as deleted", async (t) => {
  stubE2b(t, { list: [cluster("sbx-c1")], deleteStatus: 404 });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.deepEqual(result, { complete: true, found: 1, deleted: 1 });
});

test("a cluster that refused to delete is reported incomplete", async (t) => {
  stubE2b(t, { list: [cluster("sbx-c1")], deleteStatus: 500 });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.deepEqual(result, { complete: false, reason: "delete_failed", found: 1, deleted: 0 });
});

test("a partial teardown is incomplete even though something was deleted", async (t) => {
  stubE2b(t, { list: [cluster("sbx-c1"), cluster("sbx-c2")], deleteStatuses: [204, 500] });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.deepEqual(result, { complete: false, reason: "delete_failed", found: 2, deleted: 1 });
});

test("a failed lookup is incomplete, not an empty session", async (t) => {
  const calls = stubE2b(t, { listStatus: 503 });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.deepEqual(result, { complete: false, reason: "lookup_failed", found: 0, deleted: 0 });
  assert.deepEqual(deleted(calls), []);
});

test("a 200 that is not a list is incomplete, not an empty session", async (t) => {
  stubE2b(t, { listBody: JSON.stringify({ items: [] }) });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.equal(result.complete, false);
  assert.equal(result.reason, "lookup_failed");
});

test("a session spanning more than one page is walked to the end", async (t) => {
  const list = Array.from({ length: 5 }, (_, i) => cluster(`sbx-c${i}`));
  const calls = stubE2b(t, { list, pageSize: 2 });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.deepEqual(result, { complete: true, found: 5, deleted: 5 });
  assert.equal(calls.filter((c) => c.method === "GET").length, 3);
});

test("a list that never ends deletes what it read and is reported truncated", async (t) => {
  stubE2b(t, { list: [cluster("sbx-c1")], endless: true });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: KEY });

  assert.equal(result.complete, false);
  assert.equal(result.reason, "list_truncated");
  assert.ok(result.deleted > 0);
});

test("no platform key is incomplete, not nothing to do", async (t) => {
  const calls = stubE2b(t, { list: [] });

  const result = await new E2bMultiNodeProvider().destroyForSession(SESSION, { platformKey: "" });

  assert.deepEqual(result, { complete: false, reason: "no_platform_key", found: 0, deleted: 0 });
  assert.equal(calls.length, 0, "without a key it cannot even list");
});

test("idle reclaim deletes every cluster of the session and spares its other sandboxes", async (t) => {
  const calls = stubE2b(t, {
    list: [cluster("sbx-ray"), cluster("sbx-sglang", "msg-2", "sglangrouter"), sandbox("sbx-hands", "hands"), sandbox("sbx-app", "app")],
  });

  assert.equal(await reclaimIdleSessionClusters(SESSION, KEY), 2);
  assert.deepEqual(deleted(calls).sort(), ["sbx-ray", "sbx-sglang"]);
});

test("message-scoped idle reclaim deletes only that message's cluster", async (t) => {
  const calls = stubE2b(t, { list: [cluster("sbx-old", "msg-old"), cluster("sbx-new", "msg-new")] });

  assert.equal(await reclaimIdleSessionClusters(SESSION, KEY, "msg-old"), 1);
  assert.deepEqual(deleted(calls), ["sbx-old"]);
});

test("message-scoped idle reclaim deletes nothing for a message of no cluster in this session", async (t) => {
  const calls = stubE2b(t, { list: [cluster("sbx-old", "msg-old")] });

  assert.equal(await reclaimIdleSessionClusters(SESSION, KEY, "another-message"), 0);
  assert.deepEqual(deleted(calls), []);
});

test("idle reclaim does not count a cluster that refused to delete", async (t) => {
  stubE2b(t, { list: [cluster("sbx-c1"), cluster("sbx-c2")], deleteStatuses: [500, 204] });

  assert.equal(await reclaimIdleSessionClusters(SESSION, KEY), 1);
});

test("release deletes the message's cluster only", async (t) => {
  const calls = stubE2b(t, {
    list: [cluster("sbx-old", "msg-old"), cluster("sbx-new", "msg-new"), sandbox("sbx-hands", "hands")],
  });

  await new E2bMultiNodeProvider().releaseForMessage(SESSION, "ns", "msg-old", { platformKey: KEY });

  assert.deepEqual(deleted(calls), ["sbx-old"]);
});

test("release with a failed lookup deletes nothing and does not throw", async (t) => {
  const calls = stubE2b(t, { listStatus: 500 });

  await new E2bMultiNodeProvider().releaseForMessage(SESSION, "ns", "msg-old", { platformKey: KEY });

  assert.deepEqual(deleted(calls), []);
});
