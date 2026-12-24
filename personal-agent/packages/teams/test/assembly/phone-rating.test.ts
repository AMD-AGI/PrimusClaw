// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The rating of an assistant's answer read on a phone, where Teams' own thumbs never reach the worker: the person's message goes
 * through the router `buildFeatures` builds to a fake Claw over HTTP, the answer comes back through `deliverEvent`
 * (`/claw-events`), and what Teams would be sent is rendered as the worker renders it.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, afterEach, before, it } from "node:test";

import {
  neutralPlugins,
  noMetrics,
  SecurityLog,
  silentLogger,
  type OutMessage,
  type Settings,
} from "@primusclaw/personal-agent";
import {
  alsRequestScope,
  ChatLog,
  createClawClient,
  readSettings,
  systemClock,
} from "@primusclaw/personal-agent-runtime";
import { buildFeatures, type AssemblyBase } from "@primusclaw/personal-agent-runtime/worker";

import { FakeHttpServer, type Reply } from "../../../../test-support/http-server.js";
import { inboundMessage } from "../../../../test-support/inbound.js";
import { RecordingLogger } from "../../../../test-support/recording-logger.js";
import { SeededRandom } from "../../../../test-support/random.js";
import { openTestStore } from "../../../../test-support/store.js";
import { FakeSurface } from "../../../../test-support/surface.js";
import { teamsShape } from "../../src/assembly/worker.js";
import { toInboundEvent } from "../../src/activity/inbound/to-event.js";
import { teamsSettingsFromEnv } from "../../src/config/env.js";
import { DEFAULT_STYLE } from "../../src/config/style.js";
import { activityOf } from "../../src/messenger/render.js";
import { RENDERERS } from "../../src/views/index.js";

const ALICE = { id: "aad-a", channelUserId: "29:aad-a", name: "Alice", email: "" };
const WIRE = {
  serviceUrl: "https://smba.test/",
  conversation: { id: "dm-a", conversationType: "personal" },
  user: { aadObjectId: ALICE.id },
  bot: { id: "28:bot" },
};

let claw: FakeHttpServer;
/** The message id Claw gives the next message to the assistant. */
let sent = 0;
/** How Claw answers that message when it is not simply taken under that id. */
let taking: ((id: string) => Reply | Promise<Reply>) | undefined;

before(async () => {
  claw = await FakeHttpServer.start([
    {
      method: "POST",
      path: "/v1/assistant",
      handle: () => ({ status: 200, json: { ok: true, data: { session_id: "sa", created: false } } }),
    },
    {
      method: "POST",
      path: "/v1/sessions/sa/messages",
      handle: () => {
        const id = `q${String(++sent)}`;
        return taking?.(id) ?? { status: 200, json: { message_id: id } };
      },
    },
    {
      method: "GET",
      path: "/v1/sessions/sa",
      handle: () => ({ status: 200, json: { ok: true, data: { agent_status: "idle" } } }),
    },
    { method: "GET", path: "/v1/chat/sessions/sa/messages", handle: () => ({ sse: [] }) },
    { method: "PUT", path: "/v1/sessions/sa/feedback", handle: () => ({ status: 200, json: { ok: true } }) },
    {
      method: "GET",
      path: "/v1/notification-subscriptions",
      handle: () => ({ status: 200, json: { ok: true, data: [] } }),
    },
    {
      method: "POST",
      path: "/v1/notification-subscriptions",
      handle: () => ({ status: 200, json: { ok: true, data: { subscription_id: "sub-1", secret: "s" } } }),
    },
  ]);
});

after(async () => {
  await claw.close();
});

afterEach(() => {
  taking = undefined;
});

