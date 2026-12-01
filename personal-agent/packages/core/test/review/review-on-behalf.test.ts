// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A review the person's coordinator sent for them (a handoff that says `origin: "on_behalf"`, from the message's `channel_context.via`):
 * its receipt, its card and its progress are not pushed to the person, Claw sums up how it ended (`review-digest.ts`); a failure, a queue, a
 * request that did not start and a reviewer who cannot be reached for a confirmation still are. What the reviewer hears is the same as for any
 * review. A request the person typed is exactly as it was.
 *
 *   O1 the handoff's `origin`: `on_behalf` is read, anything else (absent, another word, another type) is not, and the handoff still parses
 *   O2 sent for the person, started cleanly: no receipt, no card, no line at the end; the item is made and followed all the same, and the reviewer
 *      is told nothing line by line. The same request typed has its receipt, its card and its end, as before
 *   O3 sent for the person, with something to act on: it waits for a slot, or its reviewer cannot be reached for a confirmation: the receipt says so
 *   O4 sent for the person, the stages in between (a conclusion, a wait for the reviewer) are not told; a failure is, and the reviewer's wait still
 *      reaches the reviewer with its card
 *   O5 what a follow keeps for a restart of the worker keeps `onBehalf`
 *   O6 a review still open at the deadline of its follow is said to the person, for one sent for them too: a failure that came while nothing was
 *      reading it is not dropped in silence
 *   O3b a request of which Claw started some and queued the rest says that some wait
 *   O6b a failure that came while nothing was reading it is read at the deadline and told, before the rest is said to be open; O6c read again
 *       when Claw could not answer that one read
 *   O9 Claw's answer does not say it recorded the review as sent for the person (an older pod took the handoff): it is told as any review is
 *   O10 when Claw cannot answer any read at the deadline, the follow reads again for an hour past it and says nothing yet; once that hour is
 *       over the rest is said to be open, once, and the rows go (no row outlives its asker's last line, and no worker repeats it)
 *   O10b and when Claw answers again within that hour, what came meanwhile is told before the rest is said to be open, and the rows go
 *   O10c the hour is counted from the stored deadline, not from a worker's start: a worker that starts half way through it reads on only for
 *       the rest, and one that starts after it reads once, so no number of restarts keeps a follow
 *   O11 a chat that cannot be written to does not make a view unread: the views were read, so the rows go after the tries, not never
 *   O12b the tries at the deadline are bounded by the stored deadline too, not only by a worker's own count: a worker that starts after the
 *       hour (a restart does not give a budget of its own) tries to say once more and lets go
 *   O12 nor does it keep the rows of a review that ended while another was open (the result could not be said), nor those of a follow whose
 *       reviews all ended, once the follow's deadline is past; before the deadline they are kept for the next worker
 *   O7 where Claw made no item of it (a Claw without review items: the session is made here) nothing sums it up, and it is acknowledged as any
 *      review is
 *   O8 a review that fell back to a local session mid rollout and is asked again as an item has no handoff to say where it came from (the retry
 *      names none), so Claw will not sum it up: it is told as any review is, with its card and its end
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseReviewHandoff } from "../../src/review/handoff.js";
import { ClawError } from "../../src/index.js";
import { followRecord, reviewOfRecord, reviewTurn } from "../../src/review/review-turn.js";
import { AskerFollow } from "../../src/review/service/follow.js";
import { ItemCards } from "../../src/review/service/item-cards.js";
import { Notices } from "../../src/review/service/notices.js";
import {
  ALICE_DM,
  handBack,
  handoffEvent,
  handoffWorld,
  settleFollows,
  withItems,
  type HandoffWorld,
} from "../../../../test-support/review-world.js";

const LINK = "https://github.com/AMD-AGI/Hyperloom/pull/12";
const DONE = { status: "done", prUrl: LINK, verdict: "approve", merged: true };

