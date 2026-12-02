// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Direct delivery to the Bot Connector (port of the Python worker's test_direct_connector.py, first half): the id comes
 * back with the send, the IMDS token, throttling and outages, and a send that is not delivered failing (there is no queue
 * behind the connector). A fake IMDS and a fake Connector behind one injected fetch; the clock is a fake, so retries are
 * exact and instant.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { UnaddressableError, UndeliverableError } from "../../src/connector/errors.js";
import { DEFAULT_LIMITS } from "../../src/connector/limits.js";
import { build, CLIENT_ID, empty, envelope, FakeTeams, json, reference, settle } from "./fakes.js";
import { FakeClock } from "../../../../test-support/clock.js";

const MAX_ATTEMPTS = DEFAULT_LIMITS.maxAttempts;

/** Rejects with the UndeliverableError of a send that was not delivered: its reason, the requests made (none when the token could not be had), Teams' status. */
function undeliverable(reason: RegExp, attempts: number, status: number): (error: unknown) => boolean {
  return (error) =>
    error instanceof UndeliverableError &&
    reason.test(error.message) &&
    error.attempts === attempts &&
    error.status === status;
}

function teams(): FakeTeams {
  return new FakeTeams(new FakeClock());
}

// --- the id comes back with the send ---

test("a post returns the activity id synchronously", async () => {
  const b = build();
  // what Messenger.post publishes: a send that asks for an ack, which a direct send never needs
  const delivered = await settle(b.clock, b.outbox.publish(envelope("Working on it...", { ack: "ack-1" })));
  assert.deepEqual(delivered, { activityId: "teams-1" });
  const [call, ...rest] = b.teams.calls;
  assert.equal(rest.length, 0);
  assert.equal(call?.method, "POST");
  assert.equal(call.url, "https://smba.trafficmanager.net/amer/v3/conversations/19:abc@thread.v2/activities");
  assert.equal(call.headers["authorization"], "Bearer token-1");
  const body = b.teams.bodies()[0] ?? {};
  assert.equal(body["type"], "message");
  assert.deepEqual(body["from"], { id: "28:bot" });
  assert.deepEqual((body["recipient"] as { id: string }).id, "29:user");
  assert.deepEqual(body["conversation"], { id: "19:abc@thread.v2" });
  assert.equal(body["channelId"], "msteams");
  assert.ok(!("ack" in body) && !("operation" in body)); // the envelope is ours, the activity is Teams'
});

test("an update is a put over the activity and a typing indicator is a plain send", async () => {
  const b = build();
  await settle(b.clock, b.outbox.publish(envelope("edited", { operation: "update", activityId: "teams-9" })));
  await settle(b.clock, b.outbox.publish({ operation: "send", reference: reference(), activity: { type: "typing" } }));
  const [update, typing] = b.teams.calls;
  assert.equal(update?.method, "PUT");
  assert.ok(new URL(update.url).pathname.endsWith("/activities/teams-9"));
  assert.equal(b.teams.bodies()[0]?.["id"], "teams-9");
  assert.equal(b.teams.bodies()[0]?.["text"], "edited");
  assert.equal(typing?.method, "POST");
  assert.equal(b.teams.bodies()[1]?.["type"], "typing");
});

test("a connector answer without an id is delivered without one and not waited for", async () => {
  const t = teams();
  t.answers = [json(200, {})];
  const b = build({ teams: t });
  assert.deepEqual(await settle(b.clock, b.outbox.publish(envelope("x"))), { activityId: undefined });
});

// --- the token ---

