// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The Agent Sandbox MCP server: which tools it offers, what the Router is sent for each, and whose credential is used.
 * `globalThis.fetch` is replaced for the Router only.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, beforeEach } from "node:test";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SandboxClient, type SandboxHttpError } from "../src/sandbox-mcp/client.js";
import { createSandboxMcpServer, registerSandboxMcpRoutes, sandboxMcpSettings } from "../src/sandbox-mcp/mcp.js";

const BASE = "http://router.test";
const READ_TOOLS = [
  "sandbox_list", "sandbox_get", "sandbox_key_list", "sandbox_key_list_sandboxes",
  "template_list", "template_get", "sandbox_get_network",
  "admin_owner_policy_list", "admin_owner_policy_get", "admin_user_quota_get", "admin_default_quota_get",
  "sandbox_health", "sandbox_gpu_status", "sandbox_jobs_status",
];
const WRITE_TOOLS = [
  "sandbox_create", "sandbox_set_timeout", "sandbox_kill",
  "sandbox_key_create", "sandbox_key_revoke", "sandbox_key_kill_sandbox",
  "template_create", "template_update", "template_delete",
  "sandbox_set_network", "admin_owner_policy_put", "admin_owner_policy_delete",
  "admin_user_quota_put", "admin_user_quota_delete", "admin_default_quota_put",
];

interface Call { method: string; url: URL; headers: Headers; body: any }
let calls: Call[] = [];
let answer: () => Response = () => Response.json({});
const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; });
beforeEach(() => {
  calls = [];
  answer = () => Response.json({});
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET", url: new URL(String(input)), headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return answer();
  }) as typeof fetch;
});

/** Runs fn with an MCP client connected to a fresh server. */
async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const server = createSandboxMcpServer(new SandboxClient({ baseUrl: BASE, apiKey: "ak-test" }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

/** Calls one tool and returns its parsed answer. */
async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: any }> {
  return withClient(async (c) => {
    const r = await c.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    const text = r.content[0]!.text;
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* a protocol error is plain text */ }
    return { isError: r.isError === true, data };
  });
}

test("only the phase one tools are offered, each with its access rule and hints", async () => {
  const { tools } = await withClient((c) => c.listTools());
  assert.deepEqual(tools.map((t) => t.name).sort(), [...READ_TOOLS, ...WRITE_TOOLS].sort());
  for (const t of tools) {
    assert.match(t.description ?? "", /Access: /, t.name);
    assert.equal(t.annotations?.readOnlyHint, READ_TOOLS.includes(t.name), t.name);
  }
  for (const name of ["sandbox_kill", "template_delete", "admin_owner_policy_delete", "admin_user_quota_delete"]) {
    assert.equal(tools.find((t) => t.name === name)?.annotations?.destructiveHint, true, name);
  }
});

test("the egress switch sends the field the Router reads", async () => {
  await call("sandbox_set_network", { sandboxID: "ns/sb", policy: "llm-only" });
  assert.equal(calls[0]!.url.pathname, "/ext/v1/sandboxes/ns%2Fsb/network");
  assert.deepEqual(calls[0]!.body, { policy: "llm-only" });
});

test("a create sends only fields of the create body, always asynchronous, whatever the metadata says", async () => {
  await call("sandbox_create", {
    templateID: "py", timeout: 60, workspace: "ws", image: "img", resources: { cpu: "2" },
    mounts: [{ path: "/shared/a", mode: "ro" }], metadata: { team: "x", "agent-sandbox.io/async": "false" }, idempotencyKey: "k1",
  });
  assert.deepEqual(calls[0]!.body, {
    templateID: "py", timeout: 60, image: "img", resources: { cpu: "2" }, mounts: [{ path: "/shared/a", mode: "ro" }],
    metadata: { team: "x", "agent-sandbox.io/workspace": "ws", "agent-sandbox.io/async": "true" },
  });
  assert.equal(calls[0]!.headers.get("idempotency-key"), "k1");
});

