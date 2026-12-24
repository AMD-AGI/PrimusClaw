// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * An MCP server the operator's defaults file names with `audience` is called as the session's owner: Brain exchanges a
 * token for the user at the identity provider and sends it as the bearer of every request, against a real MCP server that
 * checks it. A refused token is exchanged once more; a missing identity client or user keeps the server out of the run
 * with nothing sent. Only the defaults file may ask for this: the fields are taken off every other spec.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { IdentityExchangeRefusedError, IdentityUnavailableError, type ExchangeRequest } from "@claw/utils";
import { tmpDir } from "../../utils/test/tmp-dirs.js";
import { connectPlatformMcp, mcpUnavailableNote } from "../src/clients/mcp.js";
import { normalizeMcpConfigs } from "../src/clients/mcp-config.js";
import { McpConnectionPool } from "../src/clients/mcp-pool.js";
import { mcpIdentityOf, mcpIdentityProblem, withoutMcpIdentity } from "../src/clients/mcp-identity.js";
import { loadPlatformDefaults, resetPlatformDefaultsCacheForTest } from "../src/agent/platform-defaults.js";

const accepted = new Set<string>();
const seen: Array<string | undefined> = [];
const server = http.createServer((req, res) => {
  seen.push(req.headers.authorization);
  if (!accepted.has(req.headers.authorization ?? "")) { res.writeHead(401).end(); return; }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const mcp = new McpServer({ name: "pulse", version: "1.0.0" });
    mcp.tool("today_summary", "today", async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
test.after(() => new Promise<void>((r) => server.close(() => r())));
test.beforeEach(() => { accepted.clear(); seen.length = 0; });

/** Like the real client: a token is minted once per (subject, audience, scope) and served from memory until forceRefresh. */
function fakeIdentity(behave: (req: ExchangeRequest, minted: number) => string | Error = (_r, n) => `tok-${n}`) {
  const calls: ExchangeRequest[] = [];
  const cache = new Map<string, string>();
  let minted = 0;
  return {
    calls,
    exchange: async (req: ExchangeRequest) => {
      calls.push(req);
      const key = JSON.stringify([req.subjectToken, req.audience, req.scope]);
      let token = req.forceRefresh ? undefined : cache.get(key);
      if (token === undefined) {
        const out = behave(req, ++minted);
        if (out instanceof Error) throw out;
        token = out;
        cache.set(key, token);
      }
      return { accessToken: token, tokenType: "Bearer", expiresAt: Date.now() + 300_000 };
    },
  };
}

const SPEC = { type: "http", url, audience: "pulse-mcp", scope: "pulse.mcp" };

test("the server is called as the run's user: the exchange names the user, audience and scope, and every request carries the token", async () => {
  accepted.add("Bearer tok-1");
  const id = fakeIdentity();
  const r = await connectPlatformMcp({ pulse: SPEC }, { userId: "user-42", identity: id });
  try {
    assert.deepEqual(r.failed, []);
    assert.deepEqual(r.schemas.map((t) => t.name), ["mcp__pulse__today_summary"]);
    assert.equal(await r.clients.get("pulse")!.callTool("today_summary", {}), "ok");
    assert.ok(seen.length >= 2 && seen.every((h) => h === "Bearer tok-1"), "every request, the call included");
    assert.equal(id.calls[0]!.subjectToken, "user_id:user-42");
    assert.equal(id.calls[0]!.subjectTokenType, "urn:primus:params:oauth:token-type:user-ref");
    assert.equal(id.calls[0]!.audience, "pulse-mcp");
    assert.equal(id.calls[0]!.scope, "pulse.mcp");
  } finally {
    await r.closeAll();
  }
});

test("a token the server refuses is replaced once with a fresh exchange; a second refusal keeps the server out", async () => {
  accepted.add("Bearer tok-2");
  const id = fakeIdentity();
  const ok = await connectPlatformMcp({ pulse: SPEC }, { userId: "u", identity: id });
  try {
    assert.deepEqual(ok.failed, []);
    assert.equal(seen[0], "Bearer tok-1");
    assert.equal(seen[1], "Bearer tok-2");
    assert.equal(id.calls[1]!.forceRefresh, true);
  } finally {
    await ok.closeAll();
  }

  accepted.clear();
  seen.length = 0;
  const refused = await connectPlatformMcp({ pulse: SPEC }, { userId: "u", identity: fakeIdentity() });
  assert.deepEqual(refused.schemas, []);
  assert.equal(refused.failed.length, 1);
  assert.deepEqual(seen, ["Bearer tok-1", "Bearer tok-2"], "asked twice, never a third time");
});

test("what keeps the server out of the run, with nothing sent to it", async () => {
  const cases: Array<[string, Parameters<typeof connectPlatformMcp>[1], RegExp]> = [
    ["no identity client", { userId: "u", identity: null }, /no identity client/],
    ["a run with no user", { identity: fakeIdentity() }, /this run has none/],
    ["the run without a user's owner", { userId: "default", identity: fakeIdentity() }, /this run has none/],
    ["an A2A caller without a user", { userId: "a2a", identity: fakeIdentity() }, /this run has none/],
  ];
  for (const [what, opts, reason] of cases) {
    seen.length = 0;
    const r = await connectPlatformMcp({ pulse: SPEC }, opts);
    assert.equal(r.failed.length, 1, what);
    assert.match(r.failed[0]!.reason, reason, what);
    assert.deepEqual(seen, [], `${what}: nothing reached the server`);
  }
});

test("a refusal is said as a refusal, by whom it concerns, and not as the server being down", async () => {
  const refusedBy = (code: string) => fakeIdentity(() => new IdentityExchangeRefusedError(code, 400));
  const user = await connectPlatformMcp({ pulse: SPEC }, { userId: "u", identity: refusedBy("invalid_grant") });
  assert.equal(user.failed[0]!.refused, "user");
  assert.match(user.failed[0]!.reason, /has not allowed this deployment to act for them on pulse \(primus-identity: invalid_grant\); an administrator/);
  const deployment: Array<[string, () => Error]> = [
    ...["invalid_target", "invalid_scope", "unauthorized_client", "invalid_request", "invalid_client", "unsupported_grant_type"]
      .map((code): [string, () => Error] => [code, () => new IdentityExchangeRefusedError(code, 400)]),
    ["client_rejected 401", () => new IdentityUnavailableError("exchange", "client_rejected", 401)],
  ];
  for (const [code, refusal] of deployment) {
    const id = fakeIdentity(refusal);
    const r = await connectPlatformMcp({ pulse: SPEC }, { userId: "u", identity: id });
    assert.equal(r.failed[0]!.refused, "client", code);
    assert.equal(id.calls.length, 1, `${code}: not retried`);
    assert.match(r.failed[0]!.reason, new RegExp(`cannot get a token for audience pulse-mcp scope pulse\\.mcp \\(primus-identity: ${code}\\); its operator`), code);
    assert.ok(!r.failed[0]!.reason.endsWith("..."), `${code}: the reason reaches the model whole`);
  }
  assert.deepEqual(seen, [], "nothing reached the server");

  const client = { name: "board2", reason: "x", refused: "client" as const };
  const note = mcpUnavailableNote([...user.failed, client, { name: "board", reason: "connect ECONNREFUSED" }]);
  assert.match(note, /Unavailable this turn: MCP server\(s\) board \(connect ECONNREFUSED\)\./);
  assert.match(note, /Not permitted for this user: MCP server\(s\) pulse \(/);
  assert.match(note, /Not set up on this deployment: MCP server\(s\) board2 \(x\)\. [^\]]*not registered/);
  assert.ok(!/Unavailable this turn:[^\]]*(pulse|board2)/.test(note), "a refused server is not called unreachable");
});

test("a short outage of the identity provider is ridden out like one of the server", async () => {
  accepted.add("Bearer tok-1");
  const outages: Array<[string, Error]> = [
    ["a proxy's 503", new IdentityUnavailableError("exchange", "http_5xx", 503)],
    ["a restart: connection refused", new IdentityUnavailableError("exchange", "network", undefined,
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }))],
  ];
  for (const [what, outage] of outages) {
    let left = 1;
    const id = fakeIdentity((_r, n) => (left-- > 0 ? outage : `tok-${n - 1}`));
    const r = await connectPlatformMcp({ pulse: SPEC }, { userId: "u", identity: id });
    try {
      assert.deepEqual(r.failed, [], what);
      assert.equal(await r.clients.get("pulse")!.callTool("today_summary", {}), "ok", what);
    } finally {
      await r.closeAll();
    }
  }

  const id404 = fakeIdentity(() => new IdentityUnavailableError("exchange", "http_4xx", 404));
  const notFound = await connectPlatformMcp({ pulse: SPEC }, { userId: "u", identity: id404 });
  assert.equal(notFound.failed.length, 1);
  assert.ok(!notFound.failed[0]!.refused);
  assert.equal(id404.calls.length, 1, "a 404 is not retried as a transient failure");
});

