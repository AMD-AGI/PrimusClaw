// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The assistant reads every message of a person it is on for (PA_ASSISTANT_UNDERSTANDING with no names), and a person it cannot
 * reach is read the ordinary way, not told "I cannot reach your assistant" and left with no turn: the rule layer and then a turn of
 * Claw's, as a person who is not listed gets. Where confirming their identity would help, they are also told once, with the card.
 *
 * The router here is the real one, with the assistant's real chat and subscription keeper on one store (`bound-assistant.test.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { MessageInterceptor } from "@primusclaw/personal-agent";

import { AssistantWorld, type AssistantWorldOptions } from "../../../../test-support/assistant/assistant-world.js";
import { ALICE, BOB } from "./fixtures.js";
import { message, said, world } from "./world.js";

const TOKEN = "tok-alice";
const OWNER = { id: "u-alice", name: "Alice", email: "", accountType: "" };

interface Options {
  /** What the assistant's world is told (default: understanding on for everybody; Alice linked). */
  readonly assistant?: AssistantWorldOptions;
  /** Chats run on exchanged tokens (TEAMS_EXCHANGE_FOR_CHAT). */
  readonly exchange?: boolean;
  /** Alice is bound at the identity service (needs `exchange`). */
  readonly bound?: boolean;
  /** The rule layer of 1:1 messages (what a message the assistant reads skips). */
  readonly interceptors?: readonly MessageInterceptor[];
}

/** The router with the assistant's real chat, which records which way each message went: "understand" or "route". */
async function setup(options: Options = {}) {
  const aw = await AssistantWorld.start({ understandingAll: true, ...options.assistant });
  const ways: string[] = [];
  const understand = aw.chat.understand.bind(aw.chat);
  aw.chat.understand = (request) => {
    ways.push("understand");
    return understand(request);
  };
  const route = aw.chat.route.bind(aw.chat);
  aw.chat.route = (request) => {
    ways.push("route");
    return route(request);
  };
  const w = world({
    testStore: { store: aw.store, clock: aw.clock, encryptionKeys: [] },
    config: { exchangeForChat: options.exchange ?? false },
    assistantChat: aw.chat,
    ...(options.interceptors === undefined ? {} : { handlers: { personalInterceptors: options.interceptors } }),
    ...(aw.subs ? { subscriptions: aw.subs } : {}),
  });
  if (options.bound === true) {
    w.exchange.tokens.set(ALICE.id, TOKEN);
    w.owners.set(TOKEN, OWNER);
  }
  w.owners.set("ak-alice", OWNER);
  return { aw, w, ways };
}

/** The identity cards sent, with what each says. */
function cards(w: ReturnType<typeof world>): { name: string; lead: string }[] {
  return w.surface.outbox.flatMap((r) =>
    r.op === "send" && r.message.body.type === "view"
      ? [{ name: r.message.body.view.name, lead: (r.message.body.view.model as { lead?: string }).lead ?? "" }]
      : [],
  );
}

/** What says the assistant could not be reached (the old answer to such a person). */
const CANNOT_REACH = /cannot reach your assistant|暂时连不上你的助理/u;

test("with understanding on for everybody, a person no list names goes through the assistant's understanding", async () => {
  const { aw, w, ways } = await setup();
  await aw.link(BOB.id);

  await w.router.handle(message("review acme/app#12"));
  await w.router.handle(message("what is on my board", { user: BOB }));

  assert.deepEqual(ways, ["understand", "understand"]);
  assert.deepEqual(
    aw.claw.heard.map((h) => [h.key, h.text]),
    [
      ["ak-alice", "review acme/app#12"],
      ["ak-bob", "what is on my board"],
    ],
  );
  assert.deepEqual(w.turns.runs, [], "no turn of Claw's: the assistant has them");
});

test("the people the assistant is on for still limit everybody", async () => {
  const { aw, w, ways } = await setup({ assistant: { users: [ALICE.id] } });
  await aw.link(BOB.id);

  await w.router.handle(message("one", { user: BOB }));

  assert.deepEqual(ways, ["route"], "(not the assistant's person: the message goes the old way)");
  assert.deepEqual(aw.claw.heard, []);
  assert.equal(w.turns.runs.length, 1);
});