/** A world where Claw says it recorded each item as sent for the person (`origin: "on_behalf"` on the answer), as the handoff said. */
const behalf = (items: Parameters<typeof handoffWorld>[0] = { seqFrom: 1 }) =>
  handoffWorld({ ...items, origin: "on_behalf" });

const texts = (world: HandoffWorld, mine: boolean) =>
  world.surface.outbox
    .filter((r) => (r.conversation === ALICE_DM) === mine)
    .flatMap((r) => ("message" in r && r.message.body.type === "text" ? [r.message.body.text] : []));
const cards = (world: HandoffWorld) => world.surface.of(ALICE_DM).filter((r) => r.op === "post");

test("O1 the handoff's origin: on_behalf is read, any other value is not, and the handoff parses all the same", () => {
  const review = (origin?: unknown) => ({
    reviewer: { user_id: "u-bob", name: "Bob" },
    prs: [{ owner: "AMD-AGI", repo: "Hyperloom", number: 12 }],
    merge: true,
    ...(origin === undefined ? {} : { origin }),
  });
  assert.equal(parseReviewHandoff(review("on_behalf"))?.origin, "on_behalf");
  for (const other of [
    undefined,
    "",
    "typed",
    "ON_BEHALF",
    " on_behalf",
    1,
    true,
    null,
    ["on_behalf"],
    { via: "on_behalf" },
  ]) {
    const parsed = parseReviewHandoff(review(other));
    assert.ok(parsed !== undefined, JSON.stringify(other));
    assert.equal(parsed.origin, "", JSON.stringify(other));
  }
});

test("O2 sent for the person and started cleanly: no receipt, no card, no end line; the item is followed all the same", async () => {
  const world = behalf();
  world.claw.views.set("item-1", [{ status: "in_progress", prUrl: LINK }, DONE]);
  await handBack(world, handoffEvent({ origin: "on_behalf" }));
  assert.deepEqual(texts(world, true), []);
  assert.deepEqual(cards(world), []);
  assert.deepEqual(texts(world, false), [], "and the reviewer is told nothing line by line");
  assert.equal(world.claw.calls.filter((c) => c[0] === "startReviews").length, 1, "the review was started");
  assert.ok(world.claw.calls.filter((c) => c[0] === "view").length >= 2, "its view was read to the end");
  assert.deepEqual(world.store.reviewDelegation.askerFollows(), [], "and the follow ended with it");

  // The same request typed: its receipt, its card, its end.
  const typed = handoffWorld();
  typed.claw.views.set("item-1", [{ status: "in_progress", prUrl: LINK }, DONE]);
  await handBack(typed, handoffEvent());
  const said = texts(typed, true).join("\n");
  assert.ok(
    said.includes("收到，以 Bob 的身份 review 合入") && said.includes("（Bob 代审）：结论：批准，已合入"),
    said,
  );
  assert.equal(cards(typed).length, 1);
});

test("O3 sent for the person, a review that waits for a slot, and a reviewer who cannot be reached for a confirmation, are said", async () => {
  const queued = behalf({ seqFrom: 1, queueAfter: 0, queueReason: "too_many_requested_reviews" });
  queued.claw.views.set("item-1", [DONE]);
  await handBack(queued, handoffEvent({ origin: "on_behalf" }));
  const said = texts(queued, true).join("\n");
  assert.ok(said.includes("还没有开始，已排队（Bob 手上别人请 TA 做的代审已满）"), said);
  assert.ok(!said.includes("停止"), "and it does not point to a card that is not posted");
  assert.deepEqual(cards(queued), [], "still no card");
  assert.ok(!said.includes("（Bob 代审）"), "and no progress line");

  const unreachable = behalf();
  unreachable.claw.views.set("item-1", [DONE]);
  (unreachable.deps.host as { reviewerReach?: (id: string) => Promise<string> }).reviewerReach = () =>
    Promise.resolve("no_subscription");
  await handBack(unreachable, handoffEvent({ origin: "on_behalf" }));
  const reach = texts(unreachable, true).join("\n");
  assert.ok(reach.includes("注意：Bob 现在收不到这项代审在等 TA 确认时的提醒和确认卡片"), reach);
});

