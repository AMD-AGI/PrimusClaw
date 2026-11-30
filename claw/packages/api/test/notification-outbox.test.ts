// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Outbox, delivery and subscription routes, against a real Postgres whose
 * schema `initDb` built with `CLAW_NOTIFICATIONS_ENABLED` on. Skipped without
 * DATABASE_URL, and a skip is not a pass.
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";
import { verifySignature, SIGNATURE_HEADER, TIMESTAMP_HEADER, EVENT_ID_HEADER } from "../src/notifications/signing.js";
import type { OutboundRequest, Transport } from "../src/notifications/transport.js";

const skip = postgresSkipReason();
const user = (id: string) => ({ userId: id, userName: id, roles: ["default"], platformKey: `pk-${id}`, virtualKey: `vk-${id}` });
const pub = async () => [{ address: "93.184.216.34", family: 4 }];

describe("notification outbox", { skip }, () => {
  let h: AdmissionCluster;
  let app: FastifyInstance;
  let caller = user("u1");
  let outbox: typeof import("../src/notifications/outbox.js");
  let crypto: typeof import("../src/crypto/user-env.js");
  const q = (text: string, params: unknown[] = []) => h.app.db.db.query(text, params);

  /** A receiver that records what it was sent and answers with `status`. */
  const sent: OutboundRequest[] = [];
  let status = 200;
  const transport: Transport = async (req) => { sent.push(req); return status; };
  const deliver = () => outbox.deliverDue({ transport, resolve: pub, allowedHosts: new Set() });
  const makeDue = () => q("UPDATE claw_notification_outbox SET next_attempt_at = NOW() - interval '1 second' WHERE delivered_at IS NULL AND dropped_at IS NULL");

  async function seedRun(opts: { sid: string; tid: string; owner?: string; trigger?: string; seconds?: number; notify?: unknown; messageId?: string; config?: Record<string, unknown> }) {
    const cfg: Record<string, unknown> = { ...(opts.trigger ? { trigger_id: opts.trigger } : {}), ...opts.config };
    if (opts.notify !== undefined) cfg.notify_on_finish = opts.notify;
    await q(
      "INSERT INTO claw_sessions (session_id, name, user_id, mode, config) VALUES ($1, 'nightly', $2, 'claw', $3::jsonb) ON CONFLICT DO NOTHING",
      [opts.sid, opts.owner ?? "u1", JSON.stringify(cfg)],
    );
    await q(
      `INSERT INTO claw_tasks (task_id, session_id, name, status, started_at, completed_at, metadata)
       VALUES ($1, $2, 'run', 'completed', NOW() - make_interval(secs => $3), NOW(), $4::jsonb) ON CONFLICT DO NOTHING`,
      [opts.tid, opts.sid, opts.seconds ?? 5, JSON.stringify(opts.messageId ? { message_id: opts.messageId } : {})],
    );
  }
  async function subscribe(owner = "u1", url = "https://hooks.example.com/claw", extra: Record<string, unknown> = {}) {
    const secret = "sub-secret-" + owner;
    const id = outbox.newSubscriptionId();
    await q(
      "INSERT INTO claw_notification_subscriptions (subscription_id, owner_user_id, url, secret_enc) VALUES ($1,$2,$3,$4)",
      [id, owner, url, crypto.encryptUserEnvValue(secret)],
    );
    if (extra.sources) await q("UPDATE claw_notification_subscriptions SET sources = $2::text[] WHERE subscription_id = $1", [id, extra.sources]);
    return { id, secret };
  }
  const rows = async () => (await q("SELECT * FROM claw_notification_outbox ORDER BY id")).rows as any[];

  before(async () => {
    h = await startAdmissionCluster({ CLAW_NOTIFICATIONS_ENABLED: "true", NOTIFY_MIN_RUN_SECONDS: "60" });
    crypto = await import("../src/crypto/user-env.js");
    crypto.initUserEnvCrypto();
    outbox = await import("../src/notifications/outbox.js");
    app = Fastify();
    app.addHook("preHandler", async (req) => { (req as any).user = caller; });
    await (await import("../src/routes/notification-subscriptions.js")).registerNotificationSubscriptionRoutes(app);
    await app.ready();
  });
  after(async () => { await app?.close(); await h?.stop(); });
  beforeEach(async () => {
    caller = user("u1");
    sent.length = 0;
    status = 200;
    await q("DELETE FROM claw_notification_outbox");
    await q("DELETE FROM claw_notification_subscriptions");
    await q("DELETE FROM claw_tasks");
    await q("DELETE FROM claw_sessions");
  });

  describe("what is announced", () => {
    test("a trigger-started run is announced even when short; a short chat turn is not; a long one is", async () => {
      await subscribe();
      await seedRun({ sid: "s-trig", tid: "t-trig", trigger: "trg-1", seconds: 3 });
      await seedRun({ sid: "s-chat", tid: "t-chat", seconds: 3 });
      await seedRun({ sid: "s-long", tid: "t-long", seconds: 120, notify: true });
      for (const [sid, tid] of [["s-trig", "t-trig"], ["s-chat", "t-chat"], ["s-long", "t-long"]]) {
        await outbox.recordRunFinished({ sessionId: sid, taskIds: [tid], outcome: "completed" });
      }
      const got = (await rows()).map((r) => r.payload.task_id).sort();
      assert.deepEqual(got, ["t-long", "t-trig"]);
      const trig = (await rows()).find((r) => r.payload.task_id === "t-trig").payload;
      assert.equal(trig.trigger_id, "trg-1");
      assert.equal(trig.type, "run.completed");
      assert.equal(trig.user_id, "u1");
      assert.match(trig.link, /\/sessions\/s-trig$/);
    });

    test("a chat turn's run names the turn's message, so its sender can match the end to the answer it showed", async () => {
      await subscribe();
      await seedRun({ sid: "s-turn", tid: "t-turn", seconds: 120, notify: true, messageId: "claw-1793790955023" });
      await seedRun({ sid: "s-trig", tid: "t-trig", trigger: "trg-1", seconds: 3 });
      await outbox.recordRunFinished({ sessionId: "s-turn", taskIds: ["t-turn"], outcome: "completed" });
      await outbox.recordRunFinished({ sessionId: "s-trig", taskIds: ["t-trig"], outcome: "failed", failureReason: "boom" });
      const byTask = new Map((await rows()).map((r) => [r.payload.task_id, r.payload]));
      assert.equal(byTask.get("t-turn").message_id, "claw-1793790955023");
      assert.equal(byTask.get("t-trig").message_id, null, "a task with no message id names none");
      await deliver();
      const delivered = sent.map((r) => JSON.parse(String(r.body))).find((b) => b.task_id === "t-turn");
      assert.equal(delivered?.message_id, "claw-1793790955023", "the receiver is sent the id, not only the outbox row");
    });

    test("a long run taken over near its end is still a long run; a short run that queued long is not", async () => {
      // What a brain roll leaves on the row (2026-11-07 11:21Z): the draining brain hands the run back, which clears
      // `started_at`, and the claim that resumes it stamps a new one seconds before the end. The run's anchor and its
      // banked queue time are what the run-time ledger keeps across every claim.
      await subscribe();
      const seed = async (sid: string, tid: string, epochAgo: number, startedAgo: number, queuedMs: number, claims: number) => {
        await q(
          "INSERT INTO claw_sessions (session_id, name, user_id, mode, config) VALUES ($1, 'show-here', 'u1', 'claw', '{\"notify_on_finish\": true}'::jsonb)",
          [sid],
        );
        await q(
          `INSERT INTO claw_tasks (task_id, session_id, name, status, origin, claim_count, run_time_epoch_at, queued_ms_accrued,
                                   created_at, started_at, completed_at, metadata)
           VALUES ($1, $2, 'run', 'completed', 'chat', $6, NOW() - make_interval(secs => $3), $5,
                   NOW() - make_interval(secs => $3), NOW() - make_interval(secs => $4), NOW(), '{}'::jsonb)`,
          [tid, sid, epochAgo, startedAgo, queuedMs, claims],
        );
      };
      // The incident's row: 82.8 s from the anchor, 1.2 s of it queued (the takeover's requeue), 3 s since the second claim.
      await seed("s-taken", "t-taken", 82.8, 3, 1_208, 2);
      // A turn that waited 117 s behind another and then ran for 3 s: as short as it was before this change.
      await seed("s-queued", "t-queued", 120, 3, 117_000, 1);
      for (const [sid, tid] of [["s-taken", "t-taken"], ["s-queued", "t-queued"]]) {
        await outbox.recordRunFinished({ sessionId: sid, taskIds: [tid], outcome: "completed" });
      }
      assert.deepEqual((await rows()).map((r) => r.payload.task_id), ["t-taken"]);
    });

    test("long_run requires the session's notify_on_finish opt-in", async () => {
      const cases: Array<{ name: string; seconds: number; notify?: unknown; trigger?: string; announced: boolean }> = [
        { name: "long run, no flag", seconds: 120, announced: false },
        { name: "long run, flag true", seconds: 120, notify: true, announced: true },
        { name: "long run, flag false", seconds: 120, notify: false, announced: false },
        { name: "long run, flag is the string 'true'", seconds: 120, notify: "true", announced: false },
        { name: "trigger session, no flag", seconds: 3, trigger: "trg-1", announced: true },
        { name: "short run, flag true", seconds: 3, notify: true, announced: false },
      ];
      await subscribe();
      for (const [i, c] of cases.entries()) {
        await q("DELETE FROM claw_notification_outbox");
        await seedRun({ sid: `s-c${i}`, tid: `t-c${i}`, seconds: c.seconds, notify: c.notify, trigger: c.trigger });
        await outbox.recordRunFinished({ sessionId: `s-c${i}`, taskIds: [`t-c${i}`], outcome: "completed" });
        assert.equal((await rows()).length, c.announced ? 1 : 0, c.name);
      }
    });

    test("a review session (bound to one pull request) is announced when its run failed, never when it completed; any other session is as before", async () => {
      // 2026-11-23 to 11-30: 38 of 39 "Run completed" cards of review sessions said what the review's own end line said again.
      const target = { owner: "AMD-AGI", repo: "demo", number: 7 };
      const cases: Array<{ name: string; config: Record<string, unknown>; outcome: "completed" | "failed"; type: string | null }> = [
        { name: "a review session that completed", config: { acting_as: "u1", review_target: target }, outcome: "completed", type: null },
        { name: "a review session that failed", config: { acting_as: "u1", review_target: target }, outcome: "failed", type: "run.failed" },
        { name: "a review session asked of someone else that completed", config: { acting_as: "u1", review_target: target, requested_by: { user_id: "u2", label: "U Two" } }, outcome: "completed", type: null },
        { name: "an acting session with no pull request bound that completed", config: { acting_as: "u1" }, outcome: "completed", type: "run.completed" },
        { name: "an ordinary session that completed", config: {}, outcome: "completed", type: "run.completed" },
        { name: "an ordinary session that failed", config: {}, outcome: "failed", type: "run.failed" },
      ];
      await subscribe();
      for (const [i, c] of cases.entries()) {
        await q("DELETE FROM claw_notification_outbox");
        await seedRun({ sid: `s-r${i}`, tid: `t-r${i}`, seconds: 120, notify: true, config: c.config });
        await outbox.recordRunFinished({ sessionId: `s-r${i}`, taskIds: [`t-r${i}`], outcome: c.outcome, ...(c.outcome === "failed" ? { failureReason: "boom" } : {}) });
        assert.deepEqual((await rows()).map((r) => r.payload.type), c.type === null ? [] : [c.type], c.name);
      }
    });

    test("a failure carries a redacted, clipped summary and type run.failed", async () => {
      await subscribe();
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg", seconds: 3 });
      await outbox.recordRunFinished({
        sessionId: "s1", taskIds: ["t1"], outcome: "failed",
        failureReason: "boom Bearer abcdef123456 " + "x".repeat(900),
      });
      const p = (await rows())[0].payload;
      assert.equal(p.type, "run.failed");
      assert.ok(p.summary.length <= 500, String(p.summary.length));
      assert.ok(!p.summary.includes("abcdef123456"), "the bearer token must be redacted");
    });

    test("a failure with what it failed with says the code, then that, redacted and clipped", async () => {
      await subscribe();
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg", seconds: 3 });
      await seedRun({ sid: "s2", tid: "t2", trigger: "trg", seconds: 3 });
      await outbox.recordRunFinished({
        sessionId: "s1", taskIds: ["t1"], outcome: "failed", failureReason: "sandbox_rejected",
        failureMessage: "The platform refused to create the sandbox (HTTP 400): timeout 64800 exceeds the qos limit "
          + "of 10800 seconds for scope Sandbox Bearer abcdef123456 " + "x".repeat(900),
      });
      await outbox.recordRunFinished({ sessionId: "s2", taskIds: ["t2"], outcome: "failed", failureReason: "agent_error" });
      const byTask = new Map((await rows()).map((r) => [r.payload.task_id, r.payload]));
      const p = byTask.get("t1");
      assert.ok(p.summary.startsWith("sandbox_rejected: The platform refused to create the sandbox (HTTP 400): timeout 64800"), p.summary);
      assert.ok(p.summary.length <= 500, String(p.summary.length));
      assert.ok(!p.summary.includes("abcdef123456"), "the bearer token must be redacted");
      assert.equal(byTask.get("t2").summary, "agent_error", "a failure with no message says its code, as before");
    });

    test("only the run's owner's subscriptions receive it, and a source filter is honoured", async () => {
      await subscribe("u1");
      await subscribe("u2");
      const onlyLong = await subscribe("u1", "https://b.example.com/x", { sources: ["long_run"] });
      await seedRun({ sid: "s1", tid: "t1", owner: "u1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      const rs = await rows();
      assert.equal(rs.length, 1, "u2 and the long_run-only subscription must not receive a trigger run");
      assert.notEqual(rs[0].subscription_id, onlyLong.id);
      const owners = (await q("SELECT owner_user_id FROM claw_notification_subscriptions WHERE subscription_id = $1", [rs[0].subscription_id])).rows[0] as any;
      assert.equal(owners.owner_user_id, "u1");
    });
  });

  describe("dedup", () => {
    test("recording the same completion twice stores one row; event_id is derived, not random", async () => {
      await subscribe();
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      const a = await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      const b = await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      assert.equal(a, 1);
      assert.equal(b, 0);
      assert.equal((await rows()).length, 1);
      assert.equal((await rows())[0].event_id, outbox.deterministicEventId("run.completed", "s1", "t1"));
      assert.notEqual(
        outbox.deterministicEventId("run.completed", "s1", "t1"),
        outbox.deterministicEventId("run.failed", "s1", "t1"),
      );
    });
  });

  describe("delivery and retry", () => {
    test("a delivery is signed so the subscription's secret verifies it, and is marked delivered", async () => {
      const sub = await subscribe();
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      const r = await deliver();
      assert.deepEqual(r, { delivered: 1, failed: 0 });
      assert.equal(sent.length, 1);
      const req = sent[0];
      assert.equal(verifySignature({
        secret: sub.secret, timestamp: req.headers[TIMESTAMP_HEADER], signature: req.headers[SIGNATURE_HEADER], body: req.body,
      }), "ok");
      assert.equal(verifySignature({
        secret: "wrong", timestamp: req.headers[TIMESTAMP_HEADER], signature: req.headers[SIGNATURE_HEADER], body: req.body,
      }), "bad_signature");
      assert.equal(req.headers[EVENT_ID_HEADER], (await rows())[0].event_id);
      assert.ok((await rows())[0].delivered_at);
      // Delivered rows are never sent again.
      await makeDue();
      assert.deepEqual(await deliver(), { delivered: 0, failed: 0 });
    });

    test("a refusing receiver is retried on the backoff schedule with the same event id, then succeeds once", async () => {
      await subscribe();
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      // A refusal, not a receiver that is down: no probe (the next test), the whole schedule.
      status = 401;
      const wait = async () => Number(((await q(
        "SELECT EXTRACT(EPOCH FROM (next_attempt_at - NOW())) AS s FROM claw_notification_outbox",
      )).rows[0] as any).s);
      for (const [i, expected] of outbox.RETRY_BACKOFF_SECONDS.entries()) {
        assert.deepEqual(await deliver(), { delivered: 0, failed: 1 }, `attempt ${i + 1}`);
        const w = await wait();
        assert.ok(w > expected - 2 && w <= expected, `attempt ${i + 1}: waits ${w}s, expected about ${expected}s`);
        // Not due yet: nothing is sent until the wait has passed.
        assert.deepEqual(await deliver(), { delivered: 0, failed: 0 });
        await makeDue();
      }
      status = 200;
      assert.deepEqual(await deliver(), { delivered: 1, failed: 0 });
      assert.equal(new Set(sent.map((s) => s.headers[EVENT_ID_HEADER])).size, 1, "every attempt carries the same event id");
      assert.equal(sent.length, outbox.RETRY_BACKOFF_SECONDS.length + 1);
      assert.equal((await rows())[0].attempts, outbox.RETRY_BACKOFF_SECONDS.length + 1);
    });

    test("a receiver that is down is probed every PROBE_SECONDS by its oldest row, and its first 2xx sends the rest at once", async () => {
      // A receiver rolled with the Recreate strategy is down for about a minute, which took every row past the 30 s step to 300 s, so
      // the notices of a rollout reached people five minutes after the pod was Ready.
      const sub = await subscribe();
      for (let i = 0; i < 3; i++) {
        await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ($1, $2, '{}'::jsonb)", [`ev-${i}`, sub.id]);
      }
      const waits = async () => (await q(
        "SELECT event_id, EXTRACT(EPOCH FROM (next_attempt_at - NOW()))::float AS s FROM claw_notification_outbox ORDER BY id",
      )).rows.map((r: any) => [r.event_id, Number(r.s)] as [string, number]);
      for (const down of [503, "ECONNREFUSED", 502, "deadline", 504]) {
        status = typeof down === "number" ? down : 0;
        const realTransport = transport;
        const t: Transport = typeof down === "number" ? realTransport : async (req) => { sent.push(req); throw new Error(down); };
        await outbox.deliverDue({ transport: t, resolve: pub, allowedHosts: new Set() });
        await makeDue();
      }
      await outbox.deliverDue({ transport, resolve: pub, allowedHosts: new Set() });   // a sixth failure, past the 300 s step
      const [probe, ...rest] = await waits();
      assert.equal(probe[0], "ev-0");
      assert.ok(probe[1] > outbox.PROBE_SECONDS - 2 && probe[1] <= outbox.PROBE_SECONDS, `the oldest row is the probe: waits ${probe[1]}s`);
      for (const [id, w] of rest) assert.ok(w > 298 && w <= 300, `${id} keeps the backoff: waits ${w}s`);

      // A fourth row another replica has just claimed for a retry: leased, so it may be on the wire now.
      await q(
        `INSERT INTO claw_notification_outbox (event_id, subscription_id, payload, attempts, last_status, next_attempt_at)
         VALUES ('ev-leased', $1, '{}'::jsonb, 5, 'http_503', NOW() + interval '120 seconds')`,
        [sub.id],
      );
      status = 200;
      sent.length = 0;
      await q("UPDATE claw_notification_outbox SET next_attempt_at = NOW() - interval '1 second' WHERE event_id = 'ev-0'");
      await outbox.kickDelivery({ transport, resolve: pub, allowedHosts: new Set() });
      assert.deepEqual(sent.map((r) => r.headers[EVENT_ID_HEADER]), ["ev-0", "ev-1", "ev-2"],
        "the probe's 2xx releases the rest, sent in the same kick and in order, not 300 s later; a leased row is not sent twice");
      assert.equal(((await q("SELECT COUNT(*)::int AS n FROM claw_notification_outbox WHERE delivered_at IS NOT NULL")).rows[0] as any).n, 3);
    });

    test("only a failure that says the receiver is down makes a probe: a refusal keeps the backoff", async () => {
      assert.deepEqual(
        ["error:connect ECONNREFUSED", "error:deadline", "http_500", "http_503", "http_408", "http_429", "http_400", "http_401", "http_404", "refused:private_address"]
          .map((st) => [st, outbox.receiverDown(st)]),
        [["error:connect ECONNREFUSED", true], ["error:deadline", true], ["http_500", true], ["http_503", true], ["http_408", true],
          ["http_429", true], ["http_400", false], ["http_401", false], ["http_404", false], ["refused:private_address", false]],
      );
    });

    test("a row older than the give-up age is dropped, not retried for ever", async () => {
      await subscribe();
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      await q("UPDATE claw_notification_outbox SET created_at = NOW() - interval '25 hours'");
      status = 500;
      await deliver();
      const r = (await rows())[0];
      assert.ok(r.dropped_at, "dropped");
      await makeDue();
      assert.deepEqual(await deliver(), { delivered: 0, failed: 0 });
    });

    test("a receiver down for 30 minutes loses nothing: the subscription stays enabled and everything queued is delivered on recovery", async () => {
      const sub = await subscribe();
      const subRow = async () => (await q("SELECT enabled, consecutive_failures, failing_since FROM claw_notification_subscriptions WHERE subscription_id = $1", [sub.id])).rows[0] as any;
      for (let i = 0; i < 30; i++) {
        await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ($1, $2, '{}'::jsonb)", [`ev-${i}`, sub.id]);
      }
      status = 503;
      // Far more failed attempts than the old attempt-count limit, over simulated half an hour.
      for (let pass = 0; pass < 6; pass++) { await deliver(); await makeDue(); }
      await q("UPDATE claw_notification_subscriptions SET failing_since = NOW() - interval '30 minutes'");
      await deliver();
      const mid = await subRow();
      assert.equal(mid.enabled, true, "still enabled");
      assert.ok(mid.consecutive_failures > 20, `attempts well past the old limit: ${mid.consecutive_failures}`);
      status = 200;
      await makeDue();
      for (let pass = 0; pass < 4; pass++) { await deliver(); await makeDue(); }
      assert.equal(((await q("SELECT COUNT(*)::int AS n FROM claw_notification_outbox WHERE delivered_at IS NOT NULL")).rows[0] as any).n, 30, "every queued event arrived");
      const after = await subRow();
      assert.equal(after.consecutive_failures, 0);
      assert.equal(after.failing_since, null, "recovery clears the outage clock");
    });

    test("a 410 drops that event at once and is not a failure of the subscription, even past the disable age", async () => {
      const sub = await subscribe();
      const subRow = async () => (await q("SELECT enabled, auto_disabled, consecutive_failures, failing_since FROM claw_notification_subscriptions WHERE subscription_id = $1", [sub.id])).rows[0] as any;
      // A receiver that has been failing for a day: one more failure would disable it.
      await q("UPDATE claw_notification_subscriptions SET failing_since = NOW() - interval '25 hours', consecutive_failures = 3");
      await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ('ev-gone', $1, '{}'::jsonb)", [sub.id]);
      status = 410;
      assert.deepEqual(await deliver(), { delivered: 0, failed: 1 });
      const r = (await rows())[0];
      assert.ok(r.dropped_at, "dropped on the first answer, not after a day of retries");
      assert.deepEqual([r.last_status, r.attempts, r.delivered_at], ["http_410", 1, null]);
      const sub410 = await subRow();
      assert.deepEqual([sub410.enabled, sub410.auto_disabled, sub410.consecutive_failures], [true, false, 3], "not counted, not disabled");
      await makeDue();
      sent.length = 0;
      assert.deepEqual(await deliver(), { delivered: 0, failed: 0 }, "never sent again");
      assert.equal(sent.length, 0);

      // Any other refusal is still the subscription's failure.
      await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ('ev-500', $1, '{}'::jsonb)", [sub.id]);
      status = 500;
      await deliver();
      const after = await subRow();
      assert.deepEqual([after.enabled, after.consecutive_failures], [false, 4]);
    });

    test("a subscription with no success for more than a day is disabled, and its pending rows are then dropped", async () => {
      const sub = await subscribe();
      await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ('ev-x', $1, '{}'::jsonb)", [sub.id]);
      status = 500;
      await deliver();
      assert.equal(((await q("SELECT enabled FROM claw_notification_subscriptions")).rows[0] as any).enabled, true, "first failure only starts the clock");
      await q("UPDATE claw_notification_subscriptions SET failing_since = NOW() - interval '25 hours'");
      await makeDue();
      await deliver();
      assert.equal(((await q("SELECT enabled FROM claw_notification_subscriptions")).rows[0] as any).enabled, false);
      await makeDue();
      sent.length = 0;
      await deliver();
      assert.equal(sent.length, 0);
    });

    test("a success in flight when another replica disables the subscription turns it back on", async () => {
      const sub = await subscribe();
      await q("UPDATE claw_notification_subscriptions SET failing_since = NOW() - interval '25 hours', consecutive_failures = 3");
      await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ('ev-a', $1, '{}'::jsonb)", [sub.id]);
      await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload, next_attempt_at) VALUES ('ev-b', $1, '{}'::jsonb, NOW() + interval '1 hour')", [sub.id]);
      const racing: Transport = async (req) => {
        if (req.headers[EVENT_ID_HEADER] !== "ev-a") return 200;
        // Meanwhile another replica fails ev-b past the 24h boundary.
        await q("UPDATE claw_notification_outbox SET next_attempt_at = NOW() - interval '1 second' WHERE event_id = 'ev-b'");
        await outbox.deliverDue({ transport: async () => 500, resolve: pub, allowedHosts: new Set() });
        assert.equal(((await q("SELECT enabled FROM claw_notification_subscriptions")).rows[0] as any).enabled, false, "the other replica disabled it");
        return 200;
      };
      await outbox.deliverDue({ transport: racing, resolve: pub, allowedHosts: new Set() });
      const row = (await q("SELECT enabled, failing_since FROM claw_notification_subscriptions")).rows[0] as any;
      assert.equal(row.enabled, true, "a working receiver must not stay disabled");
      assert.equal(row.failing_since, null);
    });

    test("a subscription its owner disabled stays disabled when a delivery in flight succeeds", async () => {
      const sub = await subscribe();
      await q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ('ev-a', $1, '{}'::jsonb)", [sub.id]);
      const racing: Transport = async () => {
        const r = await app.inject({ method: "PATCH", url: `/v1/notification-subscriptions/${sub.id}`, payload: { enabled: false } });
        assert.equal(r.statusCode, 200, r.body);
        return 200;
      };
      await outbox.deliverDue({ transport: racing, resolve: pub, allowedHosts: new Set() });
      assert.equal(((await q("SELECT enabled FROM claw_notification_subscriptions")).rows[0] as any).enabled, false);
    });

    test("one slow receiver does not hold up another subscription's delivery", async () => {
      const slow = await subscribe("u1", "https://slow.example.com/x");
      const fast = await subscribe("u2", "https://fast.example.com/x");
      for (const [sid, tid, owner] of [["s-slow", "t-slow", "u1"], ["s-fast", "t-fast", "u2"]]) {
        await seedRun({ sid, tid, owner, trigger: "trg" });
        await outbox.recordRunFinished({ sessionId: sid, taskIds: [tid], outcome: "completed" });
      }
      const finished: string[] = [];
      const t0 = Date.now();
      const times: Record<string, number> = {};
      const slowTransport: Transport = async (req) => {
        const host = req.target.url.hostname;
        if (host === "slow.example.com") await new Promise((r) => setTimeout(r, 1500));
        finished.push(host);
        times[host] = Date.now() - t0;
        return 200;
      };
      await outbox.deliverDue({ transport: slowTransport, resolve: pub, allowedHosts: new Set() });
      assert.deepEqual(finished, ["fast.example.com", "slow.example.com"], "the fast receiver is not queued behind the slow one");
      assert.ok(times["fast.example.com"] < 1000, `fast delivered after ${times["fast.example.com"]}ms`);
      void slow; void fast;
    });

    test("a subscription pointing at a private address is refused at delivery, not connected to", async () => {
      await subscribe("u1", "https://internal.example.com/x");
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      const r = await outbox.deliverDue({
        transport, allowedHosts: new Set(), resolve: async () => [{ address: "10.1.1.1", family: 4 }],
      });
      assert.deepEqual(r, { delivered: 0, failed: 1 });
      assert.equal(sent.length, 0);
      assert.match((await rows())[0].last_status, /private_address/);
    });
  });

  describe("a subscription deleted and made again", () => {
    const post = (payload: unknown = { url: "https://93.184.216.34/claw" }) =>
      app.inject({ method: "POST", url: "/v1/notification-subscriptions", payload: payload as object });
    const del = (id: string) => app.inject({ method: "DELETE", url: `/v1/notification-subscriptions/${id}` });

    test("keeps what was queued for it, and its owner's next subscription is sent it, once", async () => {
      // A receiver that makes its subscription again (the Teams bot deletes its old one before it creates one): the delete took every notice
      // queued for that person with it.
      const first = (await post()).json().data;
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      status = 503;
      assert.deepEqual(await deliver(), { delivered: 0, failed: 1 }, "the receiver is down");
      assert.equal((await del(first.subscription_id)).statusCode, 200);
      const [kept] = await rows();
      assert.ok(kept, "the row outlives its subscription");
      assert.deepEqual([kept.subscription_id, kept.delivered_at, kept.dropped_at], [null, null, null]);
      await makeDue();
      sent.length = 0;
      assert.deepEqual(await deliver(), { delivered: 0, failed: 0 }, "a row with no subscription is not sent, nor dropped");
      assert.equal(sent.length, 0);

      status = 200;
      const second = (await post()).json().data;
      const [moved] = await rows();
      assert.equal(moved.subscription_id, second.subscription_id);
      assert.deepEqual(await deliver(), { delivered: 1, failed: 0 }, "due at once, not after the old row's backoff");
      assert.equal(verifySignature({
        secret: second.secret, timestamp: sent[0].headers[TIMESTAMP_HEADER], signature: sent[0].headers[SIGNATURE_HEADER], body: sent[0].body,
      }), "ok", "signed with the new subscription's secret");
      assert.equal(sent[0].headers[EVENT_ID_HEADER], kept.event_id);

      // Once: a third subscription of the same owner is not sent it again.
      await post({ url: "https://93.184.216.34/other" });
      assert.equal((await rows()).length, 1);
      await makeDue();
      assert.deepEqual(await deliver(), { delivered: 0, failed: 0 });
    });

    test("the delete no longer cascades, and building the schema again changes nothing", async () => {
      const fk = async () => (await q(
        `SELECT conname, confdeltype FROM pg_constraint WHERE conrelid = 'claw_notification_outbox'::regclass AND contype = 'f'`,
      )).rows.map((r: any) => [r.conname, r.confdeltype]);
      assert.deepEqual(await fk(), [["claw_notification_outbox_subscription_id_fkey", "n"]], "ON DELETE SET NULL");
      const { ensureNotificationSchema } = await import("../src/notifications/schema.js");
      await ensureNotificationSchema({ query: q } as never);
      assert.deepEqual(await fk(), [["claw_notification_outbox_subscription_id_fkey", "n"]]);
      await assert.rejects(
        q("INSERT INTO claw_notification_outbox (event_id, subscription_id, payload) VALUES ('ev-x', $1, '{}'::jsonb)", [outbox.newSubscriptionId()]),
        /foreign key/, "a row still has to name a subscription that exists",
      );
    });

    test("a row deleted under a send in flight is carried over, but not sent again before that send's lease ends", async () => {
      const first = (await post()).json().data;
      // A replica claimed the row for a retry and is sending it (its lease, 120 s) when the subscription is deleted.
      await q(
        `INSERT INTO claw_notification_outbox (event_id, subscription_id, payload, attempts, last_status, next_attempt_at)
         VALUES ('ev-flying', $1, '{"type":"run.completed","user_id":"u1","trigger_id":"trg"}'::jsonb, 3, 'http_503', NOW() + interval '120 seconds')`,
        [first.subscription_id],
      );
      assert.equal((await del(first.subscription_id)).statusCode, 200);
      const second = (await post()).json().data;
      const [row] = await rows();
      assert.equal(row.subscription_id, second.subscription_id, "carried over");
      assert.deepEqual(await deliver(), { delivered: 0, failed: 0 }, "not due while the first send may still be on the wire");
      assert.equal(sent.length, 0);
      await makeDue();
      assert.deepEqual(await deliver(), { delivered: 1, failed: 0 }, "sent once the lease is over");
    });

    test("is carried over only to a subscription whose sources take it, as it would have been queued", async () => {
      const first = (await post({ url: "https://93.184.216.34/claw", sources: ["trigger"] })).json().data;
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      assert.equal((await del(first.subscription_id)).statusCode, 200);
      await post({ url: "https://93.184.216.34/long", sources: ["long_run"] });
      assert.equal((await rows())[0].subscription_id, null, "a trigger's run is not a long_run subscription's");
      const trig = (await post({ url: "https://93.184.216.34/trig", sources: ["trigger"] })).json().data;
      assert.equal((await rows())[0].subscription_id, trig.subscription_id);
    });

    test("is not sent to another user's subscription, nor to one that does not take its type; and is dropped after the give-up age", async () => {
      const first = (await post()).json().data;
      await seedRun({ sid: "s1", tid: "t1", trigger: "trg" });
      await outbox.recordRunFinished({ sessionId: "s1", taskIds: ["t1"], outcome: "completed" });
      assert.equal((await del(first.subscription_id)).statusCode, 200);

      caller = user("u2");
      await post();
      caller = user("u1");
      await post({ url: "https://93.184.216.34/approvals", event_types: ["approval.requested"] });
      assert.equal((await rows())[0].subscription_id, null, "neither took it");

      await q("UPDATE claw_notification_outbox SET created_at = NOW() - interval '25 hours'");
      await post({ url: "https://93.184.216.34/late" });
      assert.equal((await rows())[0].subscription_id, null, "too old to be carried over");
      outbox.__sweepOrphansNextForTest();
      await deliver();
      const [gone] = await rows();
      assert.ok(gone.dropped_at, "dropped, as an undeliverable row of that age is");
      assert.equal(gone.last_status, "subscription_gone");
    });
  });

  describe("subscription routes", () => {
    const post = (payload: unknown) => app.inject({ method: "POST", url: "/v1/notification-subscriptions", payload: payload as object });

    test("create returns the secret once, stores it encrypted, and list never shows it", async () => {
      // A name that resolves publicly is needed: use a literal public address.
      const res = await post({ url: "https://93.184.216.34/claw" });
      assert.equal(res.statusCode, 201, res.body);
      const created = res.json().data;
      assert.match(created.secret, /^[0-9a-f]{64}$/);
      const stored = (await q("SELECT secret_enc FROM claw_notification_subscriptions WHERE subscription_id = $1", [created.subscription_id])).rows[0] as any;
      assert.notEqual(stored.secret_enc, created.secret);
      assert.equal(crypto.decryptUserEnvValue(stored.secret_enc), created.secret);
      const list = await app.inject({ method: "GET", url: "/v1/notification-subscriptions" });
      assert.ok(!list.body.includes(created.secret));
      assert.equal(list.json().data.length, 1);
    });

    test("private, plain-http and malformed URLs and bad filters are refused with nothing stored", async () => {
      for (const url of ["https://127.0.0.1/x", "https://10.0.0.5/x", "http://93.184.216.34/x", "ftp://93.184.216.34/x", "nope"]) {
        assert.equal((await post({ url })).statusCode, 400, url);
      }
      assert.equal((await post({ url: "https://93.184.216.34/x", event_types: ["nope"] })).statusCode, 400);
      assert.equal((await post({})).statusCode, 400);
      assert.equal(Number(((await q("SELECT COUNT(*)::int AS n FROM claw_notification_subscriptions")).rows[0] as any).n), 0);
    });

    test("another user cannot see, change or delete a subscription; 404 not 403", async () => {
      const id = (await post({ url: "https://93.184.216.34/x" })).json().data.subscription_id;
      caller = user("u2");
      assert.equal((await app.inject({ method: "GET", url: "/v1/notification-subscriptions" })).json().data.length, 0);
      assert.equal((await app.inject({ method: "PATCH", url: `/v1/notification-subscriptions/${id}`, payload: { enabled: false } })).statusCode, 404);
      assert.equal((await app.inject({ method: "DELETE", url: `/v1/notification-subscriptions/${id}` })).statusCode, 404);
      caller = user("u1");
      assert.equal((await app.inject({ method: "PATCH", url: `/v1/notification-subscriptions/${id}`, payload: { enabled: false } })).json().data.enabled, false);
      assert.equal((await app.inject({ method: "DELETE", url: `/v1/notification-subscriptions/${id}` })).statusCode, 200);
    });

    test("the number of subscriptions per user is capped", async () => {
      for (let i = 0; i < 5; i++) assert.equal((await post({ url: `https://93.184.216.34/${i}` })).statusCode, 201);
      assert.equal((await post({ url: "https://93.184.216.34/6" })).statusCode, 409);
    });

    test("the anonymous sentinel user cannot subscribe", async () => {
      caller = user("default");
      assert.equal((await post({ url: "https://93.184.216.34/x" })).statusCode, 403);
    });
  });
});