test("named people are as they were: a person no list names is not understood", async () => {
  const { aw, w, ways } = await setup({ assistant: { understandingAll: false, understanding: [BOB.id] } });
  await aw.link(BOB.id);

  await w.router.handle(message("not named"));
  await w.router.handle(message("named", { user: BOB }));

  assert.deepEqual(ways, ["route", "understand"]);
  assert.deepEqual(
    aw.claw.heard.map((h) => h.text),
    ["not named", "named"],
    "(the unnamed one goes to the assistant as a chat)",
  );
});

for (const named of [false, true]) {
  test(`a person the assistant cannot reach is read the ordinary way and gets a turn, not "cannot reach" (${named ? "named" : "everybody"})`, async () => {
    // (a Claw that does not know the assistant's events yet: no subscription the assistant can answer through)
    const seen: string[] = [];
    // the rule layer, which a message the assistant reads skips
    const rule: MessageInterceptor = {
      name: "rule",
      intercept: (route) => {
        seen.push(route.text);
        return Promise.resolve(false);
      },
    };
    const { aw, w, ways } = await setup({
      assistant: { oldClaw: true, ...(named ? { understandingAll: false, understanding: [ALICE.id] } : {}) },
      interceptors: [rule],
    });
    assert.equal(aw.chat.reachable(ALICE.id), false);
    assert.equal(aw.chat.understands(ALICE.id), true, "(the assistant is set to read it)");

    await w.router.handle(message("hello there"));

    assert.deepEqual(ways, ["route"], "(not `understand`, which would have said it cannot reach)");
    assert.deepEqual(seen, ["hello there"], "the rule layer read it");
    assert.deepEqual(aw.claw.heard, []);
    assert.equal(w.turns.runs.length, 1, "a turn of Claw's");
    assert.equal(w.turns.runs[0]?.credential, "ak-alice");
    assert.ok(!said(w).some((t) => CANNOT_REACH.test(t)), said(w).join(" | "));
  });
}

test("a person who can be reached again goes through the assistant from their next message", async () => {
  const { aw, w, ways } = await setup({ assistant: { oldClaw: true } });
  await w.router.handle(message("while it cannot"));
  assert.deepEqual(ways, ["route"]);

  // Claw learns the assistant's events: the subscription is mended at the next message
  aw.subsClaw.knownTypes.add("assistant.say");
  aw.subsClaw.knownTypes.add("work_item.needs_you");
  aw.subsClaw.knownTypes.add("assistant.action");
  aw.subsClaw.knownSources.add("assistant_item");
  aw.advance(24 * 3600);
  await w.router.handle(message("now it can"));

  assert.deepEqual(ways, ["route", "understand"]);
  assert.deepEqual(
    aw.claw.heard.map((h) => h.text),
    ["now it can"],
  );
});

test("an unbound person on a linked key (an eval identity) whom the assistant cannot reach: a turn, and once the card that binds them", async () => {
  const { aw, w, ways } = await setup({ assistant: { oldClaw: true }, exchange: true });
  assert.equal(w.exchange.tokens.size, 0, "(not bound)");

  await w.router.handle(message("hello", { locale: "en-US" }));
  await w.router.handle(message("hello again", { locale: "en-US" }));

  assert.deepEqual(ways, ["route", "route"]);
  assert.deepEqual(
    w.turns.runs.map((r) => [r.credential, r.text]),
    [
      ["ak-alice", "hello"],
      ["ak-alice", "hello again"],
    ],
  );
  assert.deepEqual(aw.claw.heard, []);
  const sent = cards(w);
  assert.deepEqual(
    sent.map((c) => c.name),
    ["binding"],
    "told once, however many messages follow",
  );
  assert.match(
    sent.map((c) => c.lead).join(),
    /^Your assistant could not take this message, so I handled it the usual way\./u,
  );
  assert.ok(!said(w).some((t) => CANNOT_REACH.test(t)));
});