test("a create answers no credential, names what it left out, and gives the key that replays it", async () => {
  answer = () => Response.json({ sandboxID: "sb-1", state: "pending", envdAccessToken: "fake-token", sshPrivateKey: "fake-key" }, { status: 202 });
  const r = await call("sandbox_create", { templateID: "py", idempotencyKey: "key-1" });
  assert.equal(calls[0]!.headers.get("idempotency-key"), "key-1");
  assert.deepEqual(r.data, {
    sandboxID: "sb-1", state: "pending", idempotencyKey: "key-1", omittedCredentials: ["envdAccessToken", "sshPrivateKey"],
  });
});

test("a create without an idempotency key is refused before sending anything", async () => {
  const r = await call("sandbox_create", { templateID: "py", metadata: { "agent-sandbox.io/idempotency-key": "meta-key-1" } });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);
});

test("a create refuses a replay key the Router would not accept, before sending anything", async () => {
  const keys = ["", "Has Upper", "under_score", "x".repeat(256)];
  for (const key of keys) {
    assert.equal((await call("sandbox_create", { templateID: "py", idempotencyKey: key })).isError, true, `header ${key}`);
  }
  assert.equal(calls.length, 0);
});

test("a create that fails still gives the key that replays it", async () => {
  answer = () => { throw new Error("connection lost"); };
  const r = await call("sandbox_create", { templateID: "py", idempotencyKey: "key-2" });
  assert.equal(r.isError, true);
  assert.equal(r.data.idempotencyKey, calls[0]!.headers.get("idempotency-key"));
});

test("the list reads every state, can cover every user, and returns the next page token", async () => {
  answer = () => Response.json([{ sandboxID: "a" }], { headers: { "X-Next-Token": "n2" } });
  const r = await call("sandbox_list", { allUsers: true, metadata: "team=x" });
  assert.equal(calls[0]!.url.pathname, "/ext/v1/sandboxes");
  assert.equal(calls[0]!.url.searchParams.get("state"), "pending,running,paused");
  assert.equal(calls[0]!.url.searchParams.get("state"), "pending,running,paused");
  const filter = new URLSearchParams(calls[0]!.url.searchParams.get("metadata")!);
  assert.equal(filter.get("agent-sandbox.io/scope"), "all");
  assert.equal(filter.get("team"), "x");
  assert.deepEqual(r.data, { items: [{ sandboxID: "a" }], nextToken: "n2" });
});

test("a sandbox is read in any state by default", async () => {
  await call("sandbox_get", { sandboxID: "a" });
  assert.equal(calls[0]!.url.pathname, "/ext/v1/sandboxes/a");
});

test("user and default quotas reach the owner policy routes", async () => {
  await call("admin_user_quota_get", { userID: "u 1" });
  await call("admin_user_quota_put", { userID: "u1", workspace: "ws", quota: { maxGpus: 16 } });
  await call("admin_user_quota_delete", { userID: "u1" });
  await call("admin_default_quota_get", {});
  await call("admin_default_quota_put", { quota: { maxSandboxes: 4 } });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`), [
    "GET /v1/admin/owner-policy/owners/u%201",
    "PUT /v1/admin/owner-policy/owners/u1?workspace=ws",
    "DELETE /v1/admin/owner-policy/owners/u1",
    "GET /v1/admin/owner-policy/default",
    "PUT /v1/admin/owner-policy/default",
  ]);
  assert.deepEqual(calls[1]!.body, { maxGpus: 16 });
  assert.deepEqual(calls[4]!.body, { maxSandboxes: 4 });
});

test("a quota with an unknown field or without any field never reaches the Router", async () => {
  for (const quota of [{}, { maxGpu: 1 }, { maxSandboxes: -2 }]) {
    assert.equal((await call("admin_user_quota_put", { userID: "u1", quota })).isError, true);
  }
  assert.equal(calls.length, 0);
});

test("a Router refusal is an error the model can read, with its reason", async () => {
  answer = () => Response.json({ code: 404, reason: "sandbox_not_found", message: "no such sandbox" }, { status: 404 });
  const r = await call("sandbox_kill", { sandboxID: "a" });
  assert.equal(r.isError, true);
  assert.equal(r.data.error, "no such sandbox");
  assert.equal(r.data.status, 404);
});

/** Posts tools/call for template_list over HTTP as the given verified user. */
async function overHttp(user: unknown): Promise<{ status: number; text: string }> {
  const app = Fastify();
  app.addHook("onRequest", async (req) => { (req as unknown as { user: unknown }).user = user; });
  await registerSandboxMcpRoutes(app);
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    const res = await originalFetch(`${url}/sandbox/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer raw-header" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "template_list", arguments: {} } }),
    });
    return { status: res.status, text: await res.text() };
  } finally {
    await app.close();
  }
}

