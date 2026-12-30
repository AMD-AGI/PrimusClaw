// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Where a request's own `mcp_servers` may point, against the real session routes and a real PostgreSQL engine (PGlite).
 *
 * Brain connects to every server a turn carries, from inside the cluster, so a server named in a request is a URL fetched
 * on the requester's behalf. Every route that takes one -- a message, a new session's first message, and an Anthropic-compatible
 * turn, which reads the servers from the session's config -- refuses a server that is not https or that resolves to a loopback,
 * link-local or private address, unless the operator allowed its host or its origin; and a refused request leaves nothing
 * behind. Hosts are IP literals or `localhost`, so no row depends on outside DNS; the table of what an entry of the operator's
 * list opens resolves its names itself.
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";
import type { FastifyInstance } from "fastify";

/** None of these entries is a host name or an origin. */
const NEITHER = [
  "https://bad.example.com/mcp", "https://bad.example.com?key=EXAMPLE", "https://bad.example.com#a",
  "https://user:EXAMPLE@bad.example.com", "ftp://bad.example.com", "https:bad.example.com", "https://bad.example.com:port",
  "https://", "bad.example.com:8443", "bad.example.com/mcp", "bad.example.com other.example.com", "https://bad.example.com\\mcp",
  "https://bad.example.com%2fmcp", "[fd00::9]",
  // Two entries to the list, which is split at the comma in the password.
  "https://user:EXAM,PLE@bad.example.com",
];
// Before anything reads the configuration, which is read when its module loads.
process.env.MCP_SERVER_ALLOWED_HOSTS = [
  "localhost", "plain.example.com", "fd00::7",
  "https://127.0.0.2:8443", "https://one.example.com", " HTTPS://Two.Example.com:8443/ ", "http://three.example.com:8080",
  "https://four.example.com:443", "https://[fd00:0::8]:8443", "https://b\u00fccher.example.com",
  "", ...NEITHER,
].join(",");

type Mod<T> = T extends Promise<infer U> ? U : never;
let h: Mod<ReturnType<typeof import("./scenario-harness.js").startHarness>>;
let db: typeof import("../src/infra/db.js").db;
let app: FastifyInstance;
let published: Record<string, unknown>[] = [];
let originalConnect: unknown;
let pristinePorts: Record<string, unknown> = {};

before(async () => {
  h = await (await import("./scenario-harness.js")).startHarness();
  db = (await import("../src/infra/db.js")).db;
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  pristinePorts = { ...sessionDispatchPorts };
  originalConnect = db.pool.connect;
  db.pool.connect = (async () => ({ query: (text: string, params?: unknown[]) => db.query(text, params), release: () => {} })) as unknown as typeof db.pool.connect;
  const { closedDoorbellBarrier } = await import("./doorbell-barrier-stub.js");
  (globalThis as unknown as { __closed: unknown }).__closed = closedDoorbellBarrier;
  const Fastify = (await import("fastify")).default;
  const { registerSessionRoutes } = await import("../src/routes/sessions.js");
  app = Fastify();
  app.addHook("preHandler", async (req) => {
    (req as unknown as { user: unknown }).user = { userId: "u-alice", userName: "Alice", roles: ["default"], platformKey: "pk", virtualKey: "vk" };
    (req as unknown as { authMethod: string }).authMethod = "identity_token";
  });
  await registerSessionRoutes(app);
  await (await import("../src/routes/anthropic-managed-agents.js")).registerAnthropicManagedAgentsRoutes(app);
  await app.ready();
});

beforeEach(async () => {
  await h.reset();
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  Object.assign(sessionDispatchPorts, pristinePorts);
  published = [];
  sessionDispatchPorts.doorbellDispatch = (globalThis as unknown as { __closed: typeof sessionDispatchPorts.doorbellDispatch }).__closed;
  sessionDispatchPorts.publishSse = () => {};
  sessionDispatchPorts.publishTask = async (_subject: string, payload: string) => {
    published.push(JSON.parse(payload) as Record<string, unknown>);
    return published.length;
  };
});

after(async () => {
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  Object.assign(sessionDispatchPorts, pristinePorts);
  db.pool.connect = originalConnect as typeof db.pool.connect;
  await app?.close();
  await h?.close();
});

const post = async (url: string, payload: unknown) => {
  const res = await app.inject({ method: "POST", url, payload: payload as never });
  return { status: res.statusCode, body: res.json() as { ok: boolean; error?: string; data?: { session_id: string } } };
};
const count = async (table: string): Promise<number> => Number((await h.sql(`SELECT count(*)::int AS n FROM ${table}`))[0]?.n);
const server = (url: unknown) => ({ probe: { type: "http", url, token: "<SAFE_API_KEY>" } });

