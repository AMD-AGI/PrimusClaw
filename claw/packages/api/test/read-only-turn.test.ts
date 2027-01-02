// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A turn of a service in `CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS`, through the real authentication hook and the real session routes
 * under CLAW_AUTH_PROVIDER=identity: the service's delegated token is exchanged for one that only reads and calls models at SaFE, and
 * the turn runs on that token.
 *
 *   R1 the turn carries the read-only token as its only credential, no sandbox and no platform defaults, and what its request carries
 *   R2 an `x-api-key` beside the token is not read, whatever other list names the service
 *   R3 no read-only token, or one that can do more or less: the turn is refused and nothing is written; a provider that is down is a 503
 *   R4 a message to a running session waits on the token it was sent with (what becomes of it then is in steer.test.ts)
 *   R5 the token does not replace the key stored on a session, and a turn on a person's key keeps its sandbox and defaults
 *   R6 only the named service: another one, and a token that is not delegated, are judged as before
 *   R7 a turn that Brain claims from its stored row has the same limits, though the person's stored variables are read at the claim
 *   R8 the service creates sessions, sends turns to those it created, stops them and reads; every other route and field is refused
 *   R10 what the service's turns write does not reach how the person's own turns run: their model key, memory and saved skills
 *   R11 the owner's servers are not put in the place of the request's
 *   R9 a deployment whose model calls do not run on the platform key is told so, and nothing is exchanged
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import type { FastifyInstance } from "fastify";

import { FakeIdentity, activeAnswer, answerDelegation, signJwt, testKey, type DelegationRequest } from "../../utils/test/identity-fake.js";

const { TRIGGER_MCP_SERVER: TRIGGERS } = await import("@claw/protocol");
const SERVICE = "svc-agent";
const CLAW = "svc-claw";
const nowSec = () => Math.floor(Date.now() / 1000);
const es = testKey("ES256", "k-es");
const log = { info() {}, warn() {}, error() {} };

// Before anything reads the configuration, which is read when its module loads.
delete process.env.CLAW_DEPLOY_MODE;
Object.assign(process.env, {
  CLAW_AUTH_PROVIDER: "identity", LLM_KEY_SOURCE: "platformKey", APP_ENV: "production", TASK_DISPATCH_STAGE_TIMEOUT_MS: "500",
  CLAW_IDENTITY_TOKEN_AUTH_ENABLED: "true", MCP_SERVER_ALLOWED_HOSTS: "127.0.0.1",
  CLAW_SKILL_AUTO_EVOLUTION_ENABLED: "true", CLAW_USER_SKILLS_ENABLED: "true", APP_RUNS_ENABLED: "true", CLAW_TRIGGER_TOOLS_ENABLED: "true", CLAW_TRIGGER_TOOLS_TOKEN_KEY: "k".repeat(40),
});

type Mod<T> = T extends Promise<infer U> ? U : never;
type Turn = Record<string, any>;
let h: Mod<ReturnType<typeof import("./scenario-harness.js").startHarness>>;
let db: typeof import("../src/infra/db.js").db;
let fake: FakeIdentity;
let app: FastifyInstance;
let base = "";
let published: Turn[] = [];
let exchanged: DelegationRequest[] = [];
let originalConnect: unknown;
let pristinePorts: Record<string, unknown> = {};