test("the card comes even when the rule layer takes the message, and only once", async () => {
  // a pre-credential reader that takes every message (an open feedback prompt's reply, say)
  const takes: MessageInterceptor = { name: "takes", intercept: () => Promise.resolve(true) };
  const { w, ways } = await setup({ assistant: { oldClaw: true }, exchange: true, interceptors: [takes] });

  await w.router.handle(message("the deployment failed"));
  await w.router.handle(message("and again"));

  assert.deepEqual(
    cards(w).map((c) => c.name),
    ["binding"],
  );
  assert.deepEqual(ways, [], "(taken by the rule layer: neither the assistant nor a turn)");
  assert.deepEqual(w.turns.runs, []);
});

test("the card that binds is said in the person's language", async () => {
  const { w } = await setup({ assistant: { oldClaw: true }, exchange: true });

  await w.router.handle(message("你好", { locale: "zh-CN" }));

  assert.deepEqual(
    cards(w).map((c) => c.lead),
    ["你的助理这次没能接手这条消息，我已按常规方式处理。你也可以在这张卡片上确认一次身份，之后它就能以你的身份办事。"],
  );
});

test("binding would not help, so nothing is said: bound already, or chats do not run on an identity", async () => {
  // bound (their Claw user id cannot be read yet, so the assistant cannot answer them): a turn on their token and no card
  const bound = await setup({ assistant: { understandingAll: true, link: false }, exchange: true, bound: true });
  bound.w.owners.delete(TOKEN);
  await bound.w.router.handle(message("hello"));
  assert.deepEqual(bound.ways, ["route"]);
  assert.equal(bound.w.turns.runs.length, 1);
  assert.equal(bound.w.turns.runs[0]?.credential, TOKEN);
  assert.deepEqual(cards(bound.w), []);

  // chats on the linked key alone: there is no identity to bind
  const keyOnly = await setup({ assistant: { oldClaw: true } });
  await keyOnly.w.router.handle(message("hello"));
  assert.equal(keyOnly.w.turns.runs.length, 1);
  assert.deepEqual(cards(keyOnly.w), []);
});

test("a card that could not be sent does not use up the one: the next fallback sends it", async () => {
  const { w } = await setup({ assistant: { oldClaw: true }, exchange: true });
  w.exchange.bindingDown = true;
  await w.router.handle(message("one"));
  assert.deepEqual(cards(w), []);
  assert.equal(w.turns.runs.length, 1, "(the message was not held up by it)");

  w.exchange.bindingDown = false;
  await w.router.handle(message("two"));
  assert.equal(cards(w).length, 1);
  assert.equal(w.turns.runs.length, 2);
});

test("a person neither linked nor bound is asked to bind, as before, and told no more", async () => {
  const { w, ways } = await setup({ assistant: { link: false }, exchange: true });

  await w.router.handle(message("hello"));

  assert.deepEqual(said(w), ["<view:binding>"], "one card: the one that asks them to bind");
  assert.deepEqual(ways, []);
  assert.deepEqual(w.turns.runs, []);
});

test("a person the assistant can reach is told nothing about binding, though they never bound: it works on their key, as before", async () => {
  const unbound = await setup({ exchange: true });
  await unbound.w.router.handle(message("hello"));
  assert.deepEqual(unbound.ways, ["understand"]);
  assert.deepEqual(
    unbound.aw.claw.heard.map((h) => [h.key, h.modelKey]),
    [["ak-alice", ""]],
  );
  assert.deepEqual(cards(unbound.w), []);
});

test("a person the assistant is on for but does not read first has their linked key sent beside their token, as one it reads first does", async () => {
  // (the older path: Claw refuses a message on a delegated token alone where the identity service verifies callers)
  const { aw, w, ways } = await setup({
    assistant: { understandingAll: false, understanding: [BOB.id] },
    exchange: true,
    bound: true,
  });

  await w.router.handle(message("what is on my board"));

  assert.deepEqual(ways, ["route"]);
  assert.deepEqual(
    aw.claw.heard.map((h) => [h.key, h.modelKey]),
    [[TOKEN, "ak-alice"]],
  );
});
