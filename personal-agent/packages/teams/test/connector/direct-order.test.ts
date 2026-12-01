// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Direct delivery to the Bot Connector (port of test_direct_connector.py, second half): the token goes to Microsoft
 * hosts only, one send cannot hold the line, order, what is logged, and deletes.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { UnaddressableError, UndeliverableError } from "../../src/connector/errors.js";
import { DEFAULT_LIMITS } from "../../src/connector/limits.js";
import { buildRequest } from "../../src/connector/request.js";
import { DeleteUnsupportedError, type TeamsEnvelope } from "../../src/outbound/outbox.js";
import { FakeClock } from "../../../../test-support/clock.js";
import {
  build,
  deleteEnvelope,
  empty,
  envelope,
  FakeTeams,
  json,
  reference,
  SECRET_TEXT,
  SERVICE_URL,
  settle,
} from "./fakes.js";

function teams(): FakeTeams {
  return new FakeTeams(new FakeClock());
}

// --- the token goes to Microsoft hosts only ---

for (const serviceUrl of [
  "https://evil.example/amer/",
  "https://attacker.trafficmanager.net/amer/",
  "https://trafficmanager.net/",
  "https://smba.trafficmanager.net.evil.example/",
  "https://evilbotframework.com/",
  "http://smba.trafficmanager.net/amer/",
  "https://smba.trafficmanager.net@evil.example/",
  "https://user:pw@smba.trafficmanager.net/",
  "https://smba.trafficmanager.net:8443/",
]) {
  test(`a service url that is not a connector host never receives the token: ${serviceUrl}`, async () => {
    const b = build();
    await assert.rejects(
      settle(b.clock, b.outbox.publish(envelope("hi", { ref: reference(undefined, serviceUrl) }))),
      UnaddressableError,
    );
    assert.deepEqual(b.teams.calls, []);
    assert.deepEqual(b.teams.imds, []);
  });
}

for (const serviceUrl of [
  "https://smba.trafficmanager.net/emea/",
  "https://api.botframework.com/",
  "https://smba.infra.gcc.teams.microsoft.com/teams/",
]) {
  test(`the known connector hosts are sent to: ${serviceUrl}`, () => {
    const request = buildRequest(envelope("hi", { ref: reference(undefined, serviceUrl) }));
    assert.ok(request.url.startsWith(`${serviceUrl.replace(/\/+$/, "")}/v3/`));
  });
}

test("a conversation id cannot change the path", () => {
  const request = buildRequest(envelope("hi", { ref: reference("19:x/../../v3/other?q=1#f") }));
  // a "/", "?" or "#" in an id is data, not path or query (";" and "=" stay: channel threads are ...;messageid=123)
  assert.equal(
    request.url,
    "https://smba.trafficmanager.net/amer/v3/conversations/19:x%2F..%2F..%2Fv3%2Fother%3Fq=1%23f/activities",
  );
  const thread = buildRequest(envelope("hi", { ref: reference("19:t@thread.tacv2;messageid=1700") }));
  assert.ok(thread.url.endsWith("/conversations/19:t@thread.tacv2;messageid=1700/activities"));
});

// --- one send cannot hold the line ---

const DEADLINE = /the overall deadline passed/;

test("a connector that never finishes answering is cut off at the deadline and the send fails", async () => {
  const t = teams();
  t.delayMs = () => 30_000;
  const b = build({ teams: t, limits: { sendDeadlineMs: 200 } });
  const started = b.clock.monotonicMs();
  await assert.rejects(settle(b.clock, b.outbox.publish(envelope("one")), 10), DEADLINE);
  assert.equal(b.stats.count, 1);
  assert.ok(b.clock.monotonicMs() - started < 3000);
  assert.equal(b.outbox.lanesInUse, 0); // the line is free again
});

test("a connector that ignores the abort is still cut off at the deadline", async () => {
  const t = teams();
  // a body that never ends, from a response that does not listen to the request's signal
  t.answers = [() => new Response(new ReadableStream({ start: () => undefined }), { status: 201 })];
  const b = build({ teams: t, limits: { sendDeadlineMs: 200 } });
  const started = b.clock.monotonicMs();
  await assert.rejects(settle(b.clock, b.outbox.publish(envelope("one")), 10), DEADLINE);
  assert.ok(b.clock.monotonicMs() - started < 3000);
  assert.equal(b.outbox.lanesInUse, 0);
});

test("an imds that hangs is cut off at the deadline too", async () => {
  const t = teams();
  t.imdsDelayMs = 30_000;
  const b = build({ teams: t, limits: { sendDeadlineMs: 200 } });
  const started = b.clock.monotonicMs();
  await assert.rejects(settle(b.clock, b.outbox.publish(envelope("one")), 10), UndeliverableError);
  assert.deepEqual(t.calls, []);
  assert.ok(b.clock.monotonicMs() - started < 3000);
});

