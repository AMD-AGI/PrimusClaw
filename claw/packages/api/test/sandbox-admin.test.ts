// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `GET /v1/admin/sandbox/{templates,sessions}`: the console's read-only way into
 * the Router's management API, which answers everything to a caller it does not
 * know. What is asserted is what a client receives and what the Router is sent:
 * only an admin role gets through, the Router sees a fixed set of query fields
 * and none of the caller's headers, and an unhealthy Router is a 502, not a
 * silent empty list.
 *
 * `globalThis.fetch` is replaced for the Router; nothing else is stubbed.
 */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";

import type { UserInfo } from "../src/auth/models.js";
import { SANDBOX_ADMIN_URL } from "../src/config.js";
import {
  buildUpstreamQuery,
  pageSessions,
  parseSessionQuery,
  registerSandboxAdminRoutes,
  sandboxAdminSettings,
  toSessionItem,
} from "../src/routes/sandbox-admin.js";

function user(userId: string, roles: string[], platformKey = ""): UserInfo {
  return { userId, userName: userId, roles, platformKey, virtualKey: `vk-${userId}` };
}

const MEMBER = user("u-member", ["default"]);
const READONLY_ADMIN = user("u-ops", ["system-admin-readonly"], "ak-ops");
const FULL_ADMIN = user("u-admin", ["system-admin"], "ak-admin");
const UNKEYED_ADMIN = user("u-nokey", ["system-admin"]);
const KEYED_ADMIN = user("u-keyed", ["system-admin"], "ak-keyed-admin");

interface RouterCall { url: string; init: RequestInit | undefined }

const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; });

let calls: RouterCall[] = [];
let answer: (url: string) => Promise<Response> = defaultAnswer;

function defaultAnswer(url: string): Promise<Response> {
  return Promise.resolve(url.includes("/ext/v1/sandboxes") ? Response.json([]) : Response.json({ totalCount: 0, items: [] }));
}

beforeEach(() => {
  sandboxAdminSettings.routerAuth = false;
  calls = [];
  answer = defaultAnswer;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return answer(String(input));
  }) as typeof fetch;
});

async function appAs(caller: UserInfo | null): Promise<FastifyInstance> {
  const app = Fastify();
  // src/index.ts authenticates in one global preHandler; the routes never do.
  app.addHook("onRequest", async (req) => { (req as unknown as { user: unknown }).user = caller; });
  await registerSandboxAdminRoutes(app);
  await app.ready();
  return app;
}

const BASE = SANDBOX_ADMIN_URL.replace(/\/+$/, "");

test("an ordinary user is refused and the Router is never asked", async () => {
  const app = await appAs(MEMBER);
  for (const route of ["templates", "sessions"]) {
    const res = await app.inject({ method: "GET", url: `/v1/admin/sandbox/${route}` });
    assert.equal(res.statusCode, 403);
  }
  assert.equal(calls.length, 0);
  await app.close();
});

test("a caller the middleware did not identify is refused", async () => {
  const app = await appAs(null);
  const res = await app.inject({ method: "GET", url: "/v1/admin/sandbox/sessions" });
  assert.equal(res.statusCode, 401);
  assert.equal(calls.length, 0);
  await app.close();
});

const sandbox = (id: string, owner: string, startedAt: string, extra: Record<string, unknown> = {}) => ({
  sandboxID: id,
  templateID: "runner",
  state: "running",
  startedAt,
  endAt: "2026-12-10T00:00:00Z",
  pausedRetentionSeconds: null,
  expiresAt: null,
  envdAccessToken: "secret-token",
  metadata: { "agent-sandbox.io/owner-user-id": owner, "agent-sandbox.io/workspace": "lab" },
  ...extra,
});