test("O4 sent for the person, a conclusion and a wait for the reviewer are not told, a failure is, and the reviewer's wait still reaches them", async () => {
  const quiet = behalf();
  quiet.claw.views.set("item-1", [
    { status: "in_progress", prUrl: LINK },
    { status: "in_progress", prUrl: LINK, verdict: "request_changes" },
    { status: "waiting_for_reviewer", prUrl: LINK, verdict: "approve", waitingFor: "confirm_merge" },
    { status: "waiting_for_reviewer", prUrl: LINK, verdict: "approve", waitingFor: "confirm_merge" },
    DONE,
  ]);
  await handBack(quiet, handoffEvent({ origin: "on_behalf" }));
  assert.deepEqual(texts(quiet, true), []);
  assert.deepEqual(
    texts(quiet, false).map((t) => t.includes("在等你确认")),
    [true],
    "Bob's wait is told to Bob, once, with its card",
  );

  const failing = behalf();
  failing.claw.views.set("item-1", [
    { status: "in_progress", prUrl: LINK },
    { status: "waiting_for_reviewer", prUrl: LINK, waitingFor: "failed" },
  ]);
  await handBack(failing, handoffEvent({ origin: "on_behalf" }));
  const told = texts(failing, true);
  assert.equal(told.length, 1, told.join("\n---\n"));
  assert.ok(told[0]?.includes("这次代审没有完成（失败），没有合入"), told[0]);
});

test("O5 what a follow keeps for a restart of the worker keeps onBehalf, and a record from before it reads as typed", () => {
  const review = (onBehalf: boolean) =>
    reviewTurn({
      requesterId: "aad-a",
      requesterName: "Alice",
      actorId: "aad-b",
      actorUserId: "u-bob",
      actorName: "Bob",
      actorChannelId: "29:b",
      pull: { owner: "AMD-AGI", repo: "Hyperloom", number: 12 },
      item: {
        target: { owner: "AMD-AGI", repo: "Hyperloom", number: 12 },
        itemId: "item-1",
        seq: 1,
        title: "",
        sessionId: "",
        messageId: "",
        model: null,
        fellBackFrom: "",
        ignored: [],
        mergeNeedsConfirmation: null,
        queued: "",
        mergeByRequester: false,
      },
      onBehalf,
    });
  assert.equal(reviewOfRecord(followRecord(review(true), {}))?.onBehalf, true);
  assert.equal(reviewOfRecord(followRecord(review(false), {}))?.onBehalf, false);
  const older = { ...followRecord(review(true), {}) } as Record<string, unknown>;
  delete older.on_behalf;
  assert.equal(reviewOfRecord(older)?.onBehalf, false);
});

test("O6 a review still open at the deadline of its follow is said to the person, one sent for them too", async () => {
  const world = behalf();
  world.claw.views.set("item-1", [{ status: "in_progress", prUrl: LINK }]);
  await handBack(world, handoffEvent({ origin: "on_behalf" }));
  assert.deepEqual(texts(world, true), []);
  await world.clock.advance(25 * 3600_000);
  await settleFollows(world);
  const told = texts(world, true);
  assert.equal(told.length, 1, told.join("\n---\n"));
  assert.ok(told[0]?.includes("Bob 的代审还没有结束，结果请看 PR"), told[0]);
  assert.deepEqual(world.store.reviewDelegation.askerFollows(), [], "and the follow is let go once they were told");
});

