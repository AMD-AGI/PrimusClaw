// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A say that takes the place of an earlier message of its turn (`replaces`: the answer after the server's "on it"; `amends`) is not
 * sent while that message is still being delivered by another replica: the receiver has to hold the earlier message before it can put
 * the later one in its place. Against a real Postgres and the real delivery path (the HTTP transport, signed requests, a receiver on a
 * local port), the rows written as the outbox's own entry point (`enqueue`) writes them. The wait is observed through the delivery
 * loop's `sleep` hook, never through the clock: what the test does at a poll is what the other replica would do meanwhile.
 *
 *   R1 the answer waits until the "on it" another replica is sending has been taken, and is then sent
 *   R2 so does one that is sending the "on it" again after a failed attempt
 *   R3 the wait is bounded: an "on it" that is never taken, or waits out a retry's backoff, does not hold the answer up for longer
 *   R4 nothing waits when the earlier message was taken, dropped, quarantined, held, or never recorded for the receiver
 *   R5 an `amends` waits the same way
 *   R6 an earlier message due in the same claim is sent first, and the answer does not wait for it
 *
 * Skipped without DATABASE_URL, and a skip is not a pass.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach, describe } from "node:test";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";
import { EVENT_ID_HEADER } from "../src/notifications/signing.js";

const skip = postgresSkipReason();
const ACK = "11111111-1111-4111-8111-111111111111";
const ANSWER = "22222222-2222-4222-8222-222222222222";