before(async () => {
  fake = await FakeIdentity.start();
  fake.jwks = () => ({ body: { keys: [es.jwk] } });
  fake.introspect = (r) => ({
    body: r.form.get("token") === "ak-alice" ? activeAnswer({ sub: "u-alice", roles: ["default"], token_type: "api_key" }) : { active: false },
  });
  Object.assign(process.env, {
    IDENTITY_CLIENT_ENABLED: "true", IDENTITY_ISSUER_URL: fake.issuer, IDENTITY_CLIENT_ID: CLAW, IDENTITY_CLIENT_SECRET: "s3cret",
    IDENTITY_INTROSPECTION_URL: `${fake.issuer}/oauth/introspect`,
    IDENTITY_INTROSPECTION_CACHE_SECONDS: "0", IDENTITY_INTROSPECTION_NEGATIVE_CACHE_SECONDS: "0", IDENTITY_STALE_IF_ERROR_SECONDS: "0",
  });
  (await import("../src/auth/identity.js")).startIdentityClient(log);

  h = await (await import("./scenario-harness.js")).startHarness();
  for (const column of [
    "plugin_id INTEGER", "tool_ids JSONB DEFAULT '[]'::jsonb", "workspace_id TEXT", "platform_key TEXT", "llm_api_key TEXT",
    "credentials_blob TEXT", "image TEXT", "resources JSONB", "timeout INTEGER", "topology JSONB", "tools_allowlist JSONB",
    "bind_attempts INTEGER NOT NULL DEFAULT 0", "user_env JSONB DEFAULT '{}'::jsonb", "session_env JSONB DEFAULT '{}'::jsonb",
  ]) await h.sql(`ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS ${column}`);
  db = (await import("../src/infra/db.js")).db;
  pristinePorts = { ...(await import("../src/sessions/dispatch.js")).sessionDispatchPorts };
  originalConnect = db.pool.connect;
  db.pool.connect = (async () => ({ query: (text: string, params?: unknown[]) => db.query(text, params), release: () => {} })) as unknown as typeof db.pool.connect;

  const Fastify = (await import("fastify")).default;
  const { authMiddleware } = await import("../src/auth/middleware.js");
  const { registerSessionRoutes } = await import("../src/routes/sessions.js");
  app = Fastify();
  await app.register((await import("@fastify/cookie")).default);
  app.addHook("preHandler", authMiddleware);
  await registerSessionRoutes(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await h.reset();
  process.env.CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS = SERVICE;
  process.env.CLAW_IDENTITY_TOKEN_READ_ONLY_MCP_URLS = "https://other.example/mcp, https://127.0.0.1/mcp";
  delete process.env.CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS;
  delete process.env.CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS;
  exchanged = answerDelegation(fake, es, { clientId: CLAW });
  published = [];
  const { encryptUserEnvValue } = await import("../src/crypto/user-env.js");
  await h.sql("INSERT INTO claw_user_env_vars (user_id, key_name, key_value_enc) VALUES ('u-alice', 'GITHUB_TOKEN', $1)", [encryptUserEnvValue(STORED)]);
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  const { closedDoorbellBarrier } = await import("./doorbell-barrier-stub.js");
  Object.assign(sessionDispatchPorts, pristinePorts);
  sessionDispatchPorts.doorbellDispatch = closedDoorbellBarrier;
  sessionDispatchPorts.publishSse = () => {};
  sessionDispatchPorts.publishTask = async (_subject: string, payload: string) => published.push(JSON.parse(payload) as Turn);
});

after(async () => {
  Object.assign((await import("../src/sessions/dispatch.js")).sessionDispatchPorts, pristinePorts);
  if (originalConnect) db.pool.connect = originalConnect as typeof db.pool.connect;
  await app?.close();
  await h?.close();
  await fake?.close();
});

/** What the provider issues a service that acts for Alice. */
function token(over: Record<string, unknown> = {}): string {
  const claims: Record<string, unknown> = {
    iss: fake.issuer, aud: "claw-api", sub: "u-alice", client_id: SERVICE, act: { sub: SERVICE }, scope: "claw.api", name: "Alice",
    jti: randomUUID(), iat: nowSec(), nbf: nowSec() - 1, exp: nowSec() + 300, ...over,
  };
  for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
  return signJwt({ key: es, claims });
}

async function post(headers: Record<string, string>, url: string, payload: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
/** A variable Alice keeps for her sandboxes. */
const STORED = "ghp_stored_by_alice";
const PERSON = { "x-api-key": "ak-alice" };
const hi = { content: "hi" };
const claimsOf = (t: string) => JSON.parse(Buffer.from(t.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
const count = async (table: string): Promise<number> => Number((await h.sql(`SELECT count(*)::int AS n FROM ${table}`))[0]?.n);
const configOf = async (id: string) => (await h.sql("SELECT config FROM claw_sessions WHERE session_id = $1", [id]))[0]?.config as Turn;

/** The turn runs on the read-only token and on nothing else of the person. */
function assertReadOnly(turn: Turn): void {
  const claims = claimsOf(turn.platform_key as string);
  assert.deepEqual([claims.sub, claims.aud, claims.scope, claims.act], ["u-alice", "primus-safe", "safe.read safe.llm", { sub: CLAW, act: { sub: SERVICE } }]);
  assert.equal(turn.llm_api_key, turn.platform_key, "model calls authenticate with the same token");
  assert.deepEqual([turn.sandbox_spec, turn.skip_platform_defaults, turn.decision_wait_ms], ["none", true, 0]);
  for (const field of ["sandbox_image", "resources", "user_env"]) assert.equal(turn[field], undefined, field);
  assert.equal(turn.mcp_servers?.[TRIGGERS], undefined, "no tools that schedule runs as the person");
  for (const secret of ["ak-alice", STORED]) assert.ok(!JSON.stringify(turn).includes(secret), `${secret} is in the turn`);
}

const ASK = {
  ...hi, tools_allowlist: ["mcp__safe__*"],
  mcp_servers: { safe: { type: "http", url: "https://127.0.0.1/mcp", token: "<SAFE_API_KEY>" } },
};
const MARK = "read_only_service";

/** A session the service creates for Alice, as an agent does before its first turn. */
async function agentSession(headers = bearer(token())): Promise<string> {
  const made = await post(headers, "/v1/sessions", { name: "post", system_prompt: "Read only." });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return made.body.data.session_id as string;
}
const send = (id: string, body: unknown = ASK, headers: Record<string, string> = bearer(token())) => post(headers, `/v1/sessions/${id}/messages`, body);
const idle = (id: string) => h.sql("UPDATE claw_sessions SET agent_status = 'idle', agent_gate_message_id = NULL WHERE session_id = $1", [id]);

test("R1 the turn runs on the read-only token, without a sandbox or platform defaults, with what its request carries", async () => {
  const sent = token();
  const id = await agentSession(bearer(sent));
  const r = await send(id, ASK, bearer(sent));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(published.length, 1);
  assertReadOnly(published[0]!);
  assert.deepEqual(published[0]!.tools_allowlist, ["mcp__safe__*"]);
  assert.equal(published[0]!.mcp_servers.safe.token, "<SAFE_API_KEY>");
  assert.deepEqual(exchanged.map((e) => [e.subjectToken, e.audience, e.scope]), [[sent, "primus-safe", "safe.read safe.llm"]], "one exchange for the token's requests");
  assert.equal((await configOf(id))[MARK], SERVICE);
});

test("R2 an x-api-key beside the token is not read, whatever other list names the service", async () => {
  process.env.CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS = SERVICE;
  process.env.CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS = SERVICE;
  const r = await send(await agentSession(), ASK, { ...bearer(token()), ...PERSON });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assertReadOnly(published[0]!);
});

test("R3 without the read-only token the turn is refused and nothing is written", async () => {
  const id = await agentSession();
  const signed = signJwt({ key: es, claims: { iss: fake.issuer, aud: "primus-safe", sub: "u-alice", exp: nowSec() + 300 } });
  const granted = (scope?: string, access_token = signed) => () => ({ body: { access_token, token_type: "Bearer", expires_in: 300, ...(scope === undefined ? {} : { scope }) } });
  const answers: Array<[string, () => { status?: number; body: Record<string, unknown> }]> = [
    ["the provider refuses", () => ({ status: 400, body: { error: "invalid_scope" } })],
    ["a wider scope is granted", granted("safe.read safe.llm safe.api")],
    ["only a part is granted", granted("safe.read")],
    ["the granted scope is not stated", granted()],
    ["what is issued is an API key", granted("safe.read safe.llm", "ak-alice")],
  ];
  for (const [name, answer] of answers) {
    fake.token = answer as typeof fake.token;
    const r = await send(id);
    assert.deepEqual([r.status, r.body.error], [403, "read_only_credential_required"], `${name}: ${JSON.stringify(r.body)}`);
  }
  fake.token = (() => ({ status: 503, body: {} })) as typeof fake.token;
  assert.equal((await send(id)).status, 503);
  assert.deepEqual([published.length, await count("claw_session_events")], [0, 0]);
});

test("R4 a message to a running session waits on its own token, and a stop can drop it", async () => {
  const id = await agentSession();
  const steer = { ...ASK, messageType: "steer" };
  assert.equal((await send(id, steer)).status, 200);
  assertReadOnly(published[0]!);
  assert.equal(published[0]!.steerable, "read_only");
  for (const body of [ASK, steer]) {
    const r = await send(id, body);
    assert.deepEqual([r.status, r.body.queued, typeof r.body.message_id], [200, true, "string"], JSON.stringify(r.body));
  }
  const ends = await h.sql("SELECT credential_expires_at > NOW() AND credential_expires_at <= NOW() + INTERVAL '15 minutes' AS recorded FROM claw_pending_messages");
  assert.deepEqual(ends, [{ recorded: true }, { recorded: true }]);
  const rows = await h.sql("SELECT steer, read_only, mcp_servers, user_env FROM claw_pending_messages ORDER BY id");
  const { mcp_servers } = published[0]!;
  assert.deepEqual(rows, [false, true].map((steer) => ({ steer, read_only: true, mcp_servers, user_env: {} })), "as the first turn has them");
  assert.equal(published.length, 1);
  for (const [stop, left] of [[{ messageType: "interrupt" }, 2], [{ messageType: "interrupt", drop_queued: true }, 1]] as const) {
    await send(id, stop);
    assert.equal(await count("claw_pending_messages"), left);
  }
});

test("R4 a steer message names its tools like every other message of the service", async () => {
  const r = await send(await agentSession(), { ...hi, messageType: "steer" });
  assert.deepEqual([r.status, r.body.error, published.length], [400, "read_only_tools_required", 0]);
});

test("R4 a turn that would wait for a free slot is refused, and the session is free again", async () => {
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  const { openDoorbellBarrier } = await import("./doorbell-barrier-stub.js");
  sessionDispatchPorts.doorbellDispatch = openDoorbellBarrier;
  const { decideFromUsage } = await import("../src/tasks/admission.js");
  const usage = { runRoots: 1, executingRoots: 1, sandboxes: 0, executingSandboxes: 0, gpuNodes: 0, executingGpuNodes: 0 };
  const limits = { softRuns: 1, hardRuns: 9, softSandboxes: 0, hardSandboxes: 0, softGpuNodes: 0, hardGpuNodes: 0, treeMaxNodes: 0, treeMaxDepth: 0 };
  // The decision alone, on a fleet that is past its soft ceiling of runs.
  sessionDispatchPorts.admit = async (ask) => decideFromUsage(usage, ask, 0, limits);
  const id = await agentSession();
  const r = await send(id);
  assert.deepEqual([r.status, r.body.error, r.body.reason], [429, "admission_rejected", "runs_soft_limit"], JSON.stringify(r.body));
  const [row] = await h.sql("SELECT agent_status FROM claw_sessions WHERE session_id = $1", [id]);
  assert.deepEqual([row?.agent_status, await count("claw_session_events"), await count("claw_tasks")], ["idle", 0, 0]);
});

test("R5 the token does not replace a stored key, and a turn on a person's key is not limited", async () => {
  const id = await agentSession();
  assert.equal((await send(id, hi, PERSON)).status, 200, "Alice writes in the session herself");
  const own = published[0]!;
  assert.deepEqual([own.platform_key, own.sandbox_spec, own.skip_platform_defaults, own.decision_wait_ms], ["ak-alice", undefined, undefined, undefined]);
  assert.deepEqual([own.user_env, Boolean(own.mcp_servers?.[TRIGGERS])], [{ GITHUB_TOKEN: STORED }, true]);
  const stored = await configOf(id);
  await idle(id);
  assert.equal((await send(id)).status, 200);
  assertReadOnly(published[1]!);
  assert.deepEqual(await configOf(id), stored);
});

test("R6 another service, and a token that is not delegated, are judged as before", async () => {
  for (const over of [{ client_id: "svc-other", act: { sub: "svc-other" } }, { client_id: "SVC-AGENT" }, { client_id: undefined }, { act: undefined }, { act: {} }, { act: { sub: " " } }]) {
    const r = await post(bearer(token(over)), "/v1/sessions", { name: "post", message: hi });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const turn = published.at(-1)!;
    assert.deepEqual([turn.platform_key, turn.sandbox_spec, turn.skip_platform_defaults], ["", undefined, undefined], JSON.stringify(over));
    assert.equal((await configOf(r.body.data.session_id as string))[MARK], undefined);
  }
  assert.equal(exchanged.length, 0);
});

test("R7 a turn that Brain claims from its stored row has the same limits", async (t) => {
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  const { openDoorbellBarrier } = await import("./doorbell-barrier-stub.js");
  const { seedRun } = await import("./scenario-harness.js");
  const { claimRunById } = await import("../src/tasks/run-claim.js");
  const { MarketplaceDb } = await import("../src/infra/db.js");
  const resourceFirstByType = MarketplaceDb.resourceFirstByType;
  t.after(() => { MarketplaceDb.resourceFirstByType = resourceFirstByType; });
  MarketplaceDb.resourceFirstByType = (async () => ({ image: "img:default", resource: { cpu: "1" } })) as unknown as typeof resourceFirstByType;
  let opened: Turn = {};
  sessionDispatchPorts.doorbellDispatch = openDoorbellBarrier;
  sessionDispatchPorts.admit = async () => ({ kind: "admit" });
  sessionDispatchPorts.openChatRun = (async (args: Turn) => {
    opened = args;
    return { taskId: "run-1" };
  }) as unknown as typeof sessionDispatchPorts.openChatRun;
  const claim = async (id: string, body: unknown, headers: Record<string, string>): Promise<Turn> => {
    const r = await send(id, body, headers);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await h.sql("DELETE FROM claw_tasks WHERE task_id = 'run-1'");
    await seedRun(h, "run-1", id, { spec: opened.spec, prompt: "hi" });
    await h.sql("UPDATE claw_tasks SET input = $1::jsonb WHERE task_id = 'run-1'", [JSON.stringify(opened.spec)]);
    const claimed = await claimRunById("run-1", "brain-1");
    assert.ok(typeof claimed === "object" && "request" in claimed, JSON.stringify(claimed));
    return (claimed as { request: Turn }).request;
  };
  assertReadOnly(await claim(await agentSession(), ASK, bearer(token())));
  assert.equal(opened.sandboxImage, undefined, "the run is not counted as one that holds a sandbox");
  const own = await claim(await agentSession(), hi, PERSON);
  assert.deepEqual([own.platform_key, own.user_env, Boolean(own.mcp_servers?.[TRIGGERS])], ["ak-alice", { GITHUB_TOKEN: STORED }, true]);
  assert.deepEqual([own.sandbox_image, opened.sandboxImage], ["img:default", "img:default"]);
});

test("R8 every other route, session and field is refused, before anything is written", async () => {
  const id = await agentSession();
  const own = (await post(PERSON, "/v1/sessions", { name: "own" })).body.data.session_id as string;
  const forged = await post(PERSON, "/v1/sessions", { name: "own", config: { [MARK]: SERVICE } });
  assert.equal(forged.status, 400, "the mark is not the caller's to set");
  const ask = (over: Record<string, unknown>) => ({ ...ASK, ...over });
  const refusals: Array<[string, unknown, number, string]> = [
    [`/v1/sessions/${own}/messages`, ASK, 403, "read_only_session_required"],
    [`/v1/sessions/${own}/messages`, { messageType: "interrupt" }, 403, "read_only_session_required"],
    [`/v1/sessions/${id}/messages`, { messageType: "decision", decision: "approve" }, 403, "read_only_service"],
    [`/v1/sessions/${id}/messages`, ask({ plugin_id: 1 }), 400, "read_only_field_not_available"],
    [`/v1/sessions/${id}/messages`, ask({ image: "img:1" }), 400, "read_only_field_not_available"],
    [`/v1/sessions/${id}/messages`, hi, 400, "read_only_tools_required"],
    [`/v1/sessions/${id}/messages`, ask({ tools_allowlist: [] }), 400, "read_only_tools_required"],
    [`/v1/sessions/${id}/messages`, ask({ tools_allowlist: ["mcp__safe__*", "bash"] }), 400, "read_only_tools_required"],
    [`/v1/sessions/${id}/messages`, ask({ tools_allowlist: ["mcp__*"] }), 400, "read_only_tools_required"],
    [`/v1/sessions/${id}/messages`, ask({ mcp_servers: { safe: { ...ASK.mcp_servers.safe, token: "ak-alice" } } }), 400, "read_only_server_credential"],
    [`/v1/sessions/${id}/messages`, ask({ mcp_servers: { safe: { ...ASK.mcp_servers.safe, headers: { Authorization: "Bearer ak-alice" } } } }), 400, "read_only_server_credential"],
    [`/v1/sessions/${id}/messages`, ask({ mcp_servers: { safe: { ...ASK.mcp_servers.safe, api_key: "ak-alice" } } }), 400, "read_only_server_credential"],
    ...["https://elsewhere.example/mcp", "https://127.0.0.1/mcp?token=<SAFE_API_KEY>", "https://127.0.0.1/mcp/<SAFE_API_KEY>", "https://u:p@127.0.0.1/mcp", undefined].map(
      (url): [string, unknown, number, string] => [`/v1/sessions/${id}/messages`, ask({ mcp_servers: { safe: { ...ASK.mcp_servers.safe, url } } }), 400, "read_only_server_not_allowed"]),
    ...["<SAFE_API_KEY>", "stdio"].map((type): [string, unknown, number, string] => [
      `/v1/sessions/${id}/messages`, ask({ mcp_servers: { safe: { ...ASK.mcp_servers.safe, type } } }), 400, "read_only_server_credential"]),
    [`/v1/sessions/${id}/messages`, ask({ mcp_servers: { safe: null } }), 400, "read_only_server_credential"],
    ["/v1/sessions", { name: "post", message: hi }, 400, "read_only_field_not_available"],
    ["/v1/sessions", { name: "post", config: { repo: {} } }, 400, "read_only_field_not_available"],
    [`/v1/sessions/${id}/sandbox`, {}, 403, "read_only_service"],
    [`/anthropic/v1/sessions/${id}/events`, {}, 403, ""],
    ["/v1/tasks", {}, 403, "read_only_service"],
  ];
  for (const [url, body, status, error] of refusals) {
    const r = await post(bearer(token()), url, body);
    assert.equal(r.status, status, `${url} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
    if (error) assert.equal(r.body.error, error, url);
  }
  assert.deepEqual([published.length, await count("claw_session_events"), await count("claw_sessions")], [0, 0, 2]);
  delete process.env.CLAW_IDENTITY_TOKEN_READ_ONLY_MCP_URLS;
  assert.equal((await send(id)).body.error, "read_only_server_not_allowed", "no server is allowed by default");
  // This app serves the first of the reads only: the others are let through to a 404.
  for (const [url, status] of [[`/v1/sessions/${id}`, 200], [`/v1/chat/sessions/${id}/messages`, 404], ["/v1/runs/r-1", 404], ["/v1/me", 403]] as const) {
    assert.equal((await fetch(`${base}${url}`, { headers: bearer(token()) })).status, status, url);
  }
});

test("R10 the service's turns do not change how the person's own turns run", async () => {
  const { getCachedUserLlmKey } = await import("../src/llm/client.js");
  const { userSkillsServe } = await import("../src/sessions/user-skills.js");
  const consumer = await import("../src/events/consumer.js");
  const own = (await post(PERSON, "/v1/sessions", { name: "own" })).body.data.session_id as string;
  const id = await agentSession();
  assert.equal(getCachedUserLlmKey("u-alice")?.virtualKey, "ak-alice", "the person's key stays the one of their background tasks");
  assert.deepEqual([(await configOf(id)).memory, (await configOf(own)).memory], ["off", undefined]);
  assert.deepEqual([await userSkillsServe(id, "u-alice"), await userSkillsServe(own, "u-alice")], [false, true]);

  const learned: string[] = [];
  const ports = { ...consumer.completionPorts };
  const tombstone = { ...consumer.tombstoneReader };
  Object.assign(consumer.completionPorts, {
    maybeSummarize: async (sid: string) => { learned.push(`summary ${sid}`); }, recordSkillFeedback: async () => {}, checkProbationGraduation: async () => {}, maybeAutoDraft: async () => "",
    maybeRecordTaskPattern: async (sid: string) => { learned.push(`pattern ${sid}`); },
    enqueueEvolutionJob: async (sid: string) => { learned.push(`evolution ${sid}`); },
  });
  Object.assign(consumer.tombstoneReader, { has: async () => false });
  try {
    for (const [seq, sid] of [id, own].entries()) {
      await consumer.consumeEventDelivery({
        subject: `events.${sid}`, seq: seq + 1, ack: () => {}, nak: () => { throw new Error("nak"); },
        data: new TextEncoder().encode(JSON.stringify({
          type: "exec_complete", session_id: sid, user_id: "u-alice", message_id: `m-${seq}`, prompt: "x", final_text: "done",
          failed: false, error_count: 0, skills_used: {},
        })),
      } as never);
    }
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    Object.assign(consumer.completionPorts, ports);
    Object.assign(consumer.tombstoneReader, tombstone);
  }
  assert.deepEqual(learned.sort(), [`evolution ${own}`, `pattern ${own}`, `summary ${own}`]);
});

test("R11 the owner's servers are not put in the place of the request's", async () => {
  const { applyAppMcpToTask } = await import("../src/sessions/app-mcp.js");
  const id = await agentSession();
  assert.equal((await send(id)).status, 200);
  const mcp_servers = { github: { type: "http", url: "https://127.0.0.1/mcp", token: "<SAFE_API_KEY>" } };
  const task = { platform_key: published[0]!.platform_key, mcp_servers };
  const before = h.statements.length;
  await applyAppMcpToTask(task, id);
  assert.deepEqual(task.mcp_servers, mcp_servers);
  assert.equal(h.statements.length, before, "nothing of the owner is looked up for it");
});

test("R9 a token that is nearly over is replaced, or the turn is a 503", async () => {
  const { readOnlyCredentialOf } = await import("../src/auth/read-only-credential.js");
  const { IdentityUnavailableError } = await import("@claw/utils");
  const issued = (accessToken: string, seconds: number) => ({ accessToken, tokenType: "Bearer", scope: "safe.read safe.llm", expiresAt: Date.now() + seconds * 1000 });
  for (const [answer, status] of [[async () => issued("new.token.x", 300), "keys"], [async () => { throw new IdentityUnavailableError("exchange", "timeout"); }, "unavailable"]] as const) {
    const forced: unknown[] = [];
    const got = await readOnlyCredentialOf({
      exchange: async (req) => { forced.push(req.forceRefresh); return req.forceRefresh ? answer() : issued("old.token.x", 5); },
    }, "t", "primus-safe", "platformKey");
    assert.deepEqual([got.status, forced], [status, [undefined, true]]);
    if (got.status === "keys") assert.equal(got.platformKey, "new.token.x");
  }
});

test("R9 model calls that do not run on the platform key are a configuration error", async () => {
  const { readOnlyCredentialOf } = await import("../src/auth/read-only-credential.js");
  let asked = 0;
  const identity = { exchange: async () => { asked += 1; throw new Error("unexpected"); } };
  assert.equal((await readOnlyCredentialOf(identity, "t", "primus-safe", "virtualKey")).status, "misconfigured");
  assert.equal(asked, 0);
});