/** Answers the unauthenticated probe with status and every other request with an empty list. */
function routerAnswering(status: number): void {
  answer = () => (calls.at(-1)!.url.pathname === "/v1/health" ? new Response("{}", { status }) : Response.json([]));
}

test("over HTTP the Router gets the verified caller's key, not the request header, once it refused a request without one", async () => {
  sandboxMcpSettings.routerAuth = true;
  routerAnswering(401);
  const user = { userId: "u", roles: ["default"], platformKey: "ak-verified" };
  const first = await overHttp(user);
  assert.equal(first.status, 200);
  assert.match(first.text, /"id":1/, "the tool's answer reaches the client");
  assert.equal(calls[0]!.url.pathname, "/v1/health");
  assert.equal(calls[0]!.headers.get("authorization"), null);
  assert.equal(calls[1]!.headers.get("authorization"), "Bearer ak-verified");
  await overHttp(user);
  assert.deepEqual(calls.map((c) => c.url.pathname), ["/v1/health", "/ext/v1/templates", "/v1/health", "/ext/v1/templates"]);
});

test("over HTTP every request is checked, so a Router that stops refusing callers is not served from an earlier probe", async () => {
  sandboxMcpSettings.routerAuth = true;
  const user = { userId: "u", roles: ["default"], platformKey: "ak-verified" };
  routerAnswering(401);
  assert.equal((await overHttp(user)).status, 200);
  routerAnswering(200);
  calls = [];
  assert.equal((await overHttp(user)).status, 503);
  assert.deepEqual(calls.map((c) => c.url.pathname), ["/v1/health"]);
});

test("over HTTP nothing is served by a Router that answers without a credential, or cannot be asked", async () => {
  sandboxMcpSettings.routerAuth = true;
  for (const status of [200, 403, 503]) {
    calls = [];
    routerAnswering(status);
    assert.equal((await overHttp({ userId: "u", roles: ["default"], platformKey: "ak-verified" })).status, 503, String(status));
    assert.deepEqual(calls.map((c) => c.url.pathname), ["/v1/health"]);
  }
  answer = () => { throw new Error("connection refused"); };
  assert.equal((await overHttp({ userId: "u", roles: ["default"], platformKey: "ak-verified" })).status, 503);
});

test("over HTTP nothing is served while the Router does not authenticate, or without a platform key", async () => {
  sandboxMcpSettings.routerAuth = false;
  assert.equal((await overHttp({ userId: "u", roles: ["default"], platformKey: "ak-verified" })).status, 503);
  sandboxMcpSettings.routerAuth = true;
  assert.equal((await overHttp({ userId: "u", roles: ["default"], platformKey: "" })).status, 503);
  assert.equal(calls.length, 0);
});

test("a key's sandbox list returns the next page token, as the sandbox list does", async () => {
  answer = () => Response.json([{ sandboxID: "a" }], { headers: { "X-Next-Token": "n2" } });
  const r = await call("sandbox_key_list_sandboxes", { keyID: "k1" });
  assert.equal(calls[0]!.url.pathname, "/ext/v1/keys/k1/sandboxes");
  assert.equal(calls[0]!.url.searchParams.get("state"), "pending,running,paused");
  assert.deepEqual(r.data, { items: [{ sandboxID: "a" }], nextToken: "n2" });
});

test("an invocation identifier with a slash, a query or an escape is refused before the Router is called", async () => {
  for (const codeInterpreter of ["default/invocations/api/files/.env?ignored=", "a?b", "a%2Fb", "a\\b", "a#b"]) {
    const r = await call("sandbox_jobs_status", { sandboxID: "s1", codeInterpreter });
    assert.equal(r.isError, true, codeInterpreter);
  }
  assert.equal(calls.length, 0);
});

test("a dot segment in an identifier is refused before the Router is called", async () => {
  for (const [name, args] of [
    ["template_get", { namespace: "..", name: "keys" }],
    ["template_delete", { namespace: "ns", name: ".." }],
    ["sandbox_get", { sandboxID: "." }],
    ["admin_user_quota_get", { userID: ".." }],
  ] as Array<[string, Record<string, unknown>]>) {
    const r = await call(name, args);
    assert.equal(r.isError, true, name);
  }
  assert.equal(calls.length, 0);
});

