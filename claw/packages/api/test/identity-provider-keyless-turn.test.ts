// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A chat service's turn for a person, through the real authentication hook and the real session routes under
 * CLAW_AUTH_PROVIDER=identity: the service's delegated token (`sub` the person, `act` and `client_id` the service) is all a service that
 * holds no key of the person's can send, and the identity service gives a platform key only to a browser session or to the key itself,
 * so the token's caller has none. Such a turn was accepted, ran in Brain with no key and ended with the gateway's "token not present".
 *
 *   I1 the token alone: the first message of a session and a later message are refused, and nothing is created, published or queued
 *   I2 the same token with the person's own key beside it runs the turn on that key
 *   I3 a token of the same client that is not delegated (no `act`: no service acts for the person) is judged as it always was
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import type { FastifyInstance } from "fastify";

import { FakeIdentity, activeAnswer, signJwt, testKey } from "../../utils/test/identity-fake.js";

const SERVICE = "svc-chat";
const nowSec = () => Math.floor(Date.now() / 1000);
const es = testKey("ES256", "k-es");
const log = { info() {}, warn() {}, error() {} };

// Before anything reads the configuration, which is read when its module loads.
delete process.env.CLAW_DEPLOY_MODE;
Object.assign(process.env, {
  CLAW_AUTH_PROVIDER: "identity", LLM_KEY_SOURCE: "platformKey", APP_ENV: "production",
  CLAW_IDENTITY_TOKEN_AUTH_ENABLED: "true",
  CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS: SERVICE,
  CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS: SERVICE,
});

type Mod<T> = T extends Promise<infer U> ? U : never;
let h: Mod<ReturnType<typeof import("./scenario-harness.js").startHarness>>;
let db: typeof import("../src/infra/db.js").db;
let fake: FakeIdentity;
let app: FastifyInstance;
let base = "";
let published: Record<string, unknown>[] = [];
let originalConnect: unknown;
let pristinePorts: Record<string, unknown> = {};

before(async () => {
  fake = await FakeIdentity.start();
  fake.jwks = () => ({ body: { keys: [es.jwk] } });
  // The person's own key is an API key of theirs; nothing else is introspected on this path.
  fake.introspect = (r) => ({
    body: r.form.get("token") === "ak-alice" ? activeAnswer({ sub: "u-alice", roles: ["default"], token_type: "api_key" }) : { active: false },
  });
  Object.assign(process.env, {
    IDENTITY_CLIENT_ENABLED: "true", IDENTITY_ISSUER_URL: fake.issuer, IDENTITY_CLIENT_ID: "svc-claw", IDENTITY_CLIENT_SECRET: "s3cret",
    IDENTITY_INTROSPECTION_URL: `${fake.issuer}/oauth/introspect`,
    IDENTITY_INTROSPECTION_CACHE_SECONDS: "0", IDENTITY_INTROSPECTION_NEGATIVE_CACHE_SECONDS: "0", IDENTITY_STALE_IF_ERROR_SECONDS: "0",
  });
  (await import("../src/auth/identity.js")).startIdentityClient(log);

  const harness = await import("./scenario-harness.js");
  h = await harness.startHarness();
  db = (await import("../src/infra/db.js")).db;
  const { sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
  pristinePorts = { ...sessionDispatchPorts };
  originalConnect = db.pool.connect;
  db.pool.connect = (async () => ({ query: (text: string, params?: unknown[]) => db.query(text, params), release: () => {} })) as unknown as typeof db.pool.connect;
  const { closedDoorbellBarrier } = await import("./doorbell-barrier-stub.js");
  (globalThis as unknown as { __closed: unknown }).__closed = closedDoorbellBarrier;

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
  await fake?.close();
});

/** What the provider issues a service that acts for `sub`. */
function token(sub: string, delegated = true): string {
  return signJwt({
    key: es,
    claims: {
      iss: fake.issuer, aud: "claw-api", sub, client_id: SERVICE, scope: "openid claw.api", name: sub, jti: randomUUID(),
      iat: nowSec(), nbf: nowSec() - 1, exp: nowSec() + 300, ...(delegated ? { act: { sub: SERVICE } } : {}),
    },
  });
}

type Res = { status: number; body: any };
async function post(headers: Record<string, string>, url: string, payload: unknown): Promise<Res> {
  const r = await fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const tokenOnly = () => ({ authorization: `Bearer ${token("u-alice")}` });
const withKey = () => ({ ...tokenOnly(), "x-api-key": "ak-alice" });
const count = async (table: string): Promise<number> => Number((await h.sql(`SELECT count(*)::int AS n FROM ${table}`))[0]?.n);

test("I1 the token alone: the first message of a session and a later message are refused, and nothing is created, published or queued", async () => {
  const first = await post(tokenOnly(), "/v1/sessions", { name: "chat", message: { content: "hi" } });
  assert.deepEqual([first.status, first.body.error], [403, "platform_key_required"], JSON.stringify(first.body));
  assert.equal(await count("claw_sessions"), 0);

  // A session of the person's own, made without a message (it starts no turn), then a message on the token alone.
  const made = await post(tokenOnly(), "/v1/sessions", { name: "chat" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.data.session_id as string;
  const later = await post(tokenOnly(), `/v1/sessions/${id}/messages`, { content: "hi" });
  assert.deepEqual([later.status, later.body.error], [403, "platform_key_required"], JSON.stringify(later.body));
  assert.equal(published.length, 0);
  assert.equal(await count("claw_session_events"), 0);
  assert.equal(await count("claw_pending_messages"), 0);
});

test("I2 the same token with the person's own key beside it runs the turn on that key", async () => {
  const r = await post(withKey(), "/v1/sessions", { name: "chat", message: { content: "hi" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(published.length, 1);
  assert.equal(published[0]?.platform_key, "ak-alice");
  assert.equal(published[0]?.llm_api_key, "ak-alice", "under LLM_KEY_SOURCE=platformKey the platform key is the model key");
  const id = r.body.data.session_id as string;
  await h.sql("UPDATE claw_sessions SET agent_status = 'idle', agent_gate_message_id = NULL WHERE session_id = $1", [id]);
  const next = await post(withKey(), `/v1/sessions/${id}/messages`, { content: "go on" });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(published.length, 2);
});

test("I3 a token of the same client that is not delegated is not refused: no service is acting for the person", async () => {
  const r = await post({ authorization: `Bearer ${token("u-alice", false)}` }, "/v1/sessions", { name: "chat", message: { content: "hi" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(published.length, 1);
  assert.equal(published[0]?.platform_key, "");
});