/** For an accepted row, the address Brain is told to connect to; `localhost` may resolve to either loopback. */
const rows: Array<{ name: string; servers: unknown; refused: RegExp | null; pin?: RegExp }> = [
  { name: "loopback", servers: server("https://127.0.0.1:8080/mcp"), refused: /mcp_servers\.probe\.url refused: private_address/ },
  { name: "link-local metadata address", servers: server("https://169.254.169.254/latest"), refused: /private_address/ },
  { name: "cluster-internal private address", servers: server("https://10.96.0.1/mcp"), refused: /private_address/ },
  { name: "IPv4-mapped loopback", servers: server("https://[::ffff:127.0.0.1]/mcp"), refused: /private_address/ },
  { name: "plain http to a public address", servers: server("http://93.184.215.14/mcp"), refused: /https_required/ },
  { name: "not http at all", servers: server("file:///etc/passwd"), refused: /https_required/ },
  { name: "no url", servers: { probe: { command: "sh" } }, refused: /mcp_servers\.probe\.url must be an http\(s\) URL/ },
  { name: "not an object", servers: ["https://93.184.215.14/mcp"], refused: /mcp_servers must be a JSON object/ },
  { name: "https to a public address", servers: server("https://93.184.215.14/mcp"), refused: null, pin: /^93\.184\.215\.14$/ },
  { name: "a host the operator allowed, over http", servers: server("http://localhost:8080/mcp"), refused: null, pin: /^(127\.0\.0\.1|::1)$/ },
  {
    name: "a pin the request wrote itself is replaced",
    servers: { probe: { url: "https://93.184.215.14/mcp", token: "t", pinned_address: { address: "10.0.0.1", family: 4 } } },
    refused: null, pin: /^93\.184\.215\.14$/,
  },
  { name: "an origin the operator allowed", servers: server("https://127.0.0.2:8443/mcp"), refused: null, pin: /^127\.0\.0\.2$/ },
  { name: "another port of the host of that origin", servers: server("https://127.0.0.2/mcp"), refused: /private_address/ },
  { name: "none", servers: undefined, refused: null },
];

/** The servers as sent, each carrying the address it was vetted at, which is where Brain will connect. */
function assertDispatchedAsVetted(got: unknown, row: (typeof rows)[number]): void {
  if (!row.servers) return assert.equal(got ?? null, null, "no servers were added");
  const probe = (got as Record<string, Record<string, unknown>>).probe;
  const { pinned_address: pin, ...rest } = probe;
  const { pinned_address: _sent, ...sent } = (row.servers as Record<string, Record<string, unknown>>).probe;
  assert.deepEqual(rest, sent, "the server as sent");
  assert.match(String((pin as { address?: unknown })?.address), row.pin!, "pinned at the vetted address");
}

