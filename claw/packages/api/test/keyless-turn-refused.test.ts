// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A caller that was verified without a platform key (the delegated identity token of a service the operator named to run turns on
 * people's keys, which brought no `x-api-key`; under `CLAW_AUTH_PROVIDER=identity` nothing else finds the key) is refused a turn at
 * the door, not accepted and left to fail in Brain with SaFE's own "token not present" 401 (`keylessTurnRefusal`).
 *
 *   K1 a first message on `POST /v1/sessions` is refused with 403 platform_key_required: no session row, nothing published
 *   K2 `POST /v1/sessions/:id/messages` is refused the same way: no UserMessage, no queue row, the session still idle
 *   K3 a message that would queue behind a running turn is refused too: nothing is queued under an empty key
 *   K4 a request that starts no turn (a session created without a message) is not refused
 *   K5 the same session takes the same user's message once they bring a key: the refusal left nothing behind
 *   K6 a keyless caller of a service that is not named for keys, a named client's token that is not delegated, and one with no
 *      delegation, run as they always did
 */
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";

process.env.CLAW_DEPLOY_MODE = "safe";
process.env.CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS = "svc-test";

const { db } = await import("../src/infra/db.js");
const { registerSessionRoutes } = await import("../src/routes/sessions.js");
const { startHarness, seedSession } = await import("./scenario-harness.js");
const { closedDoorbellBarrier } = await import("./doorbell-barrier-stub.js");
type UserInfo = import("../src/auth/models.js").UserInfo;
type Harness = import("./scenario-harness.js").Harness;

const KEYED: UserInfo = { userId: "u-1", userName: "u-1", roles: ["default"], platformKey: "pk", virtualKey: "" };
const KEYLESS: UserInfo = {
  userId: "u-1", userName: "u-1", roles: ["default"], platformKey: "", virtualKey: "",
  delegation: { clientId: "svc-test", actorSub: "svc-test" },
};

let h: Harness;
let pristinePorts: Record<string, unknown> | null = null;
let originalConnect: typeof db.pool.connect;
let published: Record<string, unknown>[] = [];

before(async () => {
  h = await startHarness();
  for (const column of [
    "plugin_id INTEGER", "tool_ids JSONB DEFAULT '[]'::jsonb", "workspace_id TEXT",
    "platform_key TEXT", "llm_api_key TEXT", "credentials_blob TEXT", "image TEXT",
    "resources JSONB", "timeout INTEGER", "topology JSONB", "tools_allowlist JSONB",
    "user_env JSONB DEFAULT '{}'::jsonb", "session_env JSONB DEFAULT '{}'::jsonb",
  ]) {
    await h.sql(`ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS ${column}`);
  }
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  pristinePorts = { ...sessionDispatchPorts };
  originalConnect = db.pool.connect;
  // The message route takes the gate in a transaction on its own connection.
  db.pool.connect = (async () => ({
    query: (text: string, params?: unknown[]) => db.query(text, params),
    release: () => {},
  })) as unknown as typeof db.pool.connect;
});

beforeEach(async () => {
  await h.reset();
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  Object.assign(sessionDispatchPorts, pristinePorts);
  published = [];
  sessionDispatchPorts.doorbellDispatch = closedDoorbellBarrier;
  sessionDispatchPorts.publishSse = () => {};
  sessionDispatchPorts.publishTask = async (_subject: string, payload: string) => {
    published.push(JSON.parse(payload) as Record<string, unknown>);
    return published.length;
  };
});

after(async () => {
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  if (pristinePorts) Object.assign(sessionDispatchPorts, pristinePorts);
  db.pool.connect = originalConnect;
  await h?.close();
});

/** An app whose caller is whoever `who.user` is when the request comes in. */
async function withApp(fn: (app: FastifyInstance, who: { user: UserInfo }) => Promise<void>): Promise<void> {
  const who = { user: KEYLESS };
  const app = Fastify();
  app.addHook("preHandler", async (req) => {
    (req as unknown as { user: UserInfo }).user = who.user;
  });
  await registerSessionRoutes(app);
  await app.ready();
  try {
    await fn(app, who);
  } finally {
    await app.close();
  }
}

