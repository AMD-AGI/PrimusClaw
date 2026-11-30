// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Which changes of a review someone else runs its asker is told of at once (`isNewsStage`, `AskerFollow.note`): an end, a failure, a wait for the
 * reviewer and a conclusion that asks something of the author (changes requested, a comment). Not that the review waits for a slot, that it
 * started, or an approval that is not merged yet: the end's line carries the conclusion within minutes. The reviewer is not told, line by line,
 * that a review was asked of them, started or ended (Claw sums it up, `claw/packages/api/src/assistant/review-digest.ts`); what waits for them
 * is still told with its card.
 *
 *   N1 the stage keys that are news, and the ones that are not
 *   N2 a review that waited for a slot, started and approved is told once, at its end; its reviewer hears nothing
 *   N3 changes requested and a comment are told as they come, then the end
 *   N4 a review that waits for its reviewer is told, and the reviewer still gets the card that asks them
 *   N5 a failed review is told
 *   N6 of several, an approval that was not told still counts as a conclusion in the message that tells another's
 *   N7 news held for the next message is let go when the review moves on to what is not news
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { isNewsStage } from "../../src/review/progress.js";
import {
  ALICE_DM,
  handBack,
  handoffEvent,
  handoffWorld,
  type HandoffWorld,
} from "../../../../test-support/review-world.js";

const PR2 = "AMD-AGI/Hyperloom#13";
const LINK = "https://github.com/AMD-AGI/Hyperloom/pull/12";
const DONE = { status: "done", prUrl: LINK, verdict: "approve", merged: true };

const asker = (world: HandoffWorld) =>
  world.surface
    .of(ALICE_DM)
    .flatMap((r) => (r.op === "send" && r.message.body.type === "text" ? [r.message.body.text] : []))
    .filter((t) => t.includes("（Bob 代审）") || t.includes("Bob 代审进度"));
const reviewer = (world: HandoffWorld) =>
  world.surface.outbox
    .filter((r) => r.conversation !== ALICE_DM)
    .flatMap((r) => ("message" in r && r.message.body.type === "text" ? [r.message.body.text] : []));

test("N1 an end, a failure, a wait and the conclusions that ask the author are news; a slot, a start and an approval are not", () => {
  for (const stage of [
    "end:done:approve:1",
    "end:stopped::0",
    "failed",
    "wait:approve:confirm_merge",
    "wait::reviewer",
    "verdict:request_changes",
    "verdict:comment",
  ])
    assert.equal(isNewsStage(stage), true, stage);
  for (const stage of ["", "queued", "started", "verdict:approve", "verdict:", "verdict:approved", "ended", "waiting"])
    assert.equal(isNewsStage(stage), false, stage);
});

test("N2 a review that waited for a slot, started and approved is told once, at its end; its reviewer hears nothing", async () => {
  const world = handoffWorld({ seqFrom: 1, queueAfter: 0, queueReason: "too_many_requested_reviews" });
  world.claw.views.set("item-1", [
    { status: "queued", prUrl: LINK },
    { status: "in_progress", prUrl: LINK },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    DONE,
  ]);
  await handBack(world, handoffEvent());
  assert.deepEqual(asker(world), ["AMD-AGI/Hyperloom#12（Bob 代审）：结论：批准，已合入\n" + LINK]);
  assert.deepEqual(reviewer(world), []);
  assert.deepEqual(world.store.reviewDelegation.askerFollows(), [], "and the follow ended with it");
});

for (const verdict of ["request_changes", "comment"]) {
  test(`N3 ${verdict} is told as it comes, then the end`, async () => {
    const world = handoffWorld();
    world.claw.views.set("item-1", [
      { status: "in_progress", prUrl: LINK },
      { status: "in_progress", prUrl: LINK, verdict },
      { status: "in_progress", prUrl: LINK, verdict },
      { status: "in_progress", prUrl: LINK, verdict },
      { status: "in_progress", prUrl: LINK, verdict },
      { status: "done", prUrl: LINK, verdict, merged: false },
    ]);
    await handBack(world, handoffEvent());
    const words = verdict === "comment" ? "评论" : "要求修改";
    assert.deepEqual(asker(world), [
      `AMD-AGI/Hyperloom#12（Bob 代审）：结论：${words}\n${LINK}`,
      `AMD-AGI/Hyperloom#12（Bob 代审）：结论：${words}，没有合入\n${LINK}`,
    ]);
    assert.deepEqual(reviewer(world), []);
  });
}

