// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A person who blocked the bot, from Claw's signed post to the Bot Connector: the real `/claw-events` route, delivery of
 * what Claw says, Teams conversation and direct connector, over a fake Teams. Teams answers 403 `ConversationBlockedByUser`.
 * That is told to Claw as 410 `blocked` after one request; every other failure stays a 503 Claw sends again.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "@primusclaw/personal-agent";
import { clawEventsRoute, sign, type HttpRequest } from "@primusclaw/personal-agent-runtime";

import { world as proactiveWorld } from "../../../../test-support/assistant/proactive-world.js";
import { FakeClock } from "../../../../test-support/clock.js";
import { SeededRandom } from "../../../../test-support/random.js";
import { openTestStore } from "../../../../test-support/store.js";
import { DEFAULT_STYLE } from "../../src/config/style.js";
import { AckRegistry } from "../../src/messenger/acks.js";
import { noMasking } from "../../src/messenger/masker.js";
import { TeamsSurface } from "../../src/surface.js";
import { RENDERERS } from "../../src/views/index.js";
import { build, FakeTeams, json, reference, settle, type Answer } from "../connector/fakes.js";

const SECRET = "s3cret";
const BLOCKED = json(403, { error: { code: "ConversationBlockedByUser", message: "blocked" } });
const TAKEN = json(201, { id: "teams-1" });

const notice = (eventId: string): JsonObject => ({
  type: "service.notice",
  event_id: eventId,
  user_id: "u-alice",
  notification_id: "n-1",
  source: "pulse",
  title: "CI failed",
  body: "",
  fields: [],
  links: [],
});

function world() {
  const clock = new FakeClock();
  const teams = new FakeTeams(clock);
  const { store } = openTestStore({ clock });
  const surface = new TeamsSurface({
    mode: "direct",
    outbox: build({ teams }).outbox,
    acks: new AckRegistry(clock),
    clock,
    random: new SeededRandom(3),
    style: DEFAULT_STYLE,
    renderers: RENDERERS,
    masker: noMasking,
    files: { fetchFile: () => Promise.reject(new Error("no files here")) },
  });
  const p = proactiveWorld({
    on: { store, clock },
    conversationFor: (wire) => surface.conversation({ id: "a:1on1", kind: "personal", tenantId: "t", wire }),
  });
  store.links.redeemPending("aad-a", "Alice", store.links.stashPending("ak-alice"));
  store.links.setClawUserId("aad-a", "u-alice");
  store.notifySubs.saveNotifySub("aad-a", { route: "route-alice", subscriptionId: "sub-a", secret: SECRET });
  store.references.saveReference("aad-a", reference("a:1on1"));
  const measured: string[] = [];
  const route = clawEventsRoute({
    notifySubs: store.notifySubs,
    links: store.links,
    references: store.references,
    claims: store.idempotency,
    deliver: (userId, ref, event) => p.proactive.handle(userId, ref, event),
    clock,
    gone: false,
    metrics: { eventDelivered: (type) => void measured.push(type) },
  });
  const post = async (event: JsonObject) => {
    const body = new TextEncoder().encode(JSON.stringify(event));
    const stamp = String(Math.trunc(clock.epochMs() / 1000));
    const request: HttpRequest = {
      headers: { "x-claw-timestamp": stamp, "x-claw-signature": sign(SECRET, stamp, body) },
      params: { route: "route-alice" },
      query: new URLSearchParams(),
      body,
    };
    const response = await settle(clock, Promise.resolve(route.handle(request)));
    return [response.status, "json" in response ? response.json : response.text];
  };
  const answers = (...next: Answer[]) => {
    teams.answers = [...new Array<Answer>(teams.calls.length).fill(TAKEN), ...next];
  };
  return { teams, store, post, answers, measured };
}

const REFUSED = [410, { error: "blocked", status: "blocked" }];

test("a blocked person: one request, 410 blocked, the same event again is not sent, a later event is", async () => {
  const w = world();
  w.answers(BLOCKED);
  assert.deepEqual(await w.post(notice("ev-1")), REFUSED);
  assert.deepEqual(w.measured, []);
  w.answers(TAKEN);
  assert.deepEqual(await w.post(notice("ev-1")), REFUSED);
  assert.equal(w.teams.calls.length, 1);
  assert.deepEqual(await w.post(notice("ev-2")), [200, { status: "delivered" }]);
  assert.equal(w.teams.calls.length, 2);
  assert.deepEqual(await w.post(notice("ev-2")), [200, { status: "duplicate" }]);
});

test("what the assistant said and an approval card are refused the same way, and the card is not taken as shown", async () => {
  const w = world();
  w.answers(BLOCKED);
  const said = { type: "assistant.say", event_id: "say-1", user_id: "u-alice", text: "done" };
  assert.deepEqual(await w.post(said), REFUSED);
  const approval = {
    type: "approval.requested",
    event_id: "ap-1",
    user_id: "u-alice",
    session_id: "s1",
    approval: { tool_use_id: "tu-1", tool: "Bash", expires_at: new Date(3_600_000 + Date.now()).toISOString() },
  };
  assert.deepEqual(await w.post(approval), REFUSED);
  assert.equal(w.store.approvals.getApproval("s1", "tu-1"), null);
  assert.equal(w.teams.calls.length, 2);
});

for (const [name, failure] of [
  ["a 403 of another code", json(403, { error: { code: "BotNotInConversationRoster" } })],
  ["a 403 with no code", json(403, {})],
  ["a 429", json(429, {})],
  ["a 500", json(500, {})],
] as const) {
  test(`${name} is still a 503, and Claw's next copy is sent`, async () => {
    const w = world();
    w.answers(failure);
    assert.deepEqual(await w.post(notice("ev-1")), [503, { error: "send_failed" }]);
    const tried = w.teams.calls.length;
    w.answers(TAKEN);
    assert.deepEqual(await w.post(notice("ev-1")), [200, { status: "delivered" }]);
    assert.equal(w.teams.calls.length, tried + 1);
  });
}