test("sandbox_key_create sends optional templates list (1-16) and rejects invalid lists", async () => {
  const ok = await call("sandbox_key_create", { workspace: "ws-1", name: "k1", templates: ["tpl-a", "tpl-b"] });
  assert.equal(ok.isError, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url.pathname, "/ext/v1/keys");
  assert.deepEqual(calls[0]!.body, { workspace: "ws-1", name: "k1", templates: ["tpl-a", "tpl-b"] });

  calls = [];
  for (const templates of [[], Array.from({ length: 17 }, (_, i) => `tpl-${i}`)]) {
    const bad = await call("sandbox_key_create", { workspace: "ws-1", templates });
    assert.equal(bad.isError, true);
  }
  assert.equal(calls.length, 0);
});

test("a redirect of the Router is not followed, and the key is sent only as a bearer token", async () => {
  const stub = globalThis.fetch;
  const reached: string[] = [];
  const other = http.createServer((_req, res) => { reached.push("other"); res.end("{}"); });
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  const sent: http.IncomingHttpHeaders[] = [];
  const router = http.createServer((req, res) => {
    sent.push(req.headers);
    res.writeHead(307, { location: `http://localhost:${(other.address() as AddressInfo).port}/` }).end();
  });
  await new Promise<void>((r) => router.listen(0, "127.0.0.1", r));
  globalThis.fetch = originalFetch;
  try {
    const client = new SandboxClient({ baseUrl: `http://127.0.0.1:${(router.address() as AddressInfo).port}`, apiKey: "ak-test" });
    await assert.rejects(client.request({ method: "GET", path: "/sandboxes" }), (e: SandboxHttpError) => e.status === 307);
    assert.deepEqual(reached, [], "the other host is not asked");
    assert.equal(sent[0]!.authorization, "Bearer ak-test");
    assert.equal(sent[0]!["x-api-key"], undefined);
  } finally {
    globalThis.fetch = stub;
    for (const s of [router, other]) { s.closeAllConnections(); s.close(); }
  }
});

test("a template create may take longer than the longest image build and the wait for its first pod", async () => {
  const asked: Array<{ path: string; timeoutMs?: number }> = [];
  const router = { request: async (o: { path: string; timeoutMs?: number }) => { asked.push(o); return {}; } };
  const server = createSandboxMcpServer(router as unknown as SandboxClient);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    await client.callTool({ name: "template_create", arguments: { name: "t", dockerfile: "FROM img", spec: {} } });
    await client.callTool({ name: "template_list", arguments: {} });
  } finally {
    await client.close();
  }
  assert.ok((asked[0]!.timeoutMs ?? 0) > 13 * 60_000, `${asked[0]!.timeoutMs}`);
  assert.equal(asked[1]!.timeoutMs, undefined, "other tools keep the default");
});

test("a request with its own deadline reaches the Router with the same credential and follows no redirect", async () => {
  const seen: Array<string | undefined> = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.url === "/moved") { res.writeHead(307, { location: "/target" }).end(); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const client = new SandboxClient({ baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, apiKey: "ak-test" });
    assert.deepEqual(await client.request({ method: "POST", path: "/x", body: {}, timeoutMs: 700_000 }), { ok: true });
    await assert.rejects(client.request({ method: "POST", path: "/moved", body: {}, timeoutMs: 700_000 }));
    assert.deepEqual(seen, ["Bearer ak-test", "Bearer ak-test"]);
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("a call that asks for progress is told it is still running until it answers", async () => {
  const before = sandboxMcpSettings.progressIntervalMs;
  sandboxMcpSettings.progressIntervalMs = 10;
  const router = { request: () => new Promise((r) => setTimeout(() => r({ ok: true }), 120)) };
  const server = createSandboxMcpServer(router as unknown as SandboxClient);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    let told = 0;
    await client.callTool({ name: "template_list", arguments: {} }, undefined, { onprogress: () => { told += 1; } });
    assert.ok(told >= 2, `${told}`);
  } finally {
    sandboxMcpSettings.progressIntervalMs = before;
    await client.close();
  }
});