describe("notification outbox: a row that replaces an earlier message", { skip }, () => {
  let h: AdmissionCluster;
  let outbox: typeof import("../src/notifications/outbox.js");
  let crypto: typeof import("../src/crypto/user-env.js");
  const q = async (text: string, params: unknown[] = []) => (await h.app.db.db.query(text, params)).rows as any[];

  let server: http.Server;
  let url = "";
  /** What happened, in order: `sent:<event>` at the receiver, `taken:<event>` when the other replica's send finished. */
  const log: string[] = [];
  /** The delivery loop's sleeps: how many, and how long in all. What the test does at one stands for the other replica's progress. */
  let polls = 0;
  let slept = 0;
  const deliver = (bound: number | undefined, atPoll: (n: number) => Promise<void> = async () => {}) =>
    outbox.deliverDue({
      allowedHosts: new Set(["127.0.0.1"]),
      replacedWaitMs: bound,
      sleep: async (ms) => { polls += 1; slept += ms; await atPoll(polls); },
    });

  async function subscribe() {
    const id = outbox.newSubscriptionId();
    await q(
      `INSERT INTO claw_notification_subscriptions (subscription_id, owner_user_id, url, secret_enc, event_types)
       VALUES ($1, 'u1', $2, $3, ARRAY['assistant.say'])`,
      [id, url, crypto.encryptUserEnvValue("secret-u1")],
    );
    return id;
  }
  const say = (eventId: string, extra: Record<string, unknown> = {}) => ({
    type: "assistant.say", event_id: eventId, user_id: "u1", text: eventId === ACK ? "收到，我查一下。" : "five PRs are open",
    turn_message_id: "m1", occurred_at: new Date().toISOString(), ...extra,
  }) as any;
  const put = (sub: string, eventId: string, extra: Record<string, unknown> = {}, hold?: { status: string; seconds: number }) =>
    outbox.enqueue(eventId, [{ subscription_id: sub }], say(eventId, extra), undefined, hold);
  const setRow = (eventId: string, set: string) =>
    q(`UPDATE claw_notification_outbox SET ${set} WHERE event_id = $1`, [eventId]);
  /** The row as the delivery loop leaves it while a replica is sending it: claimed, leased, not yet taken. */
  const inFlight = (eventId: string) => setRow(eventId, "attempts = 1, next_attempt_at = NOW() + interval '120 seconds'");
  const taken = async (eventId: string) => {
    await setRow(eventId, "delivered_at = NOW(), last_status = '200'");
    log.push(`taken:${eventId}`);
  };

  before(async () => {
    h = await startAdmissionCluster({ CLAW_NOTIFICATIONS_ENABLED: "true" });
    crypto = await import("../src/crypto/user-env.js");
    crypto.initUserEnvCrypto();
    outbox = await import("../src/notifications/outbox.js");
    server = http.createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        log.push(`sent:${String(req.headers[EVENT_ID_HEADER.toLowerCase()])}`);
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/claw-events/route-1`;
  });
  after(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await h?.stop();
  });
  beforeEach(async () => {
    log.length = 0;
    polls = 0;
    slept = 0;
    await q("DELETE FROM claw_notification_outbox");
    await q("DELETE FROM claw_notification_subscriptions");
  });

  test("R1 the answer waits until the 'on it' another replica is sending has been taken, then goes", async () => {
    const sub = await subscribe();
    await put(sub, ACK);
    await inFlight(ACK);
    await put(sub, ANSWER, { replaces: ACK, sources: 1 });
    // The other replica's send finishes at the third look.
    assert.deepEqual(await deliver(undefined, async (n) => { if (n === 3) await taken(ACK); }), { delivered: 1, failed: 0 });
    assert.deepEqual(log, [`taken:${ACK}`, `sent:${ANSWER}`], "the answer reaches the receiver after the 'on it' was taken");
    assert.equal(polls, 3, "and not before the third look");
  });

  test("R2 so does an answer whose 'on it' is being sent again after a failed attempt", async () => {
    const sub = await subscribe();
    await put(sub, ACK);
    await setRow(ACK, "attempts = 2, last_failed_at = NOW() - interval '10 seconds', last_status = 'http_503', next_attempt_at = NOW() + interval '120 seconds'");
    await put(sub, ANSWER, { replaces: ACK });
    assert.deepEqual(await deliver(undefined, async (n) => { if (n === 2) await taken(ACK); }), { delivered: 1, failed: 0 });
    assert.deepEqual(log, [`taken:${ACK}`, `sent:${ANSWER}`]);
  });

  test("R3 the wait is bounded: an 'on it' that is never taken, or waits out a retry's backoff, does not hold the answer up for longer", async () => {
    const sub = await subscribe();
    await put(sub, ACK);
    await inFlight(ACK);
    await put(sub, ANSWER, { replaces: ACK });
    assert.deepEqual(await deliver(300), { delivered: 1, failed: 0 });
    assert.deepEqual(log, [`sent:${ANSWER}`], "sent past an 'on it' that is still not taken");
    assert.equal(slept, 300, "after waiting the whole bound, and no more");

    log.length = 0;
    polls = 0;
    slept = 0;
    await q("DELETE FROM claw_notification_outbox");
    await put(sub, ACK);
    await setRow(ACK, "attempts = 1, last_failed_at = NOW(), last_status = 'http_503', next_attempt_at = NOW() + interval '30 seconds'");
    await put(sub, ANSWER, { replaces: ACK });
    assert.deepEqual(await deliver(200), { delivered: 1, failed: 0 });
    assert.deepEqual(log, [`sent:${ANSWER}`]);
    assert.equal(slept, 200);
  });

  test("R4 nothing waits when the earlier message was taken, dropped, quarantined, held, or never recorded for the receiver", async () => {
    const sub = await subscribe();
    const cases: Array<[string, () => Promise<void>]> = [
      ["taken", async () => { await put(sub, ACK); await setRow(ACK, "attempts = 1, delivered_at = NOW(), last_status = '200'"); }],
      ["dropped", async () => { await put(sub, ACK); await setRow(ACK, "attempts = 1, dropped_at = NOW()"); }],
      ["quarantined", async () => { await put(sub, ACK); await setRow(ACK, "attempts = 3, quarantined_at = NOW(), dropped_at = NOW(), last_status = 'http_422'"); }],
      ["held", async () => { await put(sub, ACK, {}, { status: "held", seconds: 30 }); }],
      ["never recorded", async () => {}],
    ];
    for (const [name, arrange] of cases) {
      log.length = 0;
      polls = 0;
      await q("DELETE FROM claw_notification_outbox");
      await arrange();
      await put(sub, ANSWER, { replaces: ACK });
      assert.deepEqual(await deliver(undefined), { delivered: 1, failed: 0 }, name);
      assert.deepEqual(log, [`sent:${ANSWER}`], name);
      assert.equal(polls, 0, `${name}: sent without waiting`);
    }
  });

  test("R5 an amends waits the same way", async () => {
    const sub = await subscribe();
    await put(sub, ACK);
    await inFlight(ACK);
    await put(sub, ANSWER, { amends: ACK });
    assert.deepEqual(await deliver(undefined, async (n) => { if (n === 2) await taken(ACK); }), { delivered: 1, failed: 0 });
    assert.deepEqual(log, [`taken:${ACK}`, `sent:${ANSWER}`]);
  });

  test("R6 an earlier message due in the same claim is sent first, and the answer does not wait for it", async () => {
    const sub = await subscribe();
    await put(sub, ACK);
    await put(sub, ANSWER, { replaces: ACK });
    assert.deepEqual(await deliver(undefined), { delivered: 2, failed: 0 });
    assert.deepEqual(log, [`sent:${ACK}`, `sent:${ANSWER}`]);
    assert.equal(polls, 0);
  });
});
