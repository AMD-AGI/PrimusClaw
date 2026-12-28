// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Approvals held in quiet hours, on the path the worker takes: Claw's push goes through `deliverEvent` (`/claw-events`), the
 * person's message through the router `buildFeatures` builds, and the held ones are released by the worker's own timer. The held
 * request is a terminal's question, as in the 12-18 incident: it came at night, outside the reply window, and was held.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { neutralPlugins, noMetrics, SecurityLog, silentLogger } from "@primusclaw/personal-agent";
import type { Settings } from "@primusclaw/personal-agent";
import {
  alsRequestScope,
  ChatLog,
  createClawClient,
  readSettings,
  systemClock,
} from "@primusclaw/personal-agent-runtime";
import { buildFeatures, type AssemblyBase } from "@primusclaw/personal-agent-runtime/worker";

import { FakeHttpServer } from "../../../../test-support/http-server.js";
import { inboundMessage } from "../../../../test-support/inbound.js";
import { RecordingLogger } from "../../../../test-support/recording-logger.js";
import { SeededRandom } from "../../../../test-support/random.js";
import { advanceSeconds, openTestStore } from "../../../../test-support/store.js";
import { FakeSurface } from "../../../../test-support/surface.js";
import { teamsShape } from "../../src/assembly/worker.js";
import { teamsSettingsFromEnv } from "../../src/config/env.js";

const ALICE = { id: "aad-a", channelUserId: "29:aad-a", name: "Alice", email: "" };
const REFERENCE = { serviceUrl: "https://smba.test/", conversation: { id: "dm-a" }, bot: { id: "28:bot" } };

let claw: FakeHttpServer;

before(async () => {
  claw = await FakeHttpServer.start([
    {
      method: "POST",
      path: "/v1/sessions",
      handle: () => ({ status: 200, json: { ok: true, data: { session_id: "s1", message: { message_id: "m1" } } } }),
    },
    {
      method: "GET",
      path: "/v1/chat/sessions/s1/messages",
      handle: () => ({
        sse: [
          {
            event: "AssistantMessage",
            id: "e1",
            data: JSON.stringify({ message_id: "m1", data: { content: [{ type: "text", text: "Hello, Alice." }] } }),
          },
          {
            event: "ResultMessage",
            id: "e2",
            data: JSON.stringify({ message_id: "m1", final_text: "Hello, Alice.", data: { subtype: "success" } }),
          },
        ],
      }),
    },
  ]);
});

after(async () => {
  await claw.close();
});

/** The worker's features on a store whose time the test moves, with Alice linked and quiet hours on all day (UTC). */
function night() {
  const { store, clock } = openTestStore();
  const surface = new FakeSurface();
  const settings: Settings = readSettings({
    TEAMS_ENCRYPTION_KEYS: "k",
    CLAW_API_URL: claw.url,
    SAFE_API_URL: "https://safe.example.com",
    PUBLIC_BASE_URL: "https://claw.example.com",
  });
  const plugins = neutralPlugins();
  const requestScope = alsRequestScope();
  const base: AssemblyBase = {
    settings,
    shape: teamsShape(teamsSettingsFromEnv({}, { queues: false })),
    store,
    claw: createClawClient({ baseUrl: claw.url, clock: systemClock }),
    surface,
    clock: systemClock,
    random: new SeededRandom(5),
    logger: silentLogger,
    metrics: noMetrics,
    securityLog: new SecurityLog(new RecordingLogger(), noMetrics, requestScope),
    requestScope,
    chatLog: new ChatLog(
      requestScope,
      (text) => text,
      () => Date.now() / 1000,
    ),
    plugins,
    exchange: plugins.tokenExchange,
    fetch: globalThis.fetch,
    env: {},
  };
  store.links.redeemPending(ALICE.id, ALICE.name, store.links.stashPending("ak-alice"));
  store.references.saveReference(ALICE.id, REFERENCE);
  store.prefs.setTimezone(ALICE.id, "UTC");
  store.prefs.setQuiet(ALICE.id, ["00:00", "23:59"]);
  advanceSeconds(clock, 3 * 3600); // (the last message of hers is long ago: outside the reply window)
  return { features: buildFeatures(base), store, surface, clock };
}

function texts(surface: FakeSurface): string[] {
  return surface.outbox.flatMap((r) => {
    if (r.op !== "send" && r.op !== "update" && r.op !== "post" && r.op !== "stream.finish") return [];
    const body = r.message.body;
    if (body.type === "text") return [body.text];
    return body.type === "rich" ? [body.markdown] : [];
  });
}

function opsOf(surface: FakeSurface): string[] {
  return surface.outbox.map((r) => r.op);
}

/** Whether a card (a view) was posted: a terminal's card is posted, not sent, so that it can be edited when the terminal answers. */
function cardPosted(surface: FakeSurface): boolean {
  return surface.outbox.some((r) => r.op === "post" && r.message.body.type === "view");
}

