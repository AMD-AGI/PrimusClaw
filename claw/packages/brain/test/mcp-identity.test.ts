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
import { IdentityExchangeRefusedError, type ExchangeRequest } from "@claw/utils";
import { tmpDir } from "../../utils/test/tmp-dirs.js";
import { connectPlatformMcp } from "../src/clients/mcp.js";
import { McpConnectionPool } from "../src/clients/mcp-pool.js";
import { mcpIdentityProblem, withoutMcpIdentity } from "../src/clients/mcp-identity.js";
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
    ["a refused exchange", { userId: "u", identity: fakeIdentity(() => new IdentityExchangeRefusedError("invalid_grant", 400)) },
      /refused to issue a token.*invalid_grant/],
  ];
  for (const [what, opts, reason] of cases) {
    seen.length = 0;
    const r = await connectPlatformMcp({ pulse: SPEC }, opts);
    assert.equal(r.failed.length, 1, what);
    assert.match(r.failed[0]!.reason, reason, what);
    assert.deepEqual(seen, [], `${what}: nothing reached the server`);
  }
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

test("the defaults file refuses an entry whose identity fields cannot be used", () => {
  const rows: Array<[Record<string, unknown>, RegExp | null]> = [
    [{ url, audience: "pulse-mcp", scope: "pulse.mcp" }, null],
    [{ url, audience: "pulse-mcp" }, null],
    [{ url, token: "t" }, null],
    [{ url, scope: "pulse.mcp" }, /audience must be/],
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