test("O7 sent for the person where Claw makes no review items: nothing sums it up, so it is acknowledged as any review is", async () => {
  const world = handoffWorld();
  world.claw.starts = undefined; // (a Claw without review items answers 404: the session is made here)
  await handBack(world, handoffEvent({ origin: "on_behalf", merge: false })); // (a review only: it has words to say about itself)
  const [turn] = world.started;
  assert.ok(turn !== undefined, "the review was started here");
  assert.equal(turn.review.item, undefined);
  assert.ok(turn.review.ack.includes("以 Bob 的身份"), turn.review.ack);

  const quiet = behalf();
  quiet.claw.views.set("item-1", [DONE]);
  await handBack(quiet, handoffEvent({ origin: "on_behalf", merge: false }));
  assert.deepEqual(quiet.started, [], "with an item it is quiet, as before");
  assert.deepEqual(texts(quiet, true), []);
});

test("O8 a review asked again as an item mid rollout is told as any review is: Claw has no record that it was sent for the person", async () => {
  const world = handoffWorld();
  world.claw.starts = undefined; // (an older Claw pod answers 404: the session is made here)
  world.claw.views.set("item-1", [DONE]);
  await handBack(world, handoffEvent({ origin: "on_behalf" }));
  const [turn] = world.started;
  assert.ok(turn?.turn.asItem !== undefined, "it can be asked again as the reviewer's item");
  withItems(world, { seqFrom: 1 }); // (a newer pod refused the session; the item is asked for once more)
  assert.equal(await turn.turn.asItem(), true);
  await settleFollows(world);
  const request = world.claw.calls
    .filter((c) => c[0] === "startReviews")
    .map((c) => c[2] as Record<string, unknown>)
    .at(-1);
  assert.equal(request?.handoffId, undefined, "the retry names no handoff, so Claw cannot know where it came from");
  const said = texts(world, true).join("\n");
  assert.ok(said.includes("（Bob 代审）：结论：批准，已合入"), said);
  assert.equal(cards(world).length, 1);
});

test("O3b sent for the person, a request of which Claw started some and queued the rest says that some wait", async () => {
  const world = behalf({ seqFrom: 1, queueAfter: 1, queueReason: "too_many_in_request" });
  world.claw.views.set("item-1", [DONE]);
  world.claw.views.set("item-2", [DONE]);
  await handBack(world, handoffEvent({ origin: "on_behalf", prs: ["AMD-AGI/Hyperloom#12", "AMD-AGI/Hyperloom#13"] }));
  const said = texts(world, true).join("\n");
  assert.ok(said.includes("排队 1 个（AMD-AGI/Hyperloom#13；"), said);
  assert.deepEqual(cards(world), [], "and still no card");
});

/** The stored follow of review item `itemId` (a pull request `number`) of the batch `batchId`, as a worker that stopped left it. */
function storedFollow(
  world: HandoffWorld,
  itemId: string,
  number: number,
  batchId: string,
  deadlineIn: number,
  onBehalf = true,
): void {
  const review = reviewTurn({
    requesterId: "aad-a",
    requesterName: "Alice",
    requesterChannelId: "29:a",
    actorId: "aad-b",
    actorUserId: "u-bob",
    actorName: "Bob",
    actorChannelId: "29:b",
    pull: { owner: "AMD-AGI", repo: "Hyperloom", number },
    fromGroup: false,
    onBehalf,
    item: {
      target: { owner: "AMD-AGI", repo: "Hyperloom", number },
      itemId,
      seq: 1,
      title: "",
      sessionId: "",
      messageId: "",
      model: null,
      fellBackFrom: "",
      ignored: [],
      mergeNeedsConfirmation: null,
      queued: "",
      mergeByRequester: false,
    },
  });
  world.store.reviewDelegation.addAskerFollow({
    itemId,
    batchId,
    review: followRecord(review, {}),
    reference: { conversation: { id: ALICE_DM } },
    deadline: world.store.now() + deadlineIn,
  });
}

