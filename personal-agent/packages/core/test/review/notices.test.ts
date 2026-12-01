// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the people a review needs are told (`github_review.py`'s notices): the reviewer that a review only was asked of them;
 * a reviewer without GitHub, once a day, and the asker where they asked, also when no 1:1 chat can be opened; an asker
 * without a key of their own, in a 1:1 chat, that the steps are right above.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ALICE,
  CONV,
  PR,
  groupMessage,
  reviewWorld,
  saidIn,
  withItems,
  type ReviewWorld,
} from "../../../../test-support/review-world.js";

async function ask(world: ReviewWorld, text: string, kind: "group" | "personal" = "group"): Promise<void> {
  const message = groupMessage(text, ALICE, kind === "group" ? undefined : [], "g1", kind);
  await world.service.request({
    message,
    text: message.text,
    sender: ALICE,
    conversation: world.surface.conversation(message.conversation),
    scope: kind === "group" ? CONV : "",
    lang: () => "zh",
  });
}

test("the reviewer is not told, line by line, that a review was asked of them and started: Claw sums it up for them", async () => {
  const world = reviewWorld();
  withItems(world, { seqFrom: 4 });
  await ask(world, `请 {Bob} 帮我 review ${PR}`);
  assert.equal(saidIn(world.surface, "personal:aad-b"), "");
  // (the item is made all the same: it is on Bob's board, where Claw's summary counts it)
  assert.equal(world.claw.calls.filter((c) => c[0] === "startReviews").length, 1);
});

test("a reviewer without github who cannot be reached is asked for where the request was made, by the step left", async () => {
  const world = reviewWorld();
  world.identity.know("aad-b", "u-bob", null);
  (world.surface as unknown as { reachable: Set<string> }).reachable = new Set(["aad-a"]);
  await ask(world, `请 {Bob} 帮我 review 合入 ${PR}`);
  const said = saidIn(world.surface, CONV);
  assert.ok(
    said.includes(
      "Bob 还不能被我代审：还差第 2 步「发 `/github bind` 连接 GitHub」（共 3 步：1. 连接 Primus 账号；2. 发 `/github bind` 连接 GitHub；3. 发 `/github auto-merge on` 开启代审授权），所以没有开始 review。我没能私信 Bob；请 Bob 在 1:1 里给我发任意一条消息，我会告诉 TA 剩下的步骤，全部完成后我会在这个群里告诉你。",
    ),
    said,
  );
  assert.equal(world.started.length, 0);
});

test("in a 1:1 chat the asker hears which step the reviewer has left and that the news comes back here", async () => {
  const world = reviewWorld();
  world.identity.know("aad-b", "u-bob", null);
  await ask(world, `请 Bob 帮我 review 合入 ${PR}`, "personal");
  const said = saidIn(world.surface, "personal:aad-a");
  assert.ok(
    said.includes(
      "还差第 2 步「发 `/github bind` 连接 GitHub」（共 3 步：1. 连接 Primus 账号；2. 发 `/github bind` 连接 GitHub；3. 发 `/github auto-merge on` 开启代审授权），所以没有开始 review。我已私信 TA 这几步；TA 每完成一步我会提示下一步，全部完成后我会在这里告诉你，点一下就能按原请求重新发起。",
    ),
    said,
  );
  const bob = saidIn(world.surface, "personal:aad-b");
  assert.ok(bob.includes("Alice asked me to review and merge") && !bob.includes("in a group chat"), bob);
});

test("in a 1:1 chat an asker without a key is told the steps are right above", async () => {
  const world = reviewWorld();
  world.store.links.unlink("aad-a");
  world.store.references.saveReference("aad-a", { conversation: { id: "personal:aad-a" } });
  await ask(world, `请 Bob 帮我 review 合入 ${PR}`, "personal");
  const said = saidIn(world.surface, "personal:aad-a");
  assert.ok(said.includes("连接方式见上；完成后请再发一次。"), said);
  assert.ok(world.said.askLink.some((s) => s.startsWith("aad-a:You asked me to have a colleague review and merge")));
});

test("a reviewer whose chat refuses the notice does not stop the review", async () => {
  const world = reviewWorld();
  withItems(world);
  const surface = world.surface;
  const open = surface.conversation.bind(surface);
  surface.conversation = (ref) => {
    const conversation = open(ref);
    if (ref.id === "personal:aad-b") conversation.send = () => Promise.reject(new Error("Teams refused it"));
    return conversation;
  };
  await ask(world, `请 {Bob} 帮我 review 合入 ${PR}`);
  assert.equal(world.claw.calls.filter((c) => c[0] === "startReviews").length, 1);
  assert.ok(saidIn(world.surface, CONV).includes("收到"), saidIn(world.surface, CONV));
});

test("a reason the worker has no words for is said as a missing subscription", async () => {
  const world = reviewWorld();
  withItems(world);
  (world.deps.host as { reviewerReach?: (id: string) => Promise<string> }).reviewerReach = () =>
    Promise.resolve("something_new");
  await ask(world, `请 {Bob} 帮我 review 合入 ${PR}`);
  const said = saidIn(world.surface, CONV);
  assert.ok(said.includes("Bob 现在收不到") && said.includes("通知订阅还没开通"), said);
});

test("a waiting review with no number from claw says how to answer by any number", async () => {
  const world = reviewWorld();
  withItems(world, { seqFrom: 0 });
  world.claw.views.set("item-1", [{ status: "waiting_for_reviewer", waitingFor: "confirm_merge", verdict: "approve" }]);
  await ask(world, `请 {Bob} 帮我 review 合入 ${PR}`);
  for (let i = 0; i < 3; i += 1) await world.clock.advance(30_000);
  const bob = saidIn(world.surface, "personal:aad-b");
  assert.ok(
    bob.includes(`Alice请你代审的 ${PR} 在等你确认。`) &&
      bob.includes("直接回复「批准 #编号」确认、「拒绝 #编号」不同意。"),
    bob,
  );
});

test("an asker whose key claw did not take and whose chat cannot be opened is told nothing more", async () => {
  const world = reviewWorld();
  const message = groupMessage(`请 {Bob} 帮我 review 合入 ${PR}`);
  const conversation = world.surface.conversation(message.conversation);
  await world.service.request({
    message,
    text: message.text,
    sender: ALICE,
    conversation,
    scope: CONV,
    lang: () => "zh",
  });
  const [turn] = world.started;
  assert.ok(turn);
  (world.surface as unknown as { reachable: Set<string> }).reachable = new Set(["aad-b"]);
  await world.service.afterTurn(
    turn.review,
    "",
    { moved: false, refusal: { status: 401, code: "invalid_api_key" }, ranModel: "", wrote: [], prSummary: "" },
    conversation,
  );
  assert.deepEqual(world.surface.of("personal:aad-a"), []);
});