const count = async (table: string): Promise<number> => Number((await h.sql(`SELECT count(*) AS n FROM ${table}`))[0].n);

test("K1 a first message on POST /v1/sessions is refused: no session, nothing published", async () => {
  await withApp(async (app) => {
    const res = await app.inject({
      method: "POST", url: "/v1/sessions", payload: { name: "s", message: { content: "hi" } },
    });
    assert.equal(res.statusCode, 403, res.body);
    const body = res.json() as { ok: boolean; error: string; message: string };
    assert.equal(body.ok, false);
    assert.equal(body.error, "platform_key_required");
    assert.match(body.message, /x-api-key/);
    assert.equal(await count("claw_sessions"), 0);
    assert.equal(published.length, 0);
  });
});

test("K2 POST /v1/sessions/:id/messages is refused: no UserMessage, no queue row, the session stays idle", async () => {
  await withApp(async (app, who) => {
    who.user = KEYED;
    const created = await app.inject({ method: "POST", url: "/v1/sessions", payload: { name: "s" } });
    assert.equal(created.statusCode, 200, created.body);
    const sid = (created.json() as { data: { session_id: string } }).data.session_id;
    who.user = KEYLESS;
    const res = await app.inject({ method: "POST", url: `/v1/sessions/${sid}/messages`, payload: { content: "hi" } });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal((res.json() as { error: string }).error, "platform_key_required");
    assert.equal(published.length, 0);
    assert.equal(await count("claw_session_events"), 0);
    assert.equal(await count("claw_pending_messages"), 0);
    const [row] = await h.sql("SELECT agent_status FROM claw_sessions WHERE session_id = $1", [sid]);
    assert.equal(row.agent_status, "idle");
  });
});

test("K3 a message that would queue behind a running turn is refused: nothing is queued under an empty key", async () => {
  await seedSession(h, "busy-1", { userId: "u-1", agentStatus: "running", gateOwner: "claw-1" });
  await withApp(async (app) => {
    const res = await app.inject({ method: "POST", url: "/v1/sessions/busy-1/messages", payload: { content: "next" } });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(await count("claw_pending_messages"), 0);
    assert.equal(published.length, 0);
  });
});

test("K4 a session created without a message starts no turn and is not refused", async () => {
  await withApp(async (app) => {
    const res = await app.inject({ method: "POST", url: "/v1/sessions", payload: { name: "s" } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await count("claw_sessions"), 1);
    assert.equal(published.length, 0);
  });
});

test("K5 the same session takes the same user's message once they bring a key", async () => {
  await withApp(async (app, who) => {
    who.user = KEYED;
    const created = await app.inject({ method: "POST", url: "/v1/sessions", payload: { name: "s" } });
    const sid = (created.json() as { data: { session_id: string } }).data.session_id;
    who.user = KEYLESS;
    const refused = await app.inject({ method: "POST", url: `/v1/sessions/${sid}/messages`, payload: { content: "hi" } });
    assert.equal(refused.statusCode, 403, refused.body);
    who.user = KEYED;
    const taken = await app.inject({ method: "POST", url: `/v1/sessions/${sid}/messages`, payload: { content: "hi" } });
    assert.equal(taken.statusCode, 200, taken.body);
    assert.equal(published.length, 1);
    assert.equal(published[0].platform_key, "pk");
  });
});

test("K6 a keyless caller of a service that is not named for keys, a named client's token that is not delegated, and one with no delegation, are not refused", async () => {
  for (const caller of [
    { ...KEYLESS, delegation: { clientId: "svc-answers-only", actorSub: "svc-answers-only" } },
    { ...KEYLESS, delegation: { clientId: "svc-test" } },
    { ...KEYLESS, delegation: undefined },
  ] as UserInfo[]) {
    await h.reset();
    published = [];
    await withApp(async (app, who) => {
      who.user = caller;
      const res = await app.inject({
        method: "POST", url: "/v1/sessions", payload: { name: "s", message: { content: "hi" } },
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(published.length, 1);
      assert.equal(published[0].platform_key, "");
    });
  }
});