test("the token comes from imds for the bot identity and is cached until five minutes before it expires", async () => {
  const b = build();
  await settle(b.clock, b.outbox.publish(envelope("one")));
  await settle(b.clock, b.outbox.publish(envelope("two")));
  assert.equal(b.teams.imds.length, 1); // cached
  await b.clock.advance((86399 - 301) * 1000); // one second short of the refresh margin
  await settle(b.clock, b.outbox.publish(envelope("three")));
  assert.equal(b.teams.imds.length, 1);
  await b.clock.advance(2000); // inside the margin: replaced before it can expire mid-send
  await settle(b.clock, b.outbox.publish(envelope("four")));
  assert.equal(b.teams.imds.length, 2);
  const first = b.teams.imds[0];
  assert.equal(first?.headers["metadata"], "true");
  const params = new URL(first.url).searchParams;
  assert.equal(params.get("resource"), "https://api.botframework.com");
  assert.equal(params.get("client_id"), CLIENT_ID);
  assert.deepEqual(
    b.teams.calls.map((c) => c.headers["authorization"]),
    ["Bearer token-1", "Bearer token-1", "Bearer token-1", "Bearer token-2"],
  );
});

test("concurrent sends share one token fetch", async () => {
  const b = build();
  const sends = [0, 1, 2, 3, 4].map((i) => b.outbox.publish(envelope(String(i), { ref: reference(`c${String(i)}`) })));
  await settle(b.clock, Promise.all(sends));
  assert.equal(b.teams.imds.length, 1);
});

test("a 401 refreshes the token once and resends", async () => {
  const t = teams();
  t.answers = [empty(401), json(201, { id: "teams-5" })];
  const b = build({ teams: t });
  assert.deepEqual(await settle(b.clock, b.outbox.publish(envelope())), { activityId: "teams-5" });
  assert.deepEqual(
    t.calls.map((c) => c.headers["authorization"]),
    ["Bearer token-1", "Bearer token-2"],
  );
  assert.equal(t.imds.length, 2);
});

test("a 401 that survives the refresh fails the send and is not retried again", async () => {
  const t = teams();
  t.answers = [empty(401)];
  const b = build({ teams: t });
  await assert.rejects(
    settle(b.clock, b.outbox.publish(envelope())),
    undeliverable(/status 401 with a fresh token/, 1, 0), // (one failure: the refresh is not a failed attempt)
  );
  assert.equal(t.calls.length, 2); // the send and one resend with the fresh token
  assert.equal(b.stats.count, 1);
});

test("an identity that is not on this node fails the send without calling the connector", async () => {
  // IMDS answers 400 until the identity is attached to the VM: the send fails at once and says why
  const t = teams();
  t.imdsStatus = 400;
  const b = build({ teams: t });
  await assert.rejects(settle(b.clock, b.outbox.publish(envelope("one"))), undeliverable(/^token: /, 1, 0));
  assert.deepEqual(t.calls, []);
  assert.deepEqual(b.slept, []); // nothing to retry: the refusal is final
  assert.equal(b.stats.count, 1);
});

test("a busy imds is retried before giving up", async () => {
  const t = teams();
  t.imdsStatuses = [429, 503, 200];
  const b = build({ teams: t });
  assert.deepEqual(await settle(b.clock, b.outbox.publish(envelope())), { activityId: "teams-1" });
  assert.deepEqual(b.slept, [0.5, 1.0]);
});

// --- throttling and outages ---

test("a 429 waits for retry after and then delivers", async () => {
  const t = teams();
  t.answers = [empty(429, { "Retry-After": "3" }), json(201, { id: "teams-2" })];
  const b = build({ teams: t });
  assert.deepEqual(await settle(b.clock, b.outbox.publish(envelope())), { activityId: "teams-2" });
  assert.deepEqual(b.slept, [3.0]); // the server's wait, longer than the 0.5 s backoff
  assert.equal(t.calls.length, 2);
});

test("a retry after longer than we are willing to wait fails the send at once", async () => {
  const t = teams();
  t.answers = [empty(429, { "Retry-After": "120" })];
  const b = build({ teams: t });
  await assert.rejects(settle(b.clock, b.outbox.publish(envelope())), undeliverable(/status 429/, 1, 429));
  assert.deepEqual(b.slept, []);
  assert.equal(t.calls.length, 1);
});

test("a persistent 503 is retried with backoff and then fails the send", async () => {
  const t = teams();
  t.answers = [empty(503)];
  const b = build({ teams: t });
  await assert.rejects(
    settle(b.clock, b.outbox.publish(envelope("Working on it...", { ack: "ack-1" }))),
    undeliverable(/status 503/, MAX_ATTEMPTS, 503),
  );
  assert.equal(t.calls.length, MAX_ATTEMPTS);
  assert.deepEqual(b.slept, [0.5, 1.0, 2.0]); // doubled each time
  assert.equal(b.stats.count, 1);
});

