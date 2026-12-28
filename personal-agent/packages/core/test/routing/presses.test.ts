// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A button press that arrives twice under two ids is handled once, whatever the button: also while the first is being handled, and
// whether the first one took the card away or answered on it. Another person's, another card's, other data's and a later press are
// presses of their own, and one that failed was not handled.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ClickRoute } from "../../src/ports/routing.js";
import { REPEAT_MS } from "../../src/routing/presses.js";
import { ALICE, BOB } from "./fixtures.js";
import { type World, clickOf, link, world } from "./world.js";

/** A world with one button ("poke"), handled as `act` says; each time it is handled is counted. */
function poked(act: (click: ClickRoute, times: number) => Promise<void>): { w: World; times: () => number } {
  let times = 0;
  const w = world({
    handlers: {
      clicks: [
        {
          verbs: ["poke"],
          withCredential: async (click) => {
            times += 1;
            await act(click, times);
          },
        },
      ],
    },
  });
  link(w, ALICE.id, "ak-alice");
  link(w, BOB.id, "ak-bob");
  return { w, times: () => times };
}

const text = (words: string) => ({ body: { type: "text" as const, text: words } });

/** What the outbox did to the pressed card, in order. */
const onCard = (w: World, card = "card-1"): string[] =>
  w.surface.outbox.flatMap((r) => {
    if (!("id" in r) || r.id !== card) return [];
    return r.op === "update" && r.message.body.type === "text" ? [`update ${r.message.body.text}`] : [r.op];
  });

/** A new message, then the pressed card gone: what most buttons do. */
const repost = async (click: ClickRoute): Promise<void> => {
  await click.conversation.post(text("the new card"));
  click.conversation.markSettled(click.action.cardMessageId);
  await click.conversation.delete(click.action.cardMessageId);
};

test("a press that arrives twice posts one new card and leaves no copy, one after the other and at the same time", async () => {
  const { w, times } = poked(repost);
  await w.router.handle(clickOf("poke", { op: "refresh" }));
  await w.router.handle(clickOf("poke", { op: "refresh" }));
  assert.equal(times(), 1);
  await Promise.all([1, 2, 3].map(() => w.router.handle(clickOf("poke", { op: "refresh" }, { card: "card-2" }))));
  assert.equal(times(), 2);
  assert.deepEqual(
    w.surface.outbox.map((r) => r.op),
    ["post", "delete", "post", "delete"],
  );
});

test("a card answered on is shown as it is now when its press arrives again (the channel put a placeholder on it)", async () => {
  const { w, times } = poked(async (click) => {
    await click.conversation.update(click.action.cardMessageId, text("stopping"));
  });
  await w.router.handle(clickOf("poke", { op: "stop" }));
  // (what was pressed for edits the card further, through a conversation object of its own)
  await w.surface.conversation(clickOf("poke", {}).conversation).update("card-1", text("stopped"));
  await w.router.handle(clickOf("poke", { op: "stop" }));
  assert.equal(times(), 1);
  assert.deepEqual(onCard(w), ["update stopping", "update stopped", "update stopped"]);
});

test("a press of another person, on another card, with other data or later is another press", async () => {
  const { w, times } = poked(repost);
  await w.router.handle(clickOf("poke", { op: "refresh" }));
  await w.router.handle(clickOf("poke", { op: "refresh" }, { user: BOB }));
  await w.router.handle(clickOf("poke", { op: "refresh" }, { card: "card-2" }));
  await w.router.handle(clickOf("poke", { op: "refresh", typed: "words" }));
  assert.equal(times(), 4);
  await w.clock.advance(REPEAT_MS - 1);
  await w.router.handle(clickOf("poke", { op: "refresh" }));
  assert.equal(times(), 4);
  await w.clock.advance(1);
  await w.router.handle(clickOf("poke", { op: "refresh" }));
  assert.equal(times(), 5);
});

test("a press that takes long is still the same press when it arrives again after it", async () => {
  const { w, times } = poked(async (click) => {
    await w.clock.advance(10 * REPEAT_MS);
    await repost(click);
  });
  await w.router.handle(clickOf("poke", { op: "refresh" }));
  await w.router.handle(clickOf("poke", { op: "refresh" }));
  assert.equal(times(), 1);
});

test("a press whose handling failed is tried again by the one that arrives after it, also when that one was waiting", async () => {
  const { w, times } = poked(async (click, n) => {
    if (n === 1) throw new Error("the handler broke");
    await repost(click);
  });
  const both = await Promise.allSettled([
    w.router.handle(clickOf("poke", { op: "refresh" })),
    w.router.handle(clickOf("poke", { op: "refresh" })),
  ]);
  assert.deepEqual(
    both.map((r) => r.status),
    ["rejected", "fulfilled"],
  );
  assert.equal(times(), 2);
  assert.equal(w.surface.outbox.filter((r) => r.op === "post").length, 1);
});