const followOf = (world: HandoffWorld): AskerFollow =>
  new AskerFollow(world.deps, new ItemCards(world.deps, () => false), new Notices(world.deps, () => Promise.resolve()));

/**
 * A follow of an item that failed, as a worker that was down for a day finds it in the store: its deadline has passed (`deadlineIn` seconds
 * from now, a minute ago by default), nothing has read it.
 */
function overdueFollow(world: HandoffWorld, deadlineIn = -60): AskerFollow {
  world.claw.views.set("item-1", [{ status: "waiting_for_reviewer", prUrl: LINK, waitingFor: "failed" }]);
  storedFollow(world, "item-1", 12, "item-1", deadlineIn);
  return followOf(world);
}

test("O6b a worker that starts past a follow's deadline reads the view once before saying the rest is open, so a failure that came meanwhile is told", async () => {
  const world = handoffWorld();
  const follow = overdueFollow(world);
  assert.equal(follow.resume(), 1);
  await settleFollows(world);
  await follow.idle();
  const told = texts(world, true);
  assert.equal(told.length, 2, told.join("\n---\n"));
  assert.ok(told[0]?.includes("这次代审没有完成（失败），没有合入"), told[0]);
  assert.ok(told[1]?.includes("Bob 的代审还没有结束"), told[1]);
});

test("O6c and when Claw cannot answer that one read, it is read again before the rest is said to be open", async () => {
  const world = handoffWorld();
  const follow = overdueFollow(world);
  const port = world.deps.claw.workItems as { requesterView: typeof world.deps.claw.workItems.requesterView };
  const real = port.requesterView.bind(port);
  let asked = 0;
  port.requesterView = (token, itemId) => (++asked === 1 ? Promise.reject(new ClawError(503)) : real(token, itemId));
  assert.equal(follow.resume(), 1);
  // (time passes for a follow of this test's own, which `settleFollows` does not know of)
  for (let i = 0; i < 30; i += 1) await world.clock.advance(30_000);
  await follow.idle();
  assert.ok(asked >= 2, "read again");
  const told = texts(world, true);
  assert.equal(told.length, 2, told.join("\n---\n"));
  assert.ok(told[0]?.includes("这次代审没有完成（失败），没有合入"), told[0]);
});

test("O9 Claw's answer does not say it recorded the review as sent for the person: it is told as any review is", async () => {
  const world = handoffWorld(); // (the items come back with no `origin`, as from an older pod that took the handoff)
  world.claw.views.set("item-1", [DONE]);
  await handBack(world, handoffEvent({ origin: "on_behalf" }));
  const said = texts(world, true).join("\n");
  assert.ok(
    said.includes("收到，以 Bob 的身份 review 合入") && said.includes("（Bob 代审）：结论：批准，已合入"),
    said,
  );
  assert.equal(cards(world).length, 1);
});

/** Every send into `conversation` fails, as a channel that refuses it does (a chat that is gone), until the returned function is called. */
function failSends(world: HandoffWorld, conversation: string, attempts = { n: 0 }): () => void {
  const surface = world.surface as unknown as { conversation: (ref: { id: string }) => { send: unknown } };
  const real = surface.conversation.bind(world.surface);
  surface.conversation = (ref) => {
    const made = real(ref);
    if (ref.id === conversation) {
      made.send = () => {
        attempts.n += 1;
        return Promise.reject(new Error("the channel refused it"));
      };
    }
    return made;
  };
  return () => {
    surface.conversation = real;
  };
}