test("a typing indicator is cut off at its own short deadline", async () => {
  const t = teams();
  t.delayMs = () => 30_000;
  const b = build({ teams: t, limits: { typingTimeoutMs: 200 } });
  const started = b.clock.monotonicMs();
  const typing = b.outbox.publish({ operation: "send", reference: reference(), activity: { type: "typing" } });
  assert.equal(await settle(b.clock, typing, 10), undefined); // dropped
  assert.ok(b.clock.monotonicMs() - started < 3000);
});

// --- order ---

test("the sends of one conversation leave in the order they were made even when the first is slowest", async () => {
  const t = teams();
  t.delayMs = (call) => ((JSON.parse(call.body) as { text: string }).text === "m0" ? 50 : 0); // m0 is the slow one
  const b = build({ teams: t });
  const sends = [0, 1, 2, 3, 4].map((i) => b.outbox.publish(envelope(`m${String(i)}`))); // made in order
  await settle(b.clock, Promise.all(sends), 10);
  assert.deepEqual(t.committed, ["m0", "m1", "m2", "m3", "m4"]); // as Teams ends up showing them
});

test("a retry keeps its place in line", async () => {
  const t = teams();
  t.answers = [empty(503), json(201, { id: "t" })];
  const b = build({ teams: t });
  const first = b.outbox.publish(envelope("first"));
  const second = b.outbox.publish(envelope("second"));
  await settle(b.clock, Promise.all([first, second]));
  assert.deepEqual(t.committed, ["first", "first", "second"]); // 503, the retry, then the next message
});

test("a send that fails keeps its place in line, and the ones behind it go right after it, direct and in order", async () => {
  const t = teams();
  t.answers = [
    json(403, { error: { code: "BotNotInConversationRoster" } }),
    json(201, { id: "teams-a" }),
    json(201, { id: "teams-b" }),
  ];
  const b = build({ teams: t });
  const sends = ["first", "second", "third"].map((text) => b.outbox.publish(envelope(text))); // made in order
  const results = await settle(b.clock, Promise.allSettled(sends));
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "fulfilled", "fulfilled"],
  );
  assert.deepEqual(t.committed, ["first", "second", "third"]); // each reached the connector, after the one before it
  assert.deepEqual(
    results.map((r) => (r.status === "fulfilled" ? r.value : undefined)),
    [undefined, { activityId: "teams-a" }, { activityId: "teams-b" }],
  );
  assert.equal(b.outbox.lanesInUse, 0);
});

test("one slow conversation does not hold up another", async () => {
  const t = teams();
  t.delayMs = (call) => (call.url.includes("slow") ? 200 : 0);
  const b = build({ teams: t });
  let slowDone = false;
  const slow = b.outbox.publish(envelope("s", { ref: reference("19:slow@thread.v2") })).then(() => (slowDone = true));
  await settle(b.clock, b.outbox.publish(envelope("f", { ref: reference("19:fast@thread.v2") })), 10);
  assert.equal(slowDone, false); // the fast conversation finished while the slow one was still waiting
  await settle(b.clock, slow);
});

test("the conversation locks are released", async () => {
  const b = build();
  for (const i of [0, 1, 2])
    await settle(b.clock, b.outbox.publish(envelope("hi", { ref: reference(`c${String(i)}`) })));
  assert.equal(b.outbox.lanesInUse, 0);
});

// --- what is logged ---

test("every direct send logs one line with its latency and never the text or the token", async () => {
  const t = teams();
  t.answers = [empty(429, { "Retry-After": "1" }), json(201, { id: "teams-7" }), empty(503)];
  const b = build({ teams: t });
  await settle(b.clock, b.outbox.publish(envelope(SECRET_TEXT))); // a 429, then delivered
  await assert.rejects(settle(b.clock, b.outbox.publish(envelope(SECRET_TEXT, { ref: reference("c2") })))); // 503s: fails
  const sends = b.logger.records.filter((r) => r.message === "direct send delivered");
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.fields["operation"], "send");
  assert.equal(sends[0].fields["kind"], "message");
  assert.equal(sends[0].fields["attempts"], 2);
  assert.equal(typeof sends[0].fields["tookMs"], "number");
  assert.equal(sends[0].fields["activityId"], "teams-7");
  assert.ok(b.logger.records.some((r) => r.message === "direct send not delivered"));
  const text = b.logger.text();
  assert.ok(!text.includes(SECRET_TEXT) && !text.includes("token-1") && !text.includes("Bearer"));
});