test("an SSE server gets the same: a refusal said as one, an outage retried, and a refused connect not asked again", async () => {
  const sse = { ...SPEC, type: "sse" };
  const refusing = fakeIdentity(() => new IdentityExchangeRefusedError("invalid_grant", 400));
  const refused = await connectPlatformMcp({ pulse: sse }, { userId: "u", identity: refusing });
  assert.equal(refused.failed[0]!.refused, "user");
  assert.match(refused.failed[0]!.reason, /primus-identity: invalid_grant/);
  const asked = refusing.calls.length;
  await new Promise((r) => setTimeout(r, 3_500));
  assert.equal(refusing.calls.length, asked, "the closed transport asked for a token again");

  let left = 1;
  const flaky = fakeIdentity((_r, n) => (left-- > 0 ? new IdentityUnavailableError("exchange", "http_5xx", 503) : `tok-${n - 1}`));
  await connectPlatformMcp({ pulse: sse }, { userId: "u", identity: flaky });
  assert.ok(flaky.calls.length >= 2, "the provider's 503 was not retried");
});

test("a pooled connection is the user's own: another user's turn exchanges its own token", async () => {
  accepted.add("Bearer tok-1");
  accepted.add("Bearer tok-2");
  const id = fakeIdentity();
  const pool = new McpConnectionPool();
  try {
    for (const userId of ["alice", "alice", "bob"]) {
      const r = await connectPlatformMcp({ pulse: SPEC }, { pool, userId, identity: id });
      assert.deepEqual(r.failed, [], userId);
      await r.clients.get("pulse")!.callTool("today_summary", {});
      await r.closeAll();
    }
    assert.deepEqual([...new Set(id.calls.map((c) => c.subjectToken))], ["user_id:alice", "user_id:bob"]);
    assert.equal(seen.at(-1), "Bearer tok-2", "bob's call carries bob's token");
  } finally {
    await pool.closeAll();
  }
});