test("O10 when Claw cannot answer any read at the deadline, the follow reads again for an hour and then says the rest is open, once", async () => {
  const world = handoffWorld();
  const follow = overdueFollow(world);
  const port = world.deps.claw.workItems as { requesterView: typeof world.deps.claw.workItems.requesterView };
  port.requesterView = () => Promise.reject(new ClawError(503));
  assert.equal(follow.resume(), 1);
  for (let i = 0; i < 100; i += 1) await world.clock.advance(30_000); // (fifty minutes: the hour is not over)
  assert.deepEqual(texts(world, true), [], "nothing is said while the views may still be read");
  assert.equal(world.store.reviewDelegation.askerFollows().length, 1, "and the follow is still there");
  for (let i = 0; i < 40; i += 1) await world.clock.advance(30_000);
  await follow.idle();
  const told = texts(world, true);
  assert.equal(told.length, 1, told.join("\n---\n"));
  assert.ok(told[0]?.includes("Bob 的代审还没有结束"), told[0]);
  assert.deepEqual(
    world.store.reviewDelegation.askerFollows(),
    [],
    "and the follow is let go: no row outlives that line",
  );
  // A worker that starts now has nothing to follow, so the line is not said again.
  assert.equal(followOf(world).resume(), 0);
  for (let i = 0; i < 40; i += 1) await world.clock.advance(30_000);
  assert.equal(texts(world, true).length, 1);
});

test("O10b and when Claw answers again within that hour, what came meanwhile is told before the rest is said to be open", async () => {
  const world = handoffWorld();
  const follow = overdueFollow(world);
  const port = world.deps.claw.workItems as { requesterView: typeof world.deps.claw.workItems.requesterView };
  const real = port.requesterView.bind(port);
  port.requesterView = () => Promise.reject(new ClawError(503));
  assert.equal(follow.resume(), 1);
  for (let i = 0; i < 40; i += 1) await world.clock.advance(30_000); // (twenty minutes of trouble)
  assert.deepEqual(texts(world, true), []);
  port.requesterView = real;
  for (let i = 0; i < 10; i += 1) await world.clock.advance(30_000);
  await follow.idle();
  const told = texts(world, true);
  assert.equal(told.length, 2, told.join("\n---\n"));
  assert.ok(told[0]?.includes("这次代审没有完成（失败），没有合入"), told[0]);
  assert.ok(told[1]?.includes("Bob 的代审还没有结束"), told[1]);
  assert.deepEqual(world.store.reviewDelegation.askerFollows(), []);
});

test("O10c the hour is counted from the stored deadline: a worker that starts half way through it reads on for the rest, one that starts after it reads once", async () => {
  const half = handoffWorld();
  const follow = overdueFollow(half, -1800); // (the deadline was half an hour ago)
  const port = half.deps.claw.workItems as { requesterView: typeof half.deps.claw.workItems.requesterView };
  port.requesterView = () => Promise.reject(new ClawError(503));
  assert.equal(follow.resume(), 1);
  for (let i = 0; i < 40; i += 1) await half.clock.advance(30_000); // (twenty minutes of the thirty that are left)
  assert.deepEqual(texts(half, true), []);
  for (let i = 0; i < 24; i += 1) await half.clock.advance(30_000);
  await follow.idle();
  assert.equal(texts(half, true).length, 1);
  assert.deepEqual(half.store.reviewDelegation.askerFollows(), []);

  const late = handoffWorld();
  const after = overdueFollow(late, -2 * 3600); // (two hours ago: no worker was running in that hour)
  const lateView = late.deps.claw.workItems as { requesterView: typeof late.deps.claw.workItems.requesterView };
  let asked = 0;
  lateView.requesterView = () => {
    asked += 1;
    return Promise.reject(new ClawError(503));
  };
  assert.equal(after.resume(), 1);
  for (let i = 0; i < 40; i += 1) await late.clock.advance(30_000);
  await after.idle();
  assert.equal(asked, 1, "one read");
  const told = texts(late, true);
  assert.equal(told.length, 1, told.join("\n---\n"));
  assert.ok(told[0]?.includes("Bob 的代审还没有结束"), told[0]);
  assert.deepEqual(late.store.reviewDelegation.askerFollows(), []);
});