function worker(options: { streaming?: boolean; switchOff?: boolean; understanding?: boolean } = {}) {
  const { store } = openTestStore();
  const surface = new FakeSurface({ caps: { streaming: options.streaming ?? false } });
  const settings: Settings = readSettings({
    TEAMS_ENCRYPTION_KEYS: "k",
    CLAW_API_URL: claw.url,
    SAFE_API_URL: "https://safe.example.com",
    PUBLIC_BASE_URL: "https://claw.example.com",
    ASSISTANT_ENABLED: "1",
    ...(options.understanding === true ? { PA_ASSISTANT_UNDERSTANDING: "on" } : {}),
  });
  const plugins = neutralPlugins();
  const requestScope = alsRequestScope();
  const env: Record<string, string> = options.switchOff === true ? { TEAMS_OWN_THUMBS_MOBILE: "0" } : {};
  const client = createClawClient({ baseUrl: claw.url, clock: systemClock });
  // (the client gives links to files only for an https Claw, which the fake one is not)
  client.sessions.deliveryLink = (sessionId, id) => `https://claw.example.com/${sessionId}/${id}`;
  const base: AssemblyBase = {
    settings,
    shape: teamsShape(teamsSettingsFromEnv(env, { queues: false })),
    store,
    claw: client,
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
    env: { PROACTIVE_ENABLED: "1", NOTIFY_WEBHOOK_URL: "http://worker/claw-events" },
  };
  const features = buildFeatures(base);
  store.links.redeemPending(ALICE.id, ALICE.name, store.links.stashPending("ak-alice"));
  store.links.setClawUserId(ALICE.id, "u-alice");
  store.notifySubs.saveNotifySub(ALICE.id, { route: "r", subscriptionId: "sub-1", secret: "s" });
  store.notifySubs.setNotifyTypesVersion(ALICE.id, 1);

  let asked = 0;
  /** Alice writes from `platform`; the Claw message id of what she wrote. */
  const ask = async (platform: string, extra: { choice?: true } = {}): Promise<string> => {
    const id = `act-${String(++asked)}`;
    await features.router.handle(
      inboundMessage({
        id,
        sender: ALICE,
        clientPlatform: platform,
        conversation: { id: "dm-a", kind: "personal", tenantId: "t1", wire: { ...WIRE, activityId: id } },
        text: "what is new?",
        ...extra,
      }),
    );
    await features.router.settled();
    return `q${String(sent)}`;
  };
  let said = 0;
  const say = async (turn: string, extra: Record<string, unknown> = {}): Promise<void> => {
    const eventId = `say-${String(++said)}`;
    await features.deliverEvent(ALICE.id, WIRE, {
      type: "assistant.say",
      event_id: eventId,
      user_id: "u-alice",
      text: "Nothing new.",
      ...(turn ? { turn_message_id: turn } : {}),
      ...extra,
    });
  };
  return { features, store, surface, ask, say };
}

/** The id of Claw's "on it" line for a turn, as Claw makes it (`deterministicEventId` in its `lookup-ack.ts`). */
function turnAckId(user: string, turn: string): string {
  const h = createHash("sha256").update(`assistant.notice\u0000${user}\u0000lookup_ack:${turn}`).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join("-");
}

/** What the chat was sent since the last call, in order: "text", "text+thumbs" (the channel's own), or a card's name. */
function shown(surface: FakeSurface): string[] {
  return surface.outbox.splice(0).flatMap((r) => {
    if (r.op !== "send" && r.op !== "post" && r.op !== "update" && r.op !== "stream.finish") return [];
    return [named(r.message)];
  });
}

function named(message: OutMessage): string {
  if (message.body.type === "view") return message.body.view.name;
  const activity = activityOf(message, { style: DEFAULT_STYLE, renderers: RENDERERS, masker: undefined });
  const data = activity["channelData"] as { feedbackLoop?: unknown; feedbackLoopEnabled?: unknown } | undefined;
  return data?.feedbackLoop !== undefined || data?.feedbackLoopEnabled !== undefined ? "text+thumbs" : "text";
}

const LONG = `${"word ".repeat(3000)}\n\n${"more ".repeat(3000)}`;
const REPORT = {
  session_id: "worker-1",
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  name: "report.pdf",
  size: 10,
  content_type: "application/pdf",
};
const CHOICES = { choices: { options: ["one", "two"], multiple: false } };

for (const streaming of [false, true]) {
  for (const platform of ["iOS", "Android", "iPadOS"]) {
    it(`${platform}, ${streaming ? "streamed" : "not streamed"}: our card after the answer, no thumbs of Teams`, async () => {
      const w = worker({ streaming });
      const turn = await w.ask(platform);
      w.surface.outbox.splice(0);
      await w.say(turn);
      const closed = w.surface.outbox.some((r) => r.op === "stream.finish");
      assert.equal(closed, streaming, "the answer closes the receipt where there is one");
      assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
    });
  }
}

it("the same for a person whose every message the assistant reads first", async () => {
  const w = worker({ understanding: true });
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say(turn);
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
});

it("Windows, and a client that names no platform: the thumbs of Teams, no card", async () => {
  for (const platform of ["Windows", "Web", ""]) {
    const w = worker();
    const turn = await w.ask(platform);
    w.surface.outbox.splice(0);
    await w.say(turn);
    assert.deepEqual(shown(w.surface), ["text+thumbs"], platform);
  }
});

