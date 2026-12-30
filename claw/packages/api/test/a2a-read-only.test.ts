// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A2A for a service in `CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS`, through the real authentication hook and the real A2A routes against
 * a real Postgres, with NATS replaced by this file's own exports (as in a2a-context-tasks.test.ts).
 *
 *   O1 a service that is also in `CLAW_A2A_IDENTITY_CLIENT_IDS` starts tasks that run on the read-only token, without a sandbox
 *   O2 off the A2A list, or without the context/task model, A2A is closed to it; off the read-only list it is a caller like any other
 *   O3 the other entries, methods and fields are refused, before anything is written
 *   O4 it works in the contexts it created: it continues and cancels those, and only reads the person's others
 *   O5 no read-only token: the task is refused and nothing is written
 *   O6 a task on the person's own key is sent as before
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test, { after, before, beforeEach, describe } from "node:test";

import Fastify, { type FastifyInstance } from "fastify";
import { StringCodec } from "nats";

import { FakeIdentity, activeAnswer, answerDelegation, signJwt, testKey } from "../../utils/test/identity-fake.js";
import { postgresSkipReason } from "./support/pg-cluster.js";
import { seedRun, startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const A2A_MODULE = new URL("../src/routes/a2a.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === A2A_MODULE && specifier === "../infra/nats.js") return { url: import.meta.url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

type Turn = Record<string, any>;
export const sc = StringCodec();
const executes: Turn[] = [];
const signals: string[] = [];
export const js = {
  async publish(subject: string, data: Uint8Array): Promise<void> {
    if (subject === "tasks.execute") executes.push(JSON.parse(sc.decode(data)) as Turn);
  },
};
export const nc = {
  publish(subject: string): void { signals.push(subject); },
  subscribe() {
    return { unsubscribe(): void { /* ends at once */ }, async *[Symbol.asyncIterator]() { /* no events */ } };
  },
};

const SERVICE = "svc-agent";
const CLAW = "svc-claw";
const es = testKey("ES256", "k-es");
const PERSON = { "x-api-key": "ak-alice" };
const SAFE = { type: "http", url: "https://127.0.0.1/mcp", token: "<SAFE_API_KEY>" };
const PRIVATE = "https://127.0.0.2/mcp";
const ASK = { tools_allowlist: ["mcp__safe__*"], mcp_servers: { safe: SAFE } };

describe("A2A for a read-only service", { skip: postgresSkipReason() }, () => {
  let harness: AdmissionCluster;
  let fake: FakeIdentity;
  let app: FastifyInstance;
  let seq = 0;

  before(async () => {
    fake = await FakeIdentity.start();
    fake.jwks = () => ({ body: { keys: [es.jwk] } });
    fake.introspect = (r) => ({
      body: r.form.get("token") === "ak-alice" ? activeAnswer({ sub: "u-alice", roles: ["default"], token_type: "api_key" }) : { active: false },
    });
    delete process.env.CLAW_DEPLOY_MODE;
    harness = await startAdmissionCluster({
      ADMIT_HARD_RUNS: "50", CLAW_A2A_CONTEXT_TASKS: "1", CLAW_A2A_PUSH_ENABLED: "1", MCP_SERVER_ALLOWED_HOSTS: "127.0.0.1",
      CLAW_AUTH_PROVIDER: "identity", LLM_KEY_SOURCE: "platformKey", APP_ENV: "production", CLAW_IDENTITY_TOKEN_AUTH_ENABLED: "true",
      IDENTITY_CLIENT_ENABLED: "true", IDENTITY_ISSUER_URL: fake.issuer, IDENTITY_CLIENT_ID: CLAW, IDENTITY_CLIENT_SECRET: "s3cret",
      IDENTITY_INTROSPECTION_URL: `${fake.issuer}/oauth/introspect`,
    });
    (await import("../src/auth/identity.js")).startIdentityClient({ info() {}, warn() {}, error() {} });
    // What a task that names no sandbox is given.
    await query("INSERT INTO resources (name, type, image, resource, owner_user_id, author) VALUES ('default', 'default', 'img:default', '{\"cpu\": 1}'::jsonb, 'u-admin', 'admin')");
    app = Fastify();
    await app.register((await import("@fastify/cookie")).default);
    app.addHook("preHandler", (await import("../src/auth/middleware.js")).authMiddleware);
    await (await import("../src/routes/a2a.js")).registerA2ARoutes(app);
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await harness?.stop();
    await fake?.close();
  });
  beforeEach(() => {
    executes.length = 0;
    signals.length = 0;
    answerDelegation(fake, es, { clientId: CLAW });
    Object.assign(process.env, {
      CLAW_A2A_CONTEXT_TASKS: "1", CLAW_A2A_IDENTITY_CLIENT_IDS: SERVICE,
      CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS: SERVICE, CLAW_IDENTITY_TOKEN_READ_ONLY_MCP_URLS: `${SAFE.url},${PRIVATE}`,
    });
  });

  const query = (sql: string, params: unknown[] = []) => harness.app.db.db.query(sql, params);
  const written = async () => (await query(
    "SELECT (SELECT count(*)::int FROM claw_sessions) AS s, (SELECT count(*)::int FROM claw_tasks) AS t, (SELECT count(*)::int FROM claw_session_events) AS e",
  )).rows[0];

  /** What the provider issues the service for Alice, new for each request. */
  function agent(): Record<string, string> {
    const now = Math.floor(Date.now() / 1000);
    return { authorization: `Bearer ${signJwt({ key: es, claims: {
      iss: fake.issuer, aud: "claw-api", sub: "u-alice", client_id: SERVICE, act: { sub: SERVICE }, scope: "claw.api", name: "Alice",
      jti: randomUUID(), iat: now, nbf: now - 1, exp: now + 300,
    } })}` };
  }
  async function rpc(method: string, params: unknown, headers = agent(), url = "/a2a") {
    const res = await app.inject({
      method: "POST", url, headers: { "a2a-version": "1.0", ...headers }, payload: { jsonrpc: "2.0", id: ++seq, method, params },
    });
    return { status: res.statusCode, body: res.body, json: (res.body.startsWith("{") ? JSON.parse(res.body) : null) as Turn | null };
  }
  const ask = (metadata: unknown = ASK, message: Turn = {}, configuration: Turn = {}) => ({
    message: { messageId: `m-${++seq}`, role: "ROLE_USER", parts: [{ text: "look" }], ...message },
    configuration: { returnImmediately: true, ...configuration }, metadata,
  });
  async function start(contextId?: string, headers = agent(), metadata: unknown = ASK): Promise<{ id: string; contextId: string }> {
    const r = await rpc("SendMessage", ask(metadata, contextId ? { contextId } : {}), headers);
    assert.ok(r.json?.result?.task, r.body);
    return r.json.result.task as { id: string; contextId: string };
  }
  const finish = (id: string) => query("UPDATE claw_tasks SET status = 'completed', completed_at = NOW() WHERE task_id = $1", [id]);

  test("O1 its task runs on the read-only token, with the message's servers and tools and no sandbox", async () => {
    for (const method of ["SendMessage", "SendStreamingMessage"]) {
      const r = await rpc(method, ask());
      assert.equal(r.status, 200, r.body);
      const turn = executes.at(-1)!;
      const claims = JSON.parse(Buffer.from(String(turn.platform_key).split(".")[1] ?? "", "base64url").toString("utf8")) as Turn;
      assert.deepEqual([claims.sub, claims.aud, claims.scope], ["u-alice", "primus-safe", "safe.read safe.llm"]);
      assert.equal(turn.llm_api_key, turn.platform_key, "model calls authenticate with the same token");
      assert.deepEqual([turn.sandbox_spec, turn.skip_platform_defaults, turn.sandbox_image, turn.resources], ["none", true, undefined, undefined]);
      assert.deepEqual(turn.tools_allowlist, ASK.tools_allowlist);
      assert.deepEqual(turn.mcp_servers, { safe: { ...SAFE, pinned_address: { address: "127.0.0.1", family: 4 } } });
      const row = (await query(
        "SELECT t.sandbox_spec, t.metadata->'a2a'->>'client_id' AS client, s.user_id, s.config FROM claw_tasks t JOIN claw_sessions s USING (session_id) WHERE s.session_id = $1",
        [turn.session_id],
      )).rows[0] as Turn;
      assert.deepEqual(row, { sandbox_spec: null, client: SERVICE, user_id: "u-alice", config: { read_only_service: SERVICE, memory: "off" } });
    }
    assert.equal(executes.length, 2);
  });

  test("O2 off the A2A list, or without the context/task model, A2A is closed to it", async () => {
    const before = await written();
    for (const [name, value] of [["CLAW_A2A_IDENTITY_CLIENT_IDS", undefined], ["CLAW_A2A_IDENTITY_CLIENT_IDS", "svc-other"], ["CLAW_A2A_CONTEXT_TASKS", "0"]] as const) {
      const was = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      const r = await rpc("SendMessage", ask());
      process.env[name] = was;
      assert.deepEqual([r.status, r.json?.error], [403, "read_only_service"], `${name}=${value}`);
    }
    assert.deepEqual([await written(), executes.length], [before, 0]);
  });

  test("O2 a service on the A2A list only is not a read-only service: its task is that of any other caller on the list", async () => {
    delete process.env.CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS;
    await start(undefined, agent(), {});
    const turn = executes.at(-1)!;
    assert.deepEqual([turn.platform_key, turn.sandbox_image, turn.sandbox_spec, turn.skip_platform_defaults, turn.tools_allowlist],
      ["", "img:default", undefined, undefined, undefined]);
  });

  test("O3 the other entries, methods and fields are refused, before anything is written", async () => {
    const own = await start();
    executes.length = 0;
    const before = await written();
    for (const url of ["/a2a/plugins/1", "/invoke", "/invoke/general"]) {
      const r = await rpc("SendMessage", ask(), agent(), url);
      assert.deepEqual([r.status, r.json?.error], [403, "read_only_service"], url);
    }
    const hook = { url: "https://hooks.example/a2a" };
    const servers = (over: Turn) => ({ ...ASK, mcp_servers: { safe: { ...SAFE, ...over } } });
    const refusals: Array<[string, unknown, number, string]> = [
      ["SendMessage", ask(ASK, { taskId: own.id, contextId: own.contextId, parts: [{ data: { decision: "allow" } }] }), 403, "read_only_service"],
      ["SendStreamingMessage", ask(ASK, { taskId: own.id }), 403, "read_only_service"],
      ["SendMessage", ask(ASK, {}, { taskPushNotificationConfig: hook }), 403, "read_only_service"],
      ["CreateTaskPushNotificationConfig", { taskId: own.id, ...hook }, 403, "read_only_service"],
      ["ListTaskPushNotificationConfigs", { taskId: own.id }, 403, "read_only_service"],
      ...[undefined, null, {}, { mcp_servers: ASK.mcp_servers }, { ...ASK, tools_allowlist: [] }, { ...ASK, tools_allowlist: ["mcp__safe__*", "bash"] }, { ...ASK, tools_allowlist: ["*"] }]
        .map((m): [string, unknown, number, string] => ["SendMessage", { ...ask(), metadata: m }, 200, "read_only_tools_required"]),
      ...["plugin_id", "sandbox_image", "resources", "topology", "workspace_id", "parent_session_id", "team_role"]
        .map((k): [string, unknown, number, string] => ["SendMessage", ask({ ...ASK, [k]: "x" }), 200, "read_only_field_not_available"]),
      ["SendMessage", ask(servers({ token: "ak-alice" })), 200, "read_only_server_credential"],
      ["SendStreamingMessage", ask(servers({ headers: { Authorization: "Bearer x" } })), 200, "read_only_server_credential"],
      ["SendMessage", ask(servers({ url: "https://elsewhere.example/mcp" })), 200, "read_only_server_not_allowed"],
      // On the operator's list, at an address no request may name.
      ["SendMessage", ask(servers({ url: PRIVATE })), 200, "read_only_server_not_allowed"],
    ];
    for (const [method, params, status, reason] of refusals) {
      const r = await rpc(method, params);
      assert.deepEqual([r.status, r.json?.error?.data?.[0]?.reason], [status, reason], `${method} ${JSON.stringify(params)}: ${r.body}`);
    }
    assert.deepEqual([await written(), executes.length, signals], [before, 0, []]);
  });

  test("O4 it continues and cancels the contexts it created, and only reads the person's others", async () => {
    const own = await start();
    await finish(own.id);
    const next = await start(own.contextId);
    assert.equal(next.contextId, own.contextId);
    const cancelled = await rpc("CancelTask", { id: next.id });
    assert.equal(cancelled.json?.result?.status?.state, "TASK_STATE_CANCELED", cancelled.body);

    const theirs = await start("ctx-person", PERSON, {});
    signals.length = 0;
    const cancel = await rpc("CancelTask", { id: theirs.id });
    assert.deepEqual([cancel.status, cancel.json?.error?.data?.[0]?.reason, signals], [403, "read_only_session_required", []]);
    assert.equal((await rpc("GetTask", { id: theirs.id })).json?.result?.status?.state, "TASK_STATE_SUBMITTED");
    await finish(theirs.id);
    executes.length = 0;
    const before = await written();
    for (const method of ["SendMessage", "SendStreamingMessage"]) {
      const r = await rpc(method, ask(ASK, { contextId: "ctx-person" }));
      assert.deepEqual([r.status, r.json?.error?.data?.[0]?.reason], [403, "read_only_session_required"], r.body);
    }
    assert.deepEqual([await written(), executes.length], [before, 0]);
    assert.equal((await rpc("CancelTask", { id: "no-such-task" })).json?.error?.message, "Task not found");
  });

  test("O4 a full fleet does not hide that a context is not the service's", async () => {
    const theirs = await start("ctx-full", PERSON, {});
    await finish(theirs.id);
    const seeds = Array.from({ length: 50 }, (_, i) => `full-${i}`);
    const q = await harness.connect();
    for (const id of seeds) await seedRun(q, { taskId: id, sessionId: id, status: "running" });
    const reasonOf = async (message: Turn) => {
      const r = await rpc("SendMessage", ask(ASK, message));
      return [r.status, r.json?.error?.data?.[0]?.reason];
    };
    try {
      assert.deepEqual(await reasonOf({}), [200, "admission_rejected"]);
      assert.deepEqual(await reasonOf({ contextId: "ctx-full" }), [403, "read_only_session_required"]);
    } finally { await query("DELETE FROM claw_tasks WHERE task_id = ANY($1)", [seeds]); }
  });

  test("O4 a messageId that the person's own message had starts the service's task, and its own repeat is that task", async () => {
    const send = async (messageId: string, headers = agent()) =>
      (await rpc("SendMessage", ask(ASK, { messageId }), headers)).json?.result?.task?.id as string;
    const theirs = await send("m-shared", PERSON);
    const own = await send("m-shared");
    assert.ok(theirs && own);
    assert.notEqual(own, theirs);
    assert.equal(executes.length, 2);
    assert.equal(await send("m-shared"), own);
    assert.equal(executes.length, 2, "a repeat runs nothing");
  });

  test("O5 without a read-only token its task is refused, and it still reads", async () => {
    const own = await start();
    executes.length = 0;
    const before = await written();
    fake.token = () => ({ status: 400, body: { error: "invalid_scope" } });
    const r = await rpc("SendMessage", ask());
    assert.deepEqual([r.status, r.json?.error?.data?.[0]?.reason], [403, "read_only_credential_required"], r.body);
    assert.deepEqual([await written(), executes.length], [before, 0]);
    assert.equal((await rpc("GetTask", { id: own.id })).json?.result?.id, own.id);
  });

  test("O6 a task on the person's own key is sent as before", async () => {
    await start(undefined, PERSON, { mcp_servers: ASK.mcp_servers });
    const turn = executes.at(-1)!;
    assert.deepEqual([turn.platform_key, turn.sandbox_image, turn.sandbox_spec, turn.skip_platform_defaults, turn.mcp_servers, turn.tools_allowlist],
      ["ak-alice", "img:default", undefined, undefined, undefined, undefined]);
    assert.deepEqual((await query("SELECT config FROM claw_sessions WHERE session_id = $1", [turn.session_id])).rows[0].config, {});
  });
});