/** Claw's push that a terminal of Alice's waits on her (`needs_you` with the ask), valid until `expiresAt`. */
function terminalWaits(expiresAt: number) {
  return {
    type: "assistant.say",
    event_id: "say-wait",
    text: "dev-pod 上终端里的 Claude Code 在等你批准：Bash rm -rf build。",
    fallback: true,
    remote: {
      kind: "needs_you",
      session_id: "rs-t",
      machine: "dev-pod",
      agent: "claude-sessions",
      tool: "claude",
      ask: {
        action_id: "act-t1",
        tool: "Bash",
        origin: "terminal",
        kind: "execute",
        input: { command: "rm -rf build" },
        options: [
          { optionId: "allow", name: "Yes", kind: "allow_once" },
          { optionId: "deny", name: "No", kind: "reject_once" },
        ],
        expires_at: new Date(expiresAt * 1000).toISOString(),
      },
    },
  };
}

function aliceWrites(text: string) {
  return inboundMessage({
    id: "act-night",
    sender: ALICE,
    conversation: {
      id: "dm-a",
      kind: "personal",
      tenantId: "t1",
      wire: { conversation: { id: "dm-a", conversationType: "personal" }, user: { aadObjectId: ALICE.id } },
    },
    text,
  });
}

describe("an approval held in quiet hours", () => {
  it("reaches the person the moment they write to the assistant, before the reply to that message", async () => {
    const { features, store, surface } = night();
    assert.equal(await features.deliverEvent(ALICE.id, REFERENCE, terminalWaits(store.now() + 3600)), "held");
    assert.deepEqual(surface.outbox, []);
    await features.router.handle(aliceWrites("hello"));
    await features.router.settled();
    // (the reply is streamed: the card was posted before the stream was opened)
    assert.deepEqual(opsOf(surface), ["post", "stream.open", "stream.finish"]);
    assert.equal(cardPosted(surface), true);
    assert.ok(texts(surface).includes("Hello, Alice."), JSON.stringify(texts(surface)));
    assert.equal(store.remotePermissions.getRemotePermission("rs-t", "act-t1")?.userId, ALICE.id);
    assert.deepEqual(store.held.usersWithHeld(), []);
  });

  it("stays held when the person does not write, and a pause holds it even when they do", async () => {
    const { features, store, surface, clock } = night();
    assert.equal(await features.deliverEvent(ALICE.id, REFERENCE, terminalWaits(store.now() + 3600)), "held");
    const sweep = features.timers.find((t) => t.name === "release_held");
    assert.ok(sweep !== undefined);
    await sweep.run();
    assert.deepEqual(surface.outbox, []);
    store.prefs.setPausedUntil(ALICE.id, store.now() + 7200);
    advanceSeconds(clock, 60);
    await features.router.handle(aliceWrites("hello"));
    await features.router.settled();
    assert.equal(store.remotePermissions.getRemotePermission("rs-t", "act-t1"), null);
    assert.deepEqual(store.held.usersWithHeld(), [ALICE.id]);
  });

  it("that ran out before quiet hours ended is told in one line by the worker's release timer, not dropped", async () => {
    const { features, store, surface, clock } = night();
    assert.equal(await features.deliverEvent(ALICE.id, REFERENCE, terminalWaits(store.now() + 3600)), "held");
    store.prefs.setQuiet(ALICE.id, null); // (quiet hours end)
    advanceSeconds(clock, 2 * 3600); // (and the request had run out an hour before)
    const sweep = features.timers.find((t) => t.name === "release_held");
    assert.ok(sweep !== undefined);
    await sweep.run();
    assert.deepEqual(texts(surface), [
      "免打扰或暂停通知期间，dev-pod 上的 Claude Code 请你确认一个操作，请求在送到你这里之前就过期了。如果终端里还停在确认框，请到终端里处理。",
    ]);
    assert.equal(store.remotePermissions.getRemotePermission("rs-t", "act-t1"), null);
    assert.deepEqual(store.held.usersWithHeld(), []);
  });
});

it("the worker retries a held notice report over HTTP without posting a second chat message", async () => {
  const path = "/v1/notifications/n1/recipients/me/state";
  let available = false;
  claw.route("POST", path, () =>
    available
      ? { status: 200, json: { ok: true, data: { state: "delivered" } } }
      : { status: 503, json: { ok: false } },
  );
  const { features, store, surface, clock } = night();
  store.links.setClawUserId(ALICE.id, "claw-a");
  assert.equal(
    await features.deliverEvent(ALICE.id, REFERENCE, {
      type: "service.notice",
      user_id: "claw-a",
      event_id: "ev1",
      notification_id: "n1",
      title: "Outage",
    }),
    "held",
  );
  const release = features.timers.find((timer) => timer.name === "release_held");
  assert.ok(release);
  store.prefs.setQuiet(ALICE.id, null);
  await release.run();
  assert.deepEqual(texts(surface), ["**Outage**"]);
  assert.deepEqual(store.held.usersWithHeld(), []);
  const retry = features.timers.find((timer) => timer.name === "retry_notice_reports");
  assert.ok(retry);
  available = true;
  advanceSeconds(clock, 60);
  await retry.run();
  advanceSeconds(clock, 3600);
  await retry.run();
  await release.run();
  assert.deepEqual(texts(surface), ["**Outage**"]);
  const calls = claw.requests.filter((r) => r.path === path);
  assert.deepEqual(
    calls.map((r) => [r.headers["authorization"], r.json]),
    [
      ["Bearer ak-alice", { state: "delivered" }],
      ["Bearer ak-alice", { state: "delivered" }],
    ],
  );
});