it("the latest message decides: phone, then desktop, then phone", async () => {
  const w = worker();
  for (const [platform, want] of [
    ["iOS", ["text", "thumbs"]],
    ["Windows", ["text+thumbs"]],
    ["Android", ["text", "thumbs"]],
  ] as const) {
    const turn = await w.ask(platform);
    w.surface.outbox.splice(0);
    await w.say(turn);
    assert.deepEqual(shown(w.surface), want, platform);
  }
});

it("an on-it line, then the answer that takes its place: one card, after the answer", async () => {
  for (const streaming of [false, true]) {
    const w = worker({ streaming });
    const turn = await w.ask("iOS");
    w.surface.outbox.splice(0);
    const ack = turnAckId("u-alice", turn);
    await w.say(turn, { event_id: ack, text: "On it: looking into it now." });
    assert.deepEqual(shown(w.surface), ["text"]);
    await w.say(turn, { replaces: ack });
    assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
  }
});

it("a second say of the turn gets no second card, and no thumbs of Teams", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say(turn, { event_id: "first" });
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
  await w.say(turn, { replaces: "first", text: "A correction." });
  assert.deepEqual(shown(w.surface), ["text"]);
  await w.say(turn, { amends: "first", text: "And one more thing." });
  assert.deepEqual(shown(w.surface), ["text"]);
  await w.say(turn, { text: "A third." });
  assert.deepEqual(shown(w.surface), ["text"]);
});

it("a split answer gets one card at the end", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say(turn, { text: LONG });
  const got = shown(w.surface);
  assert.ok(got.length > 2, got.join());
  assert.deepEqual(got, [...got.slice(1).map(() => "text"), "thumbs"]);
});

it("a say that asks the person for something gets no rating card", async () => {
  for (const [card, extra] of [
    ["choiceCard", CHOICES],
    ["confirmWrite", { confirm_write: { confirmation_id: "c1", kind: "github_comment", allow_label: "Comment" } }],
    [
      "workCard",
      { item: { item_id: "i1", seq: 1, title: "t", kind: "task", board_state: "needs_you", can_accept: true } },
    ],
  ] as const) {
    const w = worker();
    const turn = await w.ask("iOS");
    w.surface.outbox.splice(0);
    await w.say(turn, extra);
    const got = shown(w.surface);
    assert.ok(got.includes(card), `want ${card}: ${got.join()}`);
    assert.ok(!got.includes("thumbs") && !got.includes("text+thumbs"), `${card}: ${got.join()}`);
  }
});

it("what the person did not ask for: no card, and in a phone's chat no thumbs of Teams either", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say("", { text: "Your job finished." });
  assert.deepEqual(shown(w.surface), ["text"]);
  await w.say(turn);
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
  await w.say("report-turn", { text: "Task #3 is done." });
  assert.deepEqual(shown(w.surface), ["text"]);
  await w.say(await w.ask("Windows"));
  w.surface.outbox.splice(0);
  await w.say("", { text: "Your job finished." });
  await w.say("report-turn-2", { text: "Task #4 is done." });
  assert.deepEqual(shown(w.surface), ["text+thumbs", "text+thumbs"], "from a desktop, as before");
});

it("another turn's say while the receipt waits for the answer does not take the card", async () => {
  const w = worker({ streaming: true });
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say("report-turn", { text: "Task #3 is done." });
  assert.deepEqual(shown(w.surface), ["text"]);
  await w.say(turn);
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
});

it("with the switch off the answer is as before", async () => {
  const w = worker({ switchOff: true });
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say(turn);
  assert.deepEqual(shown(w.surface), ["text+thumbs"]);
});