test("N4 a review that waits for its reviewer is told to the asker, and the reviewer still gets the card that asks them", async () => {
  const world = handoffWorld();
  world.claw.views.set("item-1", [
    { status: "in_progress", prUrl: LINK },
    { status: "waiting_for_reviewer", prUrl: LINK, verdict: "approve", waitingFor: "confirm_merge" },
    { status: "waiting_for_reviewer", prUrl: LINK, verdict: "approve", waitingFor: "confirm_merge" },
    DONE,
  ]);
  await handBack(world, handoffEvent());
  const told = asker(world);
  assert.equal(told.length, 2, told.join("\n---\n"));
  assert.ok(told[0]?.includes("结论：批准，合入在等 Bob 确认"), told[0]);
  assert.ok(told[1]?.includes("结论：批准，已合入"), told[1]);
  assert.deepEqual(
    reviewer(world).map((t) => t.includes("在等你确认")),
    [true],
    "the reviewer's own wait is told, once",
  );
});

test("N5 a failed review is told", async () => {
  const world = handoffWorld();
  world.claw.views.set("item-1", [
    { status: "in_progress", prUrl: LINK },
    { status: "waiting_for_reviewer", prUrl: LINK, waitingFor: "failed" },
  ]);
  await handBack(world, handoffEvent());
  const told = asker(world);
  assert.equal(told.length, 1);
  assert.ok(told[0]?.includes("这次代审没有完成（失败），没有合入"), told[0]);
});

test("N6 of several, an approval that was not told still counts as a conclusion in the message that tells another's", async () => {
  const world = handoffWorld();
  world.claw.views.set("item-1", [
    { status: "in_progress", prUrl: LINK },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    DONE,
  ]);
  world.claw.views.set("item-2", [
    { status: "in_progress", prUrl: "" },
    { status: "in_progress", prUrl: "", verdict: "request_changes" },
    { status: "in_progress", prUrl: "", verdict: "request_changes" },
    { status: "in_progress", prUrl: "", verdict: "request_changes" },
    { status: "in_progress", prUrl: "", verdict: "request_changes" },
    { status: "in_progress", prUrl: "", verdict: "request_changes" },
    { status: "done", prUrl: "", verdict: "request_changes", merged: false },
  ]);
  await handBack(world, handoffEvent({ prs: ["AMD-AGI/Hyperloom#12", PR2] }));
  assert.deepEqual(asker(world), [
    "Bob 代审进度（2 个 PR：2 个有结论，0 个已结束）：\n" +
      "- AMD-AGI/Hyperloom#13：结论：要求修改  https://github.com/AMD-AGI/Hyperloom/pull/13",
    "Bob 代审进度（2 个 PR：2 个有结论，2 个已结束）：\n" +
      `- AMD-AGI/Hyperloom#12：结论：批准，已合入  ${LINK}\n` +
      "- AMD-AGI/Hyperloom#13：结论：要求修改，没有合入  https://github.com/AMD-AGI/Hyperloom/pull/13",
  ]);
});

test("N7 news held for the next message is let go when the review moves on to what is not news", async () => {
  const world = handoffWorld();
  world.claw.views.set("item-1", [
    { status: "in_progress", prUrl: LINK },
    { status: "in_progress", prUrl: LINK, verdict: "request_changes" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    { status: "in_progress", prUrl: LINK, verdict: "approve" },
    DONE,
  ]);
  await handBack(world, handoffEvent());
  assert.deepEqual(
    asker(world).map((t) => t.split("\n")[0]),
    ["AMD-AGI/Hyperloom#12（Bob 代审）：结论：批准，已合入"],
  );
});