test("O11 a chat that cannot be written to does not make a view unread: the rows go after the tries", async () => {
  const world = handoffWorld();
  const follow = overdueFollow(world);
  const restore = failSends(world, ALICE_DM);
  try {
    assert.equal(follow.resume(), 1);
    for (let i = 0; i < 60; i += 1) await world.clock.advance(30_000);
    await follow.idle();
  } finally {
    restore();
  }
  assert.deepEqual(texts(world, true), [], "nothing could be said");
  assert.deepEqual(world.store.reviewDelegation.askerFollows(), [], "and the follow is not kept for ever");
});

test("O12 a result that cannot be said does not keep the follow past its deadline: not one that ended beside an open review, not one that ended alone", async () => {
  // (typed requests, whose end is news: item-1 ended, item-2 is still open at the deadline, and every send into the chat fails)
  const world = handoffWorld();
  world.claw.views.set("item-1", [DONE]);
  world.claw.views.set("item-2", [{ status: "in_progress", prUrl: LINK }]);
  storedFollow(world, "item-1", 12, "item-1", -60, false);
  storedFollow(world, "item-2", 13, "item-1", -60, false);
  const restore = failSends(world, ALICE_DM);
  try {
    assert.equal(followOf(world).resume(), 2);
    for (let i = 0; i < 60; i += 1) await world.clock.advance(30_000);
    await world.service.idle();
  } finally {
    restore();
  }
  assert.deepEqual(world.store.reviewDelegation.askerFollows(), [], "both rows went with the deadline");

  // (every review ended and nothing could be said: kept for the next worker while the deadline is ahead, let go after it)
  const alone = handoffWorld();
  alone.claw.views.set("item-1", [DONE]);
  const stop = failSends(alone, ALICE_DM);
  try {
    storedFollow(alone, "item-1", 12, "item-1", 3600, false);
    const first = followOf(alone);
    assert.equal(first.resume(), 1);
    for (let i = 0; i < 40; i += 1) await alone.clock.advance(30_000);
    await first.idle();
    assert.equal(alone.store.reviewDelegation.askerFollows().length, 1, "kept: the deadline is an hour ahead");
    await alone.clock.advance(2 * 3600_000);
    const next = followOf(alone);
    assert.equal(next.resume(), 1);
    for (let i = 0; i < 40; i += 1) await alone.clock.advance(30_000);
    await next.idle();
  } finally {
    stop();
  }
  assert.deepEqual(alone.store.reviewDelegation.askerFollows(), [], "let go: the deadline is past");
});

test("O12b the say's tries are bounded by the stored deadline too: a worker that starts after the hour tries once more and lets go", async () => {
  // (a view that is read, a result to say, every send fails; the follow's deadline was two hours ago)
  const failed = handoffWorld();
  const first = { n: 0 };
  const stop = failSends(failed, ALICE_DM, first);
  try {
    const follow = overdueFollow(failed, -2 * 3600);
    assert.equal(follow.resume(), 1);
    for (let i = 0; i < 40; i += 1) await failed.clock.advance(30_000);
    await follow.idle();
  } finally {
    stop();
  }
  assert.ok(first.n <= 3, `${String(first.n)} sends`);
  assert.deepEqual(failed.store.reviewDelegation.askerFollows(), []);

  // (the reviews ended, typed requests, whose end is news; the same)
  const ended = handoffWorld();
  ended.claw.views.set("item-1", [DONE]);
  const second = { n: 0 };
  const stopped = failSends(ended, ALICE_DM, second);
  try {
    storedFollow(ended, "item-1", 12, "item-1", -2 * 3600, false);
    const follow = followOf(ended);
    assert.equal(follow.resume(), 1);
    for (let i = 0; i < 40; i += 1) await ended.clock.advance(30_000);
    await follow.idle();
  } finally {
    stopped();
  }
  assert.ok(second.n <= 3, `${String(second.n)} sends`);
  assert.deepEqual(ended.store.reviewDelegation.askerFollows(), []);
});
