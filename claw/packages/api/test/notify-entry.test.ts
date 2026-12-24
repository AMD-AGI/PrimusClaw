// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The notification entry over real HTTP: the real authentication hook, the real routes, a real Postgres built by `initDb`
 * with the entry on, a stand-in identity provider on a socket (the identity client's own fake, so discovery and the key set
 * travel the real client), and the real outbox driven by a receiver that answers as a chat app does.
 *
 * Each way a caller can be wrong is refused for its own reason; each recipient has a state from the first answer; the limits
 * refuse what they count and nothing else; and a `dedupe_key` answers its first notice. Skipped without DATABASE_URL, and a
 * skip is not a pass.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach, describe } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";
import { FakeIdentity, signJwt, testKey } from "../../utils/test/identity-fake.js";
import type { OutboundRequest, Transport, TransportAnswer } from "../src/notifications/transport.js";

const skip = postgresSkipReason();
const nowSec = () => Math.floor(Date.now() / 1000);
const pub = async () => [{ address: "93.184.216.34", family: 4 }];
const CALLERS = JSON.stringify([
  { client_id: "notify-svc", sources: ["pulse", "dispatron"] },
  { client_id: "other-svc", sources: ["pulse"] },
]);

describe("the notification entry", { skip }, () => {
  let h: AdmissionCluster;
  let fake: FakeIdentity;
  let app: FastifyInstance;
  let base = "";
  let outbox: typeof import("../src/notifications/outbox.js");
  let notices: typeof import("../src/notifications/service-notices.js");
  let crypto: typeof import("../src/crypto/user-env.js");
  const key = testKey("ES256", "k1");
  const q = (text: string, params: unknown[] = []) => h.app.db.db.query(text, params);

  /** The receiver: records each request and answers with `answer`. */
  const sent: OutboundRequest[] = [];
  let answer: number | TransportAnswer = 200;
  const transport: Transport = async (req) => { sent.push(req); return answer; };
  const deliver = () => outbox.deliverDue({ transport, resolve: pub, allowedHosts: new Set() });

  function mint(over: Record<string, unknown> = {}, header?: Record<string, unknown>): string {
    const claims: Record<string, unknown> = {
      iss: fake.issuer, aud: "claw-api", sub: "notify-svc", client_id: "notify-svc", scope: "claw.notify",
      jti: randomUUID(), iat: nowSec(), nbf: nowSec() - 1, exp: nowSec() + 300, ...over,
    };
    for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
    return signJwt({ key, claims, ...(header ? { header } : {}) });
  }
  const as = (token: string) => ({ authorization: `Bearer ${token}` });

  type Res = { status: number; body: any; headers: Headers };
  async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Res> {
    const r = await fetch(base + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  }
  const post = (body: unknown, token = mint()) => call("POST", "/v1/notifications", as(token), body);
  const read = (id: string, token = mint()) => call("GET", `/v1/notifications/${id}`, as(token));
  const notice = (over: Record<string, unknown> = {}) => ({
    source: "pulse", event_type: "upstream_ci_result", recipients: ["u1"], title: "CI failed on #672", body: "2 jobs failed",
    fields: [{ key: "repo", value: "o/r" }], links: [{ label: "Open", url: "https://ci.example.com/run/1" }], ...over,
  });
  const stateOf = (res: Res) => Object.fromEntries((res.body.data.recipients as any[]).map((r) => [r.user_id, r.reason ? `${r.state}/${r.reason}` : r.state]));

  async function subscribe(owner: string, opts: { types?: string[]; enabled?: boolean } = {}): Promise<string> {
    const id = outbox.newSubscriptionId();
    await q(
      `INSERT INTO claw_notification_subscriptions (subscription_id, owner_user_id, url, secret_enc, event_types, enabled)
       VALUES ($1, $2, 'https://hooks.example.com/claw', $3, $4::text[], $5)`,
      [id, owner, crypto.encryptUserEnvValue(`secret-${owner}`), opts.types ?? ["service.notice"], opts.enabled ?? true],
    );
    return id;
  }

  before(async () => {
    fake = await FakeIdentity.start();
    fake.jwks = () => ({ body: { keys: [key.jwk] } });
    h = await startAdmissionCluster({
      CLAW_NOTIFICATIONS_ENABLED: "true", CLAW_NOTIFY_ENTRY_ENABLED: "true", CLAW_NOTIFY_CALLERS: CALLERS,
      IDENTITY_CLIENT_ENABLED: "true", IDENTITY_ISSUER_URL: fake.issuer, IDENTITY_CLIENT_ID: "svc-claw", IDENTITY_CLIENT_SECRET: "s3cret",
    });
    crypto = await import("../src/crypto/user-env.js");
    outbox = await import("../src/notifications/outbox.js");
    notices = await import("../src/notifications/service-notices.js");
    (await import("../src/auth/identity.js")).startIdentityClient({ info() {}, warn() {}, error() {} });
    notices.registerServiceNoticeDeliveryHook();
    // The test delivers with its own receiver (`deliver`): no kick may claim a row first with the real transport.
    notices.serviceNoticePorts.kickDelivery = async () => {};
    const { authMiddleware } = await import("../src/auth/middleware.js");
    app = Fastify();
    await app.register((await import("@fastify/cookie")).default);
    app.addHook("preHandler", authMiddleware);
    await (await import("../src/routes/notifications.js")).registerNotificationEntryRoutes(app);
    await (await import("../src/routes/notification-subscriptions.js")).registerNotificationSubscriptionRoutes(app);
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await app?.close();
    await h?.stop();
    await fake?.close();
  });
  beforeEach(async () => {
    sent.length = 0;
    answer = 200;
    process.env.CLAW_NOTIFY_CALLERS = CALLERS;
    for (const k of ["CLAW_NOTIFY_CALLS_PER_MINUTE", "CLAW_NOTIFY_RECIPIENT_PER_SOURCE_PER_HOUR", "CLAW_NOTIFY_RECIPIENT_PER_HOUR"]) delete process.env[k];
    await q("DELETE FROM claw_notification_outbox");
    await q("DELETE FROM claw_notification_subscriptions");
    await q("DELETE FROM claw_service_notice_recipients");
    await q("DELETE FROM claw_service_notices");
  });

  describe("who may call", () => {
    test("a service's own token for the API with claw.notify is taken; each other token is refused for its own reason", async () => {
      assert.equal((await post(notice())).status, 201);
      const cases: Array<[string, Res, number, string]> = [
        ["no credential", await call("POST", "/v1/notifications", {}, notice()), 401, "authentication_required"],
        ["a user's API key", await call("POST", "/v1/notifications", { authorization: "Bearer ak-u1" }, notice()), 401, "authentication_required"],
        ["a connector's token", await post(notice(), mint({ sub: "u1", client_id: undefined, scope: "claw.connector" })), 403, "insufficient_scope"],
        ["another scope", await post(notice(), mint({ scope: "claw.api" })), 403, "insufficient_scope"],
        ["a delegated token", await post(notice(), mint({ act: { sub: "notify-svc" }, sub: "u1" })), 403, "not_a_service_token"],
        ["a person's token from the same client", await post(notice(), mint({ sub: "u1" })), 403, "not_a_service_token"],
        ["an unlisted client", await post(notice(), mint({ sub: "rogue", client_id: "rogue" })), 403, "caller_not_allowed"],
        ["another audience", await post(notice(), mint({ aud: "pulse-mcp" })), 401, "invalid_token"],
        ["an expired token", await post(notice(), mint({ exp: nowSec() - 120, iat: nowSec() - 600, nbf: nowSec() - 600 })), 401, "invalid_token"],
        ["a token that is not an access token", await post(notice(), mint({}, { typ: "JWT" })), 401, "invalid_token"],
        ["a token with a person's group", await post(notice(), mint({ gid: "g-1" })), 403, "not_a_service_token"],
        ["a token with a business line", await post(notice(), mint({ bid: "b-1" })), 403, "not_a_service_token"],
      ];
      for (const [name, res, status, error] of cases) {
        assert.equal(res.status, status, name);
        assert.equal(res.body.error, error, name);
      }
      assert.equal(Number((await q("SELECT COUNT(*) AS n FROM claw_service_notices")).rows[0].n), 1, "no refused call wrote a notice");
    });

    test("with introspection on, the provider's word decides, and a provider that cannot answer is a 503", async () => {
      process.env.CLAW_IDENTITY_TOKEN_INTROSPECT = "true";
      const before = fake.introspect;
      try {
        const cases: Array<[string, () => { status?: number; body: unknown }, number, string | undefined]> = [
          ["an active client token", () => ({ body: { active: true, sub: "notify-svc", token_type: "client_token" } }), 201, undefined],
          ["a token the provider no longer knows", () => ({ body: { active: false } }), 401, "invalid_token"],
          ["a token of another subject", () => ({ body: { active: true, sub: "u1", token_type: "client_token" } }), 401, "invalid_token"],
          ["a token that is not a client's", () => ({ body: { active: true, sub: "notify-svc", token_type: "access_token" } }), 403, "not_a_service_token"],
          ["a provider that is down", () => ({ status: 503, body: { error: "unavailable" } }), 503, "authentication_service_unavailable"],
        ];
        for (const [name, reply, status, error] of cases) {
          fake.introspect = reply;
          const res = await post(notice({ dedupe_key: randomUUID() }));
          assert.equal(res.status, status, name);
          if (error !== undefined) assert.equal(res.body.error, error, name);
        }
      } finally {
        fake.introspect = before;
        delete process.env.CLAW_IDENTITY_TOKEN_INTROSPECT;
      }
    });

    test("with introspection on, one token reused is asked again on each call: no cached or stale answer passes", async () => {
      process.env.CLAW_IDENTITY_TOKEN_INTROSPECT = "true";
      const before = fake.introspect;
      const token = mint();
      try {
        fake.introspect = () => ({ body: { active: true, sub: "notify-svc", token_type: "client_token" } });
        assert.equal((await post(notice(), token)).status, 201, "active");
        fake.introspect = () => ({ body: { active: false } });
        const inactive = await post(notice(), token);
        assert.equal(inactive.status, 401, "disabled since the last call");
        assert.equal(inactive.body.error, "invalid_token");
        fake.introspect = () => ({ body: { active: true, sub: "notify-svc", token_type: "client_token" } });
        assert.equal((await post(notice(), token)).status, 201, "active again");
        fake.introspect = () => ({ status: 503, body: { error: "unavailable" } });
        const down = await post(notice(), token);
        assert.equal(down.status, 503, "a provider that is down is not answered from the cache");
        assert.equal(down.body.error, "authentication_service_unavailable");
      } finally {
        fake.introspect = before;
        delete process.env.CLAW_IDENTITY_TOKEN_INTROSPECT;
      }
    });

    test("a caller list that cannot be read admits nobody", async () => {
      process.env.CLAW_NOTIFY_CALLERS = "[{\"client_id\": \"notify-svc\"}]";
      const res = await post(notice());
      assert.equal(res.status, 403);
      assert.equal(res.body.error, "caller_not_allowed");
    });

    test("the caller's token is not a user's credential on any other route", async () => {
      const res = await call("GET", "/v1/notification-subscriptions", as(mint()));
      assert.notEqual(res.status, 200);
      assert.notEqual(res.body?.ok, true);
      const release = await call("POST", "/v1/notifications/x/recipients/me/state", as(mint()), { state: "delivered" });
      assert.notEqual(release.status, 200, "a service cannot report for a person");
      assert.notEqual(release.body?.ok, true);
    });

    test("a source the caller is not listed for is refused, and writes nothing", async () => {
      const res = await post(notice({ source: "dispatron" }), mint({ sub: "other-svc", client_id: "other-svc" }));
      assert.equal(res.status, 403);
      assert.equal(res.body.error, "source_not_allowed");
      assert.equal(Number((await q("SELECT COUNT(*) AS n FROM claw_service_notices")).rows[0].n), 0);
    });
  });

  describe("what a notice may carry", () => {
    test("an unknown field, a plain-http link and a link with credentials are refused whole", async () => {
      const unknown = await post({ ...notice(), card: { type: "AdaptiveCard" } });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.message, "unknown field: card");
      const plain = await post(notice({ links: [{ label: "Open", url: "http://ci.example.com/run/1" }] }));
      assert.equal(plain.status, 400);
      assert.deepEqual([plain.body.error, plain.body.message], ["link_refused", "links[0]: https_required"]);
      const creds = await post(notice({ links: [{ label: "Open", url: "https://me:pw@ci.example.com/" }] }));
      assert.deepEqual([creds.body.error, creds.body.message], ["link_refused", "links[0]: credentials_in_url"]);
      const long = await post(notice({ title: "x".repeat(301) }));
      assert.equal(long.status, 400);
      assert.equal(long.body.error, "invalid_notice");
    });

    test("a link to a private address is taken: Claw never fetches a link, so its host is not resolved", async () => {
      const res = await post(notice({ links: [{ label: "Pulse", url: "https://10.1.2.3/pulse/runs/1" }, { label: "Board", url: "https://board.internal.example/issues/13" }] }));
      assert.equal(res.status, 201);
      const stored = (await q("SELECT content FROM claw_service_notices")).rows[0].content;
      assert.deepEqual(stored.links.map((l: { url: string }) => l.url), ["https://10.1.2.3/pulse/runs/1", "https://board.internal.example/issues/13"]);
    });
  });

  describe("each recipient's state", () => {
    test("from the first answer: a person with no subscription for the type is unreachable at once, and is never queued", async () => {
      await subscribe("u1");
      await subscribe("u-off", { enabled: false });
      await subscribe("u-old", { types: ["run.completed", "run.failed"] });
      const res = await post(notice({ recipients: ["u1", "u-none", "u-off", "u-old", "u1"] }));
      assert.equal(res.status, 201);
      assert.match(res.body.data.id, /^ntc_[0-9a-f]{32}$/);
      assert.deepEqual(stateOf(res), {
        u1: "pending", "u-none": "unreachable/no_subscription", "u-off": "unreachable/subscription_disabled", "u-old": "unreachable/no_subscription",
      });
      const rows = (await q("SELECT payload FROM claw_notification_outbox")).rows;
      assert.equal(rows.length, 1);
      assert.deepEqual(Object.keys(rows[0].payload).sort(), [
        "body", "event_id", "event_type", "fields", "links", "notification_id", "occurred_at", "source", "title", "type", "user_id",
      ]);
      assert.equal(rows[0].payload.type, "service.notice");
      assert.equal(rows[0].payload.user_id, "u1");
    });

    test("what the chat app answers is recorded: held is not final, muted, delivered, and no chat at all", async () => {
      for (const u of ["u-held", "u-muted", "u-plain", "u-dropped", "u-gone"]) await subscribe(u);
      const id = (await post(notice({ recipients: ["u-held", "u-muted", "u-plain", "u-dropped", "u-gone"] }))).body.data.id;
      const answers: Record<string, number | TransportAnswer> = {
        "u-held": { code: 200, status: "held" }, "u-muted": { code: 200, status: "muted" }, "u-plain": 200,
        "u-dropped": { code: 200, status: "dropped" }, "u-gone": { code: 410, status: "dropped" },
      };
      const byUser: Transport = async (req) => { sent.push(req); return answers[JSON.parse(req.body).user_id]!; };
      await outbox.deliverDue({ transport: byUser, resolve: pub, allowedHosts: new Set() });
      assert.equal(sent.length, 5);
      assert.ok(sent.every((r) => r.readStatus === true), "a notice asks the receiver what it did");
      assert.deepEqual(stateOf(await read(id)), {
        "u-held": "held", "u-muted": "muted", "u-plain": "delivered", "u-dropped": "unreachable/no_chat", "u-gone": "unreachable/no_chat",
      });
    });

    test("a person who blocked the app reads unreachable/blocked: one try, never delivered, and the next notice gets its own", async () => {
      await subscribe("u1");
      const { registry } = await import("../src/infra/metrics.js");
      const count = async (outcome: string) =>
        (await registry.getSingleMetric("claw_notification_delivery_total")!.get()).values.find((v) => v.labels.outcome === outcome)!.value;
      const before = { delivered: await count("delivered"), gone: await count("dropped_gone") };
      const id = (await post(notice())).body.data.id;
      answer = { code: 410, status: "blocked" };
      assert.deepEqual(await deliver(), { delivered: 0, failed: 1 });
      assert.deepEqual(stateOf(await read(id)), { u1: "unreachable/blocked" });
      assert.deepEqual([await count("delivered") - before.delivered, await count("dropped_gone") - before.gone], [0, 1]);
      await q("UPDATE claw_notification_outbox SET next_attempt_at = NOW() - interval '1 second'");
      await deliver();
      assert.equal(sent.length, 1, "not sent again");
      const next = (await post(notice())).body.data.id;
      answer = { code: 200, status: "delivered" };
      await deliver();
      assert.deepEqual(stateOf(await read(next)), { u1: "delivered" });
    });

    test("a held notice is not final: a later copy the app delivers moves it on to delivered", async () => {
      const sub = await subscribe("u1");
      const id = (await post(notice())).body.data.id;
      answer = { code: 200, status: "held" };
      await deliver();
      assert.deepEqual(stateOf(await read(id)), { u1: "held" });
      const eventId = notices.noticeEventId(id, "u1");
      await q("UPDATE claw_notification_outbox SET delivered_at = NULL, next_attempt_at = NOW() - interval '1 second' WHERE event_id = $1 AND subscription_id = $2", [eventId, sub]);
      answer = { code: 200, status: "delivered" };
      await deliver();
      assert.deepEqual(stateOf(await read(id)), { u1: "delivered" });
    });

    test("a copy the app already took keeps what the first one recorded", async () => {
      await subscribe("u1");
      const id = (await post(notice())).body.data.id;
      await q("UPDATE claw_service_notice_recipients SET state = 'muted' WHERE notice_id = $1", [id]);
      answer = { code: 200, status: "duplicate" };
      await deliver();
      assert.deepEqual(stateOf(await read(id)), { u1: "muted" });
    });

    test("an event the outbox gave up on reads as failed, with why", async () => {
      await subscribe("u1");
      await subscribe("u2");
      const id = (await post(notice({ recipients: ["u1", "u2"] }))).body.data.id;
      await q("UPDATE claw_notification_outbox SET dropped_at = NOW(), last_status = 'http_500' WHERE payload->>'user_id' = 'u1'");
      await q("UPDATE claw_notification_outbox SET dropped_at = NOW(), quarantined_at = NOW(), last_status = 'http_422' WHERE payload->>'user_id' = 'u2'");
      assert.deepEqual(stateOf(await read(id)), { u1: "failed/expired", u2: "failed/quarantined" });
    });

    test("another event type is not asked what the receiver did", async () => {
      const sub = await subscribe("u1", { types: ["assistant.say"] });
      await outbox.enqueue("e-say", [{ subscription_id: sub }], {
        type: "assistant.say", event_id: "e-say", occurred_at: new Date().toISOString(), user_id: "u1", text: "hello",
      });
      await deliver();
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.readStatus, undefined);
    });
  });

  describe("the limits", () => {
    test("the call limit counts calls, not recipients: 100 people in one call is one call; over it, 429 and nothing written", async () => {
      process.env.CLAW_NOTIFY_CALLS_PER_MINUTE = "2";
      const many = Array.from({ length: 100 }, (_, i) => `u${i}`);
      assert.equal((await post(notice({ recipients: many }))).status, 201);
      assert.equal((await post(notice())).status, 201);
      const third = await post(notice());
      assert.equal(third.status, 429);
      assert.equal(third.body.error, "rate_limited");
      assert.ok(Number(third.headers.get("retry-after")) >= 1);
      assert.equal(Number((await q("SELECT COUNT(*) AS n FROM claw_service_notices")).rows[0].n), 2);
      // Per source: another source of the same caller has its own count.
      assert.equal((await post(notice({ source: "dispatron" }))).status, 201);
    });

    test("a person over their own limit is rate_limited alone, and the call is accepted for the others", async () => {
      for (const u of ["u1", "u2"]) await subscribe(u);
      process.env.CLAW_NOTIFY_RECIPIENT_PER_SOURCE_PER_HOUR = "1";
      process.env.CLAW_NOTIFY_RECIPIENT_PER_HOUR = "10";
      await post(notice({ recipients: ["u1"] }));
      const second = await post(notice({ recipients: ["u1", "u2"] }));
      assert.equal(second.status, 201);
      assert.deepEqual(stateOf(second), { u1: "rate_limited/per_source", u2: "pending" });
      process.env.CLAW_NOTIFY_RECIPIENT_PER_SOURCE_PER_HOUR = "10";
      process.env.CLAW_NOTIFY_RECIPIENT_PER_HOUR = "2";
      await post(notice({ source: "dispatron", recipients: ["u2"] }));
      const third = await post(notice({ source: "dispatron", recipients: ["u1", "u2"] }));
      // u1: one notice in the hour (the rate-limited one is not counted); u2: two, one from each source.
      assert.deepEqual(stateOf(third), { u1: "pending", u2: "rate_limited/all_sources" });
      const queued = (await q("SELECT payload->>'user_id' AS u FROM claw_notification_outbox ORDER BY id")).rows.map((r) => r.u);
      assert.deepEqual(queued, ["u1", "u2", "u2", "u1"]);
    });
  });

  describe("dedupe_key", () => {
    test("a repeat answers the first notice and sends nothing again, even when it names fewer people or another time", async () => {
      for (const u of ["u1", "u2"]) await subscribe(u);
      const first = await post(notice({ recipients: ["u1", "u2"], dedupe_key: "upstream-pr:672#9" }));
      assert.equal(first.status, 201);
      const again = await post(notice({ recipients: ["u1"], dedupe_key: "upstream-pr:672#9", occurred_at: "2026-12-01T00:00:00Z" }));
      assert.equal(again.status, 200);
      assert.equal(again.body.data.id, first.body.data.id);
      assert.deepEqual(stateOf(again), { u1: "pending", u2: "pending" });
      assert.equal(Number((await q("SELECT COUNT(*) AS n FROM claw_notification_outbox")).rows[0].n), 2);
    });

    test("a repeat that says something else about the notice is a conflict, and writes nothing", async () => {
      await post(notice({ dedupe_key: "k1" }));
      for (const change of [{ title: "CI passed" }, { body: "" }, { fields: [] }, { links: [] }, { event_type: "upstream_pr_state" }]) {
        const res = await post(notice({ dedupe_key: "k1", ...change }));
        assert.equal(res.status, 409, JSON.stringify(change));
        assert.equal(res.body.error, "dedupe_key_conflict");
      }
      assert.equal(Number((await q("SELECT COUNT(*) AS n FROM claw_service_notices")).rows[0].n), 1);
    });

    test("the key is scoped to the caller and source, and is free again once its notice is past its lifetime", async () => {
      const first = (await post(notice({ dedupe_key: "k1" }))).body.data.id;
      const otherSource = await post(notice({ source: "dispatron", dedupe_key: "k1" }));
      const otherCaller = await post(notice({ dedupe_key: "k1" }), mint({ sub: "other-svc", client_id: "other-svc" }));
      assert.deepEqual([otherSource.status, otherCaller.status], [201, 201]);
      assert.notEqual(otherSource.body.data.id, first);
      await q("UPDATE claw_service_notices SET expires_at = NOW() - interval '1 second' WHERE notice_id = $1", [first]);
      assert.equal((await read(first)).status, 404, "a notice past its lifetime is not read");
      assert.equal(await notices.sweepExpiredNotices(), 1);
      assert.equal(Number((await q("SELECT COUNT(*) AS n FROM claw_service_notice_recipients WHERE notice_id = $1", [first])).rows[0].n), 0);
      const reused = await post(notice({ dedupe_key: "k1", title: "another notice" }));
      assert.equal(reused.status, 201);
    });
  });

  describe("a held notice the chat app sent later", () => {
    let person: FastifyInstance;
    let personBase = "";
    before(async () => {
      // The person's own credential is the global hook's to check (a user's API key); here it is given, as that hook sets it.
      person = Fastify();
      person.addHook("preHandler", async (req) => {
        const who = req.headers["x-test-user"];
        if (typeof who === "string") (req as unknown as { user: unknown }).user = { userId: who };
      });
      await (await import("../src/routes/notifications.js")).registerNotificationEntryRoutes(person);
      await person.listen({ port: 0, host: "127.0.0.1" });
      personBase = `http://127.0.0.1:${(person.server.address() as AddressInfo).port}`;
    });
    after(async () => { await person?.close(); });
    const report = async (id: string, who: string | null, body: unknown) => {
      const r = await fetch(`${personBase}/v1/notifications/${id}/recipients/me/state`, {
        method: "POST", headers: { "content-type": "application/json", ...(who ? { "x-test-user": who } : {}) }, body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };

    test("the person's app moves held on to delivered or muted, a repeat is done, and nothing else moves", async () => {
      for (const u of ["u1", "u2"]) await subscribe(u);
      const id = (await post(notice({ recipients: ["u1", "u2"] }))).body.data.id;
      answer = { code: 200, status: "held" };
      await deliver();
      assert.deepEqual(stateOf(await read(id)), { u1: "held", u2: "held" });
      assert.deepEqual(await report(id, "u1", { state: "delivered" }), { status: 200, body: { ok: true, data: { state: "delivered" } } });
      assert.equal((await report(id, "u1", { state: "delivered" })).status, 200, "a repeat of the same report is done");
      assert.equal((await report(id, "u2", { state: "muted" })).status, 200);
      assert.deepEqual(stateOf(await read(id)), { u1: "delivered", u2: "muted" });
      const moved = await report(id, "u1", { state: "muted" });
      assert.deepEqual([moved.status, moved.body.error], [409, "not_held"], "only held moves on");
      assert.equal((await report(id, "u3", { state: "delivered" })).status, 404, "not a recipient");
      assert.equal((await report("nope", "u1", { state: "delivered" })).status, 404);
      for (const bad of [{ state: "held" }, { state: "failed" }, { state: "delivered", extra: 1 }, []]) {
        assert.equal((await report(id, "u1", bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await report(id, null, { state: "delivered" })).status, 403, "the person's own credential only");
    });

    test("a held notice the app could not send because it is blocked reads unreachable/blocked, and a repeat is done", async () => {
      await subscribe("u1");
      const id = (await post(notice())).body.data.id;
      answer = { code: 200, status: "held" };
      await deliver();
      assert.deepEqual(await report(id, "u1", { state: "blocked" }), { status: 200, body: { ok: true, data: { state: "blocked" } } });
      assert.deepEqual(stateOf(await read(id)), { u1: "unreachable/blocked" });
      assert.equal((await report(id, "u1", { state: "blocked" })).status, 200);
      assert.equal((await report(id, "u1", { state: "delivered" })).status, 409);
      await q("UPDATE claw_service_notice_recipients SET reason = 'no_chat'");
      assert.equal((await report(id, "u1", { state: "blocked" })).status, 409, "another kind of unreachable is not this report");
    });

    test("a notice still pending for the person is not held, and is left alone", async () => {
      await subscribe("u1");
      const id = (await post(notice())).body.data.id;
      const res = await report(id, "u1", { state: "delivered" });
      assert.deepEqual([res.status, res.body.error], [409, "not_held"]);
      assert.deepEqual(stateOf(await read(id)), { u1: "pending" });
    });
  });

  test("a notice is read only by the caller that sent it", async () => {
    const id = (await post(notice())).body.data.id;
    assert.equal((await read(id)).status, 200);
    const other = await read(id, mint({ sub: "other-svc", client_id: "other-svc" }));
    assert.deepEqual([other.status, other.body.error], [404, "not_found"]);
    assert.equal((await read("ntc_unknown")).status, 404);
  });
});