test("both admin roles can list templates and sandboxes, each from its own Router path", async () => {
  for (const admin of [READONLY_ADMIN, FULL_ADMIN]) {
    calls = [];
    answer = async (url) => url.includes("/ext/v1/sandboxes")
      ? Response.json([sandbox("sbx-1", "u-1", "2026-12-09T01:00:00Z")])
      : Response.json({ totalCount: 0, items: [] });
    const app = await appAs(admin);
    const t = await app.inject({ method: "GET", url: "/v1/admin/sandbox/templates" });
    const s = await app.inject({ method: "GET", url: "/v1/admin/sandbox/sessions" });
    assert.equal(t.statusCode, 200);
    assert.equal(s.statusCode, 200);
    assert.deepEqual(s.json(), {
      ok: true,
      data: {
        totalCount: 1,
        items: [{
          sessionId: "sbx-1", sandboxName: "sbx-1", namespace: "lab", status: "running", templateID: "runner",
          createdAt: "2026-12-09T01:00:00Z", expiresAt: "2026-12-10T00:00:00Z", userId: "u-1", userName: "u-1",
        }],
        truncated: false,
      },
    });
    assert.equal(calls[0].url, `${BASE}/ext/v1/templates?`);
    const u = new URL(calls[1].url);
    assert.equal(`${u.origin}${u.pathname}`, `${BASE}/ext/v1/sandboxes`);
    assert.deepEqual(Object.fromEntries(u.searchParams), {
      metadata: "agent-sandbox.io%2Fscope=all", state: "pending,running,paused", limit: "1000",
    });
    assert.deepEqual(calls[1].init?.headers, { Authorization: `Bearer ${admin.platformKey}` });
    await app.close();
  }
});

test("the session list reads every page, then filters, sorts and pages here; caller headers are not sent", async () => {
  answer = async (url) => new URL(url).searchParams.get("nextToken") === "t2"
    ? Response.json([sandbox("sbx-c", "u-2", "2026-12-09T03:00:00Z"), sandbox("other", "u-1", "2026-12-09T04:00:00Z")])
    : Response.json(
      [sandbox("sbx-a", "u-1", "2026-12-09T01:00:00Z"), sandbox("sbx-b", "u-1", "2026-12-09T02:00:00Z")],
      { headers: { "X-Next-Token": "t2" } },
    );
  const app = await appAs(READONLY_ADMIN);
  const res = await app.inject({
    method: "GET",
    url: "/v1/admin/sandbox/sessions?sandboxName=SBX&offset=1&limit=1&sortBy=createdAt&order=desc&evil=1",
    headers: { cookie: "Token=secret", authorization: "Bearer ak-secret", "x-user-id": "u-ops" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.totalCount, 3);
  assert.deepEqual(res.json().data.items.map((r: { sessionId: string }) => r.sessionId), ["sbx-b"]);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[1].url).searchParams.get("nextToken"), "t2");
  for (const c of calls) assert.deepEqual(c.init?.headers, { Authorization: "Bearer ak-ops" });
  assert.doesNotMatch(res.body, /secret-token/);
  await app.close();
});

test("the session list stops after ten pages and says it is truncated", async () => {
  answer = async () => Response.json([sandbox(`sbx-${calls.length}`, "u-1", "2026-12-09T01:00:00Z")], { headers: { "X-Next-Token": "more" } });
  const app = await appAs(FULL_ADMIN);
  const res = await app.inject({ method: "GET", url: "/v1/admin/sandbox/sessions" });
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 10);
  assert.equal(res.json().data.totalCount, 10);
  assert.equal(res.json().data.truncated, true);
  await app.close();
});

test("a session list that ends on its tenth page is not truncated", async () => {
  answer = async () => Response.json(
    [sandbox(`sbx-${calls.length}`, "u-1", "2026-12-09T01:00:00Z")],
    { headers: calls.length < 10 ? { "X-Next-Token": "more" } : {} },
  );
  const app = await appAs(FULL_ADMIN);
  const res = await app.inject({ method: "GET", url: "/v1/admin/sandbox/sessions" });
  assert.equal(calls.length, 10);
  assert.equal(res.json().data.truncated, false);
  await app.close();
});