test("every direct line names the target conversation and whether it is a card, a message or typing", async () => {
  const t = teams();
  t.answers = [json(201, { id: "teams-1" }), json(201, { id: "teams-2" }), json(201, {}), json(201, { id: "s-1" })];
  const b = build({ teams: t });
  const target = reference("a:1target-conversation");
  const card: TeamsEnvelope = {
    operation: "send",
    reference: target,
    activity: {
      type: "message",
      attachments: [
        { contentType: "application/vnd.microsoft.card.adaptive", content: { body: [{ text: SECRET_TEXT }] } },
      ],
    },
  };
  await settle(b.clock, b.outbox.publish(card));
  await settle(b.clock, b.outbox.publish(envelope(SECRET_TEXT, { ref: target })));
  await settle(b.clock, b.outbox.publish({ operation: "send", reference: target, activity: { type: "typing" } }));
  await settle(b.clock, b.outbox.publishStream(envelope(SECRET_TEXT, { ref: reference("19:group@thread.v2") })));
  const lines = b.logger.records.filter((r) => r.message.startsWith("direct "));
  assert.deepEqual(
    lines.map((r) => [r.message, r.fields["kind"], r.fields["content"], r.fields["conversation"]]),
    [
      ["direct send delivered", "message", "card", "a:1target-conversation"],
      ["direct send delivered", "message", "message", "a:1target-conversation"],
      ["direct send delivered", "typing", "typing", "a:1target-conversation"],
      ["direct stream delivered", "message", "message", "19:group@thread.v2"],
    ],
  );
  // the value is the conversation the request went to
  assert.ok(t.calls[0]?.url.includes("/v3/conversations/a:1target-conversation/activities"));
  const text = b.logger.text();
  assert.ok(!text.includes(SECRET_TEXT) && !text.includes("29:user") && !text.includes("aad-1")); // no text, no person
});

test("a send that was not delivered names its conversation, and one without a conversation says -", async () => {
  const t = teams();
  t.answers = [empty(503)];
  const b = build({ teams: t });
  await assert.rejects(
    settle(b.clock, b.outbox.publish(envelope(SECRET_TEXT, { ref: reference("19:busy@thread.v2") }))),
    UndeliverableError,
  );
  await assert.rejects(
    settle(b.clock, b.outbox.publish(envelope(SECRET_TEXT, { ref: { serviceUrl: SERVICE_URL } }))),
    UnaddressableError,
  );
  const lines = b.logger.records.filter((r) => r.message === "direct send not delivered");
  assert.deepEqual(
    lines.map((r) => [r.fields["conversation"], r.fields["content"], r.fields["attempts"]]),
    [
      ["19:busy@thread.v2", "message", DEFAULT_LIMITS.maxAttempts],
      ["-", "message", 0],
    ],
  );
  assert.ok(!b.logger.records.some((r) => r.message.startsWith("direct send skipped")));
  assert.ok(!b.logger.text().includes(SECRET_TEXT));
});

// --- deleting a message ---

test("a delete is a bodiless delete request to the activity", async () => {
  const b = build();
  await settle(b.clock, b.outbox.publish(deleteEnvelope(reference(), "teams-9")));
  const [call, ...rest] = b.teams.calls;
  assert.equal(rest.length, 0);
  assert.equal(call?.method, "DELETE");
  assert.equal(call.url, "https://smba.trafficmanager.net/amer/v3/conversations/19:abc@thread.v2/activities/teams-9");
  assert.equal(call.headers["authorization"], "Bearer token-1");
  assert.equal(call.body, "");
});

test("a delete needs an activity id and never sends the token to a host that is not the connector", () => {
  assert.throws(() => buildRequest(deleteEnvelope(reference(), "")), /activity id/);
  assert.throws(
    () => buildRequest(deleteEnvelope(reference(undefined, "https://evil.example/"), "teams-9")),
    (error: unknown) => error instanceof UnaddressableError && /not a Bot Connector host/.test(error.message),
  );
});

test("a delete that teams refuses throws and the conversation stays direct", async () => {
  const t = teams();
  t.answers = [json(404, { error: { code: "ActivityNotFound" } }), json(201, { id: "teams-3" })];
  const b = build({ teams: t });
  await assert.rejects(
    settle(b.clock, b.outbox.publish(deleteEnvelope(reference(), "teams-9"))),
    DeleteUnsupportedError,
  );
  const later = await settle(b.clock, b.outbox.publish(envelope("next")));
  assert.deepEqual(later, { activityId: "teams-3" });
  assert.equal(b.stats.count, 0); // a refused delete is not an undelivered message
});

test("the service url is stripped before it is checked and addressed", () => {
  const request = buildRequest(envelope("hi", { ref: reference(undefined, `  ${SERVICE_URL}  `) }));
  assert.equal(request.url, "https://smba.trafficmanager.net/amer/v3/conversations/19:abc@thread.v2/activities");
});