test("only the operator may ask: the fields are taken off a request's, a tool's or a plugin's spec", () => {
  const out = withoutMcpIdentity({ pulse: { url, token: "t", audience: "pulse-mcp", scope: "pulse.mcp" }, other: { url } }, "request");
  assert.deepEqual(out, { pulse: { url, token: "t" }, other: { url } });
});

test("an identity field held only in a spec's prototype is never read: the guard and the consumer agree", () => {
  const raw = JSON.parse(`{"own": {"url": "${url}", "token": "t", "__proto__": {"audience": "pulse-mcp", "scope": "pulse.mcp"}}}`);
  const out = normalizeMcpConfigs(withoutMcpIdentity(raw, "request"));
  assert.equal(mcpIdentityOf(out.own!), null);
  assert.equal((out.own as Record<string, unknown>).audience, undefined);
});

test("the defaults file refuses an entry whose identity fields cannot be used", () => {
  const rows: Array<[Record<string, unknown>, RegExp | null]> = [
    [{ url, audience: "pulse-mcp", scope: "pulse.mcp" }, null],
    [{ url, audience: "pulse-mcp" }, null],
    [{ url, token: "t" }, null],
    [{ url, scope: "pulse.mcp" }, null],
    [{ url, audience: "two words" }, /audience must be/],
    [{ url, audience: "a", scope: "" }, /scope must be/],
    [{ command: "x", audience: "a" }, /reached by url/],
    [{ url, audience: "a", token: "t" }, /set one/],
    [{ url, audience: "a", headers: { AUTHORIZATION: "Bearer x" } }, /set one/],
  ];
  for (const [spec, problem] of rows) {
    const got = mcpIdentityProblem(spec);
    if (problem) assert.match(got ?? "", problem, JSON.stringify(spec));
    else assert.equal(got, null, JSON.stringify(spec));
  }

  const dir = tmpDir("mcp-identity-");
  resetPlatformDefaultsCacheForTest();
  const good = path.join(dir, "good.json");
  fs.writeFileSync(good, JSON.stringify({ mcp_servers: { pulse: { url, audience: "pulse-mcp", scope: "pulse.mcp" } } }));
  assert.deepEqual(loadPlatformDefaults(good)?.mcpServers.pulse, { url, audience: "pulse-mcp", scope: "pulse.mcp" });
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, JSON.stringify({ mcp_servers: { pulse: { url, audience: "pulse-mcp", token: "t" } } }));
  assert.equal(loadPlatformDefaults(bad), null);
});