test("the sandbox list always sends the admin's key; an admin without one is refused and the Router is not asked", async () => {
  const app = await appAs(UNKEYED_ADMIN);
  const res = await app.inject({ method: "GET", url: "/v1/admin/sandbox/sessions" });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().error, "router_credentials_unavailable");
  assert.equal(calls.length, 0);
  await app.close();
});

test("a malformed session list value is a 400 and the Router is not asked", async () => {
  const app = await appAs(FULL_ADMIN);
  for (const q of ["limit=0", "limit=abc", "limit=1001", "offset=-1", "order=sideways", "sortBy=a;b", "userName=" + "x".repeat(201)]) {
    const res = await app.inject({ method: "GET", url: `/v1/admin/sandbox/sessions?${q}` });
    assert.equal(res.statusCode, 400, q);
  }
  assert.equal(calls.length, 0);
  await app.close();
});

test("a malformed paging or sorting value is a 400 and the Router is not asked", async () => {
  const app = await appAs(FULL_ADMIN);
  for (const q of ["limit=0", "limit=abc", "limit=1001", "offset=-1", "order=sideways", "sortBy=a;b", "userId=" + "x".repeat(201)]) {
    const res = await app.inject({ method: "GET", url: `/v1/admin/sandbox/templates?${q}` });
    assert.equal(res.statusCode, 400, q);
  }
  assert.equal(calls.length, 0);
  await app.close();
});

test("a Router that is down, unhealthy or not speaking JSON is a 502, not an empty list", async () => {
  const app = await appAs(FULL_ADMIN);
  const cases: Array<[string, () => Promise<Response>]> = [
    ["refused", async () => { throw new TypeError("fetch failed"); }],
    ["500", async () => new Response("boom", { status: 500 })],
    // A JSON error body parses fine; only the status says it is not a list.
    ["500 json", async () => Response.json({ error: "store unavailable" }, { status: 500 })],
    ["401 json", async () => Response.json({ error: "unauthorized" }, { status: 401 })],
    ["404 html", async () => new Response("<html></html>", { status: 404 })],
    ["200 html", async () => new Response("<html></html>", { status: 200 })],
    ["200 not a list", async () => Response.json({ totalCount: 0, items: [] })],
  ];
  for (const [label, fn] of cases) {
    answer = fn;
    const res = await app.inject({ method: "GET", url: "/v1/admin/sandbox/sessions" });
    assert.equal(res.statusCode, 502, label);
    assert.equal(res.json().ok, false, label);
  }
  await app.close();
});

test("with Router auth off the template list sends no credential, even when the admin has a key", async () => {
  const app = await appAs(KEYED_ADMIN);
  const res = await app.inject({ method: "GET", url: "/v1/admin/sandbox/templates" });
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].init?.headers, {});
  await app.close();
});

test("with Router auth on the admin's own SaFE key is the one header sent, to both endpoints", async () => {
  sandboxAdminSettings.routerAuth = true;
  const app = await appAs(KEYED_ADMIN);
  for (const route of ["templates", "sessions"]) {
    const res = await app.inject({
      method: "GET",
      url: `/v1/admin/sandbox/${route}`,
      headers: { cookie: "Token=browser-secret", authorization: "Bearer ak-someone-else", userid: "u-evil" },
    });
    assert.equal(res.statusCode, 200, route);
  }
  assert.equal(calls.length, 2);
  for (const c of calls) assert.deepEqual(c.init?.headers, { Authorization: "Bearer ak-keyed-admin" });
  await app.close();
});