test("network errors are retried like a 503", async () => {
  const t = teams();
  const boom = (): Response => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("no route"), { name: "ConnectError" }) });
  };
  t.answers = [boom, boom, json(201, { id: "teams-3" })];
  const b = build({ teams: t });
  assert.deepEqual(await settle(b.clock, b.outbox.publish(envelope())), { activityId: "teams-3" });
  assert.deepEqual(b.slept, [0.5, 1.0]);
  assert.ok(b.logger.records.some((r) => r.fields["reason"] === "network: ConnectError"));
});

test("a refused send is not handed to the queue: it fails without retries, and the next send goes direct", async () => {
  // (a refusal used to keep its conversation on the outbound queue, where the replies behind it were lost: no queue now)
  const t = teams();
  t.answers = [
    json(403, { error: { code: "BotNotInConversationRoster", message: "the user's private question" } }),
    json(201, { id: "teams-4" }),
  ];
  const b = build({ teams: t });
  await assert.rejects(
    settle(b.clock, b.outbox.publish(envelope("one"))),
    (error: unknown) =>
      error instanceof UndeliverableError &&
      error.status === 403 &&
      error.code === "BotNotInConversationRoster" &&
      error.attempts === 1 &&
      !error.message.includes("private"),
  );
  assert.deepEqual(b.slept, []); // a refusal is final: no retry
  assert.equal(b.outbox.lanesInUse, 0); // the line is free again
  assert.deepEqual(await settle(b.clock, b.outbox.publish(envelope("two"))), { activityId: "teams-4" });
  assert.equal(t.calls.length, 2); // both went to the connector, the second at once
  assert.deepEqual(t.committed, ["one", "two"]);
  assert.equal(b.stats.count, 1); // only the refused one is counted
});

test("after a send that failed its retries a later message to the same conversation goes direct at once", async () => {
  const t = teams();
  t.answers = [...Array.from({ length: MAX_ATTEMPTS }, () => empty(503)), json(201, { id: "teams-6" })];
  const b = build({ teams: t });
  await assert.rejects(
    settle(b.clock, b.outbox.publish(envelope("one"))),
    undeliverable(/status 503/, MAX_ATTEMPTS, 503),
  );
  const callsAfterFailure = t.calls.length;
  const failedAt = b.clock.monotonicMs();
  const two = await settle(b.clock, b.outbox.publish(envelope("two"))); // same conversation, right after
  const other = await settle(b.clock, b.outbox.publish(envelope("three", { ref: reference("19:other@thread.v2") })));
  assert.deepEqual(two, { activityId: "teams-6" });
  assert.deepEqual(other, { activityId: "teams-6" });
  assert.equal(t.calls.length, callsAfterFailure + 2); // each of the later sends made exactly one request
  assert.equal(b.clock.monotonicMs() - failedAt, 0); // no window to wait out
});

test("a send to an address the policy refuses fails and no request is made", async () => {
  const b = build();
  await assert.rejects(
    settle(b.clock, b.outbox.publish(envelope("hi", { ref: reference(undefined, "https://evil.example/") }))),
    (error: unknown) => error instanceof UnaddressableError && /not a Bot Connector host/.test(error.message),
  );
  assert.deepEqual([b.teams.calls, b.teams.imds], [[], []]);
  assert.equal(b.stats.count, 1);
});

test("a typing indicator that fails is dropped: not retried, not thrown, not counted", async () => {
  const t = teams();
  t.answers = [empty(503)];
  const b = build({ teams: t });
  const typing = b.outbox.publish({ operation: "send", reference: reference(), activity: { type: "typing" } });
  assert.equal(await settle(b.clock, typing), undefined);
  assert.equal(t.calls.length, 1);
  assert.deepEqual(b.slept, []);
  assert.equal(b.stats.count, 0);
});