for (const row of rows) {
  test(`a message: ${row.name}`, async () => {
    const created = await post("/v1/sessions", { name: "s", config: { notify_on_finish: true } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.data!.session_id;
    const r = await post(`/v1/sessions/${id}/messages`, { content: "hello", mcp_servers: row.servers });
    if (row.refused) {
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(r.body.error ?? "", row.refused);
      assert.equal(published.length, 0, "nothing was published");
      assert.equal(await count("claw_pending_messages"), 0, "nothing was queued");
    } else {
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(published.length, 1, "the turn was dispatched");
      assertDispatchedAsVetted(published[0]?.mcp_servers, row);
    }
  });

  test(`a new session's first message: ${row.name}`, async () => {
    const r = await post("/v1/sessions", { name: "s", message: { content: "hello", mcp_servers: row.servers } });
    if (row.refused) {
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(r.body.error ?? "", row.refused);
      assert.ok((r.body.error ?? "").startsWith("message.mcp_servers"), "the error names the field it is about");
      assert.equal(await count("claw_sessions"), 0, "no session was created");
      assert.equal(published.length, 0, "nothing was published");
    } else {
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(published.length, 1, "the first turn was dispatched");
      assertDispatchedAsVetted(published[0]?.mcp_servers, row);
    }
  });
}

/** What the entries of MCP_SERVER_ALLOWED_HOSTS set above open, every name resolving to a private address. */
const opened: Array<[url: string, refused: "https_required" | "private_address" | "credentials_in_url" | null]> = [
  // `https://one.example.com`: https on the default port, however that is written, on any path.
  ["https://one.example.com/mcp", null],
  ["https://one.example.com:443/other?x=1", null],
  ["https://ONE.example.com/mcp", null],
  ["https://one.example.com:8443/mcp", "private_address"],
  ["https://one.example.com:80/mcp", "private_address"],
  ["http://one.example.com/mcp", "https_required"],
  ["http://one.example.com:443/mcp", "https_required"],
  ["https://one.example.com./mcp", "private_address"],
  ["https://a.one.example.com/mcp", "private_address"],
  ["https://one.example.com@two.example.com/mcp", "credentials_in_url"],
  // `URL.origin` of a blob: URL is the origin inside it.
  ["blob:https://one.example.com/mcp", "https_required"],
  // `HTTPS://Two.Example.com:8443/`: written in another case and with the slash a browser adds.
  ["https://two.example.com:8443/mcp", null],
  ["https://two.example.com/mcp", "private_address"],
  ["http://two.example.com:8443/mcp", "https_required"],
  // `http://three.example.com:8080`: plain http, and only there.
  ["http://three.example.com:8080/mcp", null],
  ["http://three.example.com/mcp", "https_required"],
  ["https://three.example.com:8080/mcp", "private_address"],
  // `https://four.example.com:443`: the default port, stated.
  ["https://four.example.com/mcp", null],
  ["https://four.example.com:444/mcp", "private_address"],
  // An IPv6 address and an international name, compared as the URL parser writes them.
  ["https://[fd00::8]:8443/mcp", null],
  ["https://[fd00::8]/mcp", "private_address"],
  ["https://xn--bcher-kva.example.com/mcp", null],
  ["https://xn--bcher-kva.example.com:8443/mcp", "private_address"],
  // A host name opens every port of the host, and http.
  ["https://plain.example.com/mcp", null],
  ["https://plain.example.com:8443/mcp", null],
  ["http://plain.example.com:8080/mcp", null],
  ["https://[fd00::7]:8443/mcp", null],
  // An entry that is neither opens nothing.
  ["https://bad.example.com/mcp", "private_address"],
  ["https://bad.example.com:8443/mcp", "private_address"],
  ["http://bad.example.com/mcp", "https_required"],
  ["https://other.example.com/mcp", "private_address"],
  ["https://[fd00::9]/mcp", "private_address"],
];

for (const [url, refused] of opened) {
  test(`the operator's list: ${url} is ${refused ?? "accepted"}`, async () => {
    const { vetRequestMcpServers } = await import("../src/sessions/request-mcp-servers.js");
    const vetted = await vetRequestMcpServers(server(url), async () => [{ address: "10.0.0.7", family: 4 }]);
    assert.equal(vetted.ok ? null : vetted.error, refused && `mcp_servers.probe.url refused: ${refused}`);
  });
}

test("an entry that is neither a host name nor an origin is reported for startup to log by its place in the list, not its text", async () => {
  const { envSettingProblems } = await import("../src/config.js");
  await import("../src/sessions/request-mcp-servers.js");
  // Ten entries that open something and an empty one come before them.
  const places = NEITHER.join(",").split(",").map((_, i) => 12 + i);
  assert.deepEqual(envSettingProblems().filter((p) => p.includes("MCP_SERVER_ALLOWED_HOSTS")), places.map((n) =>
    `MCP_SERVER_ALLOWED_HOSTS entry ${n} is not a host name or an origin (https://host or https://host:port); left out`));
});

test("a new session's config cannot carry the servers an Anthropic-compatible turn takes", async () => {
  const refused = await post("/v1/sessions", {
    name: "s", config: { primus_anthropic_compat: { primus_claw: { mcp_servers: server("https://93.184.215.14/mcp") } } },
  });
  assert.deepEqual([refused.status, refused.body.error], [400, "config.primus_anthropic_compat is server-managed"]);
  assert.equal(await count("claw_sessions"), 0, "no session is left behind");
});

// The config of a session made before that was refused.
for (const row of rows.filter((r) => r.servers && !Array.isArray(r.servers))) {
  test(`an Anthropic-compatible turn of a session that holds servers: ${row.name}`, async () => {
    const created = await post("/v1/sessions", { name: "s" });
    const id = created.body.data!.session_id;
    await db.query("UPDATE claw_sessions SET config = $2::jsonb WHERE session_id = $1",
      [id, JSON.stringify({ primus_anthropic_compat: { primus_claw: { mcp_servers: row.servers } } })]);
    const r = await post(`/anthropic/v1/sessions/${id}/events`, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
    if (row.refused) {
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(JSON.stringify(r.body), row.refused);
      assert.equal(published.length, 0, "nothing was published");
    } else {
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assertDispatchedAsVetted(published[0]?.mcp_servers, row);
    }
  });
}