it("a press on the card is a vote in the assistant's session, under the card's id", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  await w.say(turn);
  const press = toInboundEvent(
    {
      type: "invoke",
      name: "adaptiveCard/action",
      id: "1767225600123",
      replyToId: "card-7",
      serviceUrl: WIRE.serviceUrl,
      from: { id: ALICE.channelUserId, aadObjectId: ALICE.id, name: ALICE.name },
      recipient: WIRE.bot,
      conversation: { ...WIRE.conversation, tenantId: "t1" },
      value: {
        action: {
          type: "Action.Execute",
          verb: "primusclaw.feedback",
          data: { primusclaw: "thumb", reaction: "like" },
        },
      },
    },
    { botName: "PrimusClaw Assistant", logger: silentLogger },
  );
  assert.ok(press.ok && press.value !== undefined);
  claw.requests.length = 0;
  await w.features.router.handle(press.value);
  await w.features.router.settled();
  for (let i = 0; i < 100 && !claw.requests.some((r) => r.method === "PUT"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const [vote] = claw.requests.filter((r) => r.method === "PUT");
  assert.equal(vote?.path, "/v1/sessions/sa/feedback");
  assert.deepEqual(vote.json, { message_id: "teams:card-7", vote: "up" });
});

it("two questions before the first answer: a card after each answer, no thumbs of Teams", async () => {
  for (const streaming of [false, true]) {
    for (const understanding of [false, true]) {
      const w = worker({ streaming, understanding });
      const first = await w.ask("iOS");
      const second = await w.ask("iOS");
      w.surface.outbox.splice(0);
      await w.say(first);
      assert.deepEqual(shown(w.surface), ["text", "thumbs"], "the first answer");
      await w.say(second);
      assert.deepEqual(shown(w.surface), ["text", "thumbs"], "the second answer");
    }
  }
});

it("another turn's say does not take the card where no receipt is open", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say("report-turn", { text: "Task #3 is done." });
  assert.deepEqual(shown(w.surface), ["text"]);
  await w.say(turn);
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
});

it("an answer that comes before Claw has answered the message gets the card, once", async () => {
  const w = worker();
  taking = async (id) => {
    await w.say(id);
    return { status: 200, json: { message_id: id } };
  };
  const turn = await w.ask("iOS");
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
  await w.say(turn, { text: "A second say." });
  await w.say("report-turn", { text: "Task #3 is done." });
  assert.deepEqual(shown(w.surface), ["text", "text"]);
});

it("a Claw that names no id for the message: no card, for another turn's say neither, and no thumbs of Teams", async () => {
  const w = worker();
  taking = () => ({ status: 200, json: { queued: true } });
  await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say("report-turn", { text: "Task #3 is done." });
  await w.say("turn-a");
  assert.deepEqual(shown(w.surface), ["text", "text"]);
});

it("a message from a desktop before the phone's answer: each answer is rated as its own message's client can", async () => {
  const w = worker();
  const phone = await w.ask("iOS");
  const desktop = await w.ask("Windows");
  w.surface.outbox.splice(0);
  await w.say("", { text: "Your job finished." });
  assert.deepEqual(shown(w.surface), ["text+thumbs"], "a notice: the desktop is where the person is now");
  await w.say(phone);
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
  await w.say(desktop);
  assert.deepEqual(shown(w.surface), ["text+thumbs"]);
});

it("a message Claw did not take leaves no card waiting", async () => {
  const w = worker();
  taking = () => ({ status: 500, json: { ok: false } });
  await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say("report-turn", { text: "Task #3 is done." });
  assert.deepEqual(shown(w.surface), ["text"]);
});

it("a say after one that asked, in the same turn, still gets the card", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say(turn, { text: LONG, ...CHOICES });
  const got = shown(w.surface);
  assert.ok(got.includes("choiceCard") && !got.includes("thumbs"), got.join());
  await w.say(turn, { text: "Done." });
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
});

it("a choice picked on a phone whose press names no platform: the chat is still a phone's", async () => {
  const w = worker();
  await w.say(await w.ask("iOS"));
  const picked = await w.ask("", { choice: true });
  w.surface.outbox.splice(0);
  await w.say(picked);
  assert.deepEqual(shown(w.surface), ["text", "thumbs"]);
});

it("an answer with a file: the card after the file", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say(turn, { files: [REPORT] });
  assert.deepEqual(shown(w.surface), ["text", "delivery", "thumbs"]);
});

it("a file handed over without words gets no card", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  await w.say(turn, { text: "", files: [REPORT] });
  assert.deepEqual(shown(w.surface), ["delivery"]);
});

it("a card that cannot be sent does not fail the answer, which Claw would send again", async () => {
  const w = worker();
  const turn = await w.ask("iOS");
  w.surface.outbox.splice(0);
  const record = w.surface.record.bind(w.surface);
  let refused = 0;
  w.surface.record = (entry) => {
    if ("message" in entry && named(entry.message) === "thumbs") {
      refused += 1;
      throw new Error("throttled");
    }
    record(entry);
  };
  await w.say(turn);
  assert.equal(refused, 1);
  assert.deepEqual(shown(w.surface), ["text"]);
});