test("with Router auth on, a Router that answers 401 without a credential lists for the admin's key", async () => {
  sandboxAdminSettings.routerAuth = true;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    return auth === "Bearer ak-keyed-admin"
      ? Response.json([])
      : Response.json({ error: "authentication required" }, { status: 401 });
  }) as typeof fetch;
  const keyed = await appAs(KEYED_ADMIN);
  const ok = await keyed.inject({ method: "GET", url: "/v1/admin/sandbox/sessions" });
  assert.equal(ok.statusCode, 200);
  await keyed.close();
});

test("with Router auth on, an admin session that has no SaFE key is refused clearly and the Router is not asked", async () => {
  sandboxAdminSettings.routerAuth = true;
  const app = await appAs(UNKEYED_ADMIN);
  for (const route of ["templates", "sessions"]) {
    const res = await app.inject({ method: "GET", url: `/v1/admin/sandbox/${route}` });
    assert.equal(res.statusCode, 503, route);
    assert.equal(res.json().error, "router_credentials_unavailable");
    assert.match(res.json().message, /no SaFE API key/);
  }
  assert.equal(calls.length, 0);
  await app.close();
});

test("a Router refusal of the caller's filters is a 400; a refusal of our credential or a missing path stays a 502", async () => {
  const app = await appAs(FULL_ADMIN);
  answer = async () => Response.json({ error: "invalid public value: yes" }, { status: 400 });
  const bad = await app.inject({ method: "GET", url: "/v1/admin/sandbox/templates?public=yes" });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().ok, false);
  assert.match(bad.json().message, /invalid public value: yes/);

  answer = async () => new Response("not json", { status: 422 });
  const unprocessable = await app.inject({ method: "GET", url: "/v1/admin/sandbox/templates?public=yes" });
  assert.equal(unprocessable.statusCode, 400);

  for (const status of [401, 403, 404, 429]) {
    answer = async () => Response.json({ error: "nope" }, { status });
    const res = await app.inject({ method: "GET", url: "/v1/admin/sandbox/templates" });
    assert.equal(res.statusCode, 502, String(status));
  }
  await app.close();
});

test("buildUpstreamQuery keeps filters per endpoint", () => {
  const q = { userName: "al", public: "true", sandboxName: "x" };
  assert.deepEqual([...(buildUpstreamQuery("/ext/v1/templates", q) as URLSearchParams).keys()].sort(), ["public", "userName"]);
});

test("session rows filter on the old fields and sort by expiresAt when asked", () => {
  const rows = [
    toSessionItem(sandbox("sbx-1", "u-1", "2026-12-09T01:00:00Z", { endAt: "2026-12-11T00:00:00Z" })),
    toSessionItem(sandbox("sbx-2", "u-2", "2026-12-09T02:00:00Z", { state: "paused" })),
    toSessionItem({ sandboxID: "sbx-3", state: "pending" }),
  ];
  assert.equal(rows[0].expiresAt, "2026-12-11T00:00:00Z");
  assert.equal(toSessionItem({ sandboxID: "sbx-4", expiresAt: "2026-12-12T00:00:00Z" }).expiresAt, "2026-12-12T00:00:00Z");
  const page = (query: Record<string, string>) => pageSessions(rows, parseSessionQuery(query) as Exclude<ReturnType<typeof parseSessionQuery>, { error: string }>);
  assert.deepEqual(page({ status: "paused" }).items.map((r) => r.sessionId), ["sbx-2"]);
  assert.deepEqual(page({ userId: "u-1" }).items.map((r) => r.sessionId), ["sbx-1"]);
  assert.deepEqual(page({ namespace: "lab" }).totalCount, 2);
  assert.deepEqual(page({ sortBy: "expiresAt", order: "asc" }).items.map((r) => r.sessionId), ["sbx-3", "sbx-2", "sbx-1"]);
  assert.deepEqual(rows[2], {
    sessionId: "sbx-3", sandboxName: "sbx-3", namespace: "", status: "pending", templateID: "",
    createdAt: "", expiresAt: "", userId: "", userName: "",
  });
});
