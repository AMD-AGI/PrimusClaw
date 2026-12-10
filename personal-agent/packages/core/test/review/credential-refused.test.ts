// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * GitHub refusing the reviewer's own GitHub connection (Claw answers `reviewer_credential_refused`, 401/403 of GitHub on the pull request
 * check): the asker is told it is not an outage and that the reviewer has to reconnect; the reviewer is sent the fixed steps in their own
 * chat, once a day, in both languages. A real outage (`pr_check_unavailable`) is still told as one, and sends the reviewer nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { ReviewsRefused, silentLogger } from "../../src/index.js";
import { credentialRefusedNotice, credentialRefusedText } from "../../src/locales/review-credential.js";
import { PublicErrorLog } from "../../src/public-error/public-error-log.js";
import { batchRefusal, credentialRefusedOf } from "../../src/review/refusals.js";
import { SeededRandom } from "../../../../test-support/random.js";
import { bobUnreachable } from "./held-world.js";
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

const errors = new PublicErrorLog(silentLogger, new SeededRandom(1));
const BOB_DM = "personal:aad-b";
const ALICE_DM = "personal:aad-a";

const refusedBy = (status: number | undefined, owner = "AMD-AGI"): ReviewsRefused =>
  new ReviewsRefused(403, "reviewer_credential_refused", "said in English by Claw", {
    pr: { owner, repo: "Hyperloom", number: 12 },
    reason: "github_error",
    ...(status === undefined ? {} : { github_status: status }),
    reviewer: { user_id: "u-bob", name: "Bob" },
  });

test("the asker is told whose connection GitHub refused, that it is no outage, and that asking again does not help", () => {
  assert.equal(
    batchRefusal(refusedBy(403), "Bob", 2, errors),
    "GitHub 拒绝了 Bob 连接的 GitHub 授权（HTTP 403），所以一个也没有开始 review。这不是 GitHub 或身份服务的故障，重试没有用：要等 Bob 先重新连接 GitHub。",
  );
  assert.equal(
    batchRefusal(refusedBy(401), "Bob", 1, errors, true),
    "GitHub 拒绝了你连接的 GitHub 授权（HTTP 401），所以没有开始 review。这不是 GitHub 或身份服务的故障，重试没有用：要先重新连接 GitHub。",
  );
  // (without a status, none is claimed)
  assert.equal(
    batchRefusal(refusedBy(undefined), "Bob", 1, errors),
    "GitHub 拒绝了 Bob 连接的 GitHub 授权，所以一个也没有开始 review。这不是 GitHub 或身份服务的故障，重试没有用：要等 Bob 先重新连接 GitHub。",
  );
  // ... and an outage is still one.
  assert.equal(
    batchRefusal(new ReviewsRefused(503, "pr_check_unavailable", "", {}), "Bob", 1, errors),
    "我暂时没法向 GitHub 确认这些 PR（GitHub 或身份服务暂时不可用），所以一个也没有开始。请稍后再试。",
  );
});

test("what Claw says of the refusal is read as it is: the status, and the organization only when it looks like one", () => {
  assert.deepEqual(credentialRefusedOf(refusedBy(403).data), { status: 403, org: "AMD-AGI" });
  assert.deepEqual(credentialRefusedOf(refusedBy(undefined, "other-org").data), { status: null, org: "other-org" });
  assert.deepEqual(credentialRefusedOf(refusedBy(403, "not an org\nlogin").data), { status: 403, org: "AMD-AGI" });
  assert.deepEqual(credentialRefusedOf({ github_status: "403", pr: "AMD-AGI/x#1" }), { status: null, org: "AMD-AGI" });
});

function itemsWorld(): ReviewWorld {
  const world = reviewWorld();
  withItems(world);
  return world;
}

async function ask(world: ReviewWorld, id = "g1"): Promise<void> {
  const message = groupMessage(`请 {Bob} 帮我 review 合入 ${PR}`, ALICE, undefined, id);
  await world.service.request({
    message,
    text: message.text,
    sender: ALICE,
    conversation: world.surface.conversation(message.conversation),
    scope: CONV,
    lang: () => "zh",
  });
}

test("a request asked of Bob whose connection GitHub refused starts nothing, tells the group, and sends Bob the steps once a day", async () => {
  const world = itemsWorld();
  world.claw.refuse.set(PR.toLowerCase(), [
    403,
    "reviewer_credential_refused",
    { reason: "github_error", github_status: 403 },
  ]);
  await ask(world);
  assert.deepEqual(world.started, []);
  const notice = credentialRefusedNotice({ asker: "Alice", pulls: PR, status: 403, org: "AMD-AGI" });
  assert.equal(saidIn(world.surface, BOB_DM), notice);
  assert.equal(
    saidIn(world.surface, CONV),
    "GitHub 拒绝了 Bob 连接的 GitHub 授权（HTTP 403），所以一个也没有开始 review。这不是 GitHub 或身份服务的故障，重试没有用：要等 Bob 先重新连接 GitHub。\n\n我已私信 Bob 说明修复步骤；TA 处理好后请再 @ 我一次。",
  );
  assert.equal(saidIn(world.surface, ALICE_DM), "", "the asker is not sent the reviewer's steps");
  // The same day again: the group is told as before, and Bob is not sent them twice.
  await ask(world, "g2");
  assert.equal(saidIn(world.surface, BOB_DM), notice);
  assert.equal(
    world.claw.calls.filter((c) => c[0] === "startReviews").length,
    2,
    "each ask is made to Claw: nothing is remembered as refused",
  );
});

test("when Bob cannot be written to, the asker is told what Bob can do instead", async () => {
  const world = itemsWorld();
  world.claw.refuse.set(PR.toLowerCase(), [
    403,
    "reviewer_credential_refused",
    { reason: "github_error", github_status: 401 },
  ]);
  bobUnreachable(world);
  await ask(world);
  assert.equal(saidIn(world.surface, BOB_DM), "");
  assert.equal(
    saidIn(world.surface, CONV),
    "GitHub 拒绝了 Bob 连接的 GitHub 授权（HTTP 401），所以一个也没有开始 review。这不是 GitHub 或身份服务的故障，重试没有用：要等 Bob 先重新连接 GitHub。\n\n我没能私信 Bob；请 Bob 在 1:1 里给我发 `/github bind` 重新连接（如果我说已经连接，先发 `/github unbind`，再发 `/github bind`；`/github unbind` 会同时关掉自动合入，原来开着的话，连好后再发一次 `/github auto-merge on`），之后你再 @ 我一次。",
  );
});

test("an outage of GitHub or the identity service is told as one, and Bob is sent nothing", async () => {
  const world = itemsWorld();
  world.claw.refuseAll = new ReviewsRefused(503, "pr_check_unavailable", "", {});
  await ask(world);
  assert.equal(
    saidIn(world.surface, CONV),
    "我暂时没法向 GitHub 确认这些 PR（GitHub 或身份服务暂时不可用），所以一个也没有开始。请稍后再试。",
  );
  assert.equal(saidIn(world.surface, BOB_DM), "");
});

test("the steps name the organization that owns the pull request", async () => {
  const world = reviewWorld(["Other-Org"]);
  withItems(world);
  world.claw.refuse.set("other-org/hyperloom#12", [
    403,
    "reviewer_credential_refused",
    { reason: "github_error", github_status: 403 },
  ]);
  const message = groupMessage("请 {Bob} 帮我 review 合入 Other-Org/Hyperloom#12", ALICE, undefined, "g1");
  await world.service.request({
    message,
    text: message.text,
    sender: ALICE,
    conversation: world.surface.conversation(message.conversation),
    scope: CONV,
    lang: () => "zh",
  });
  const dm = saidIn(world.surface, BOB_DM);
  assert.ok(dm.includes("if Other-Org is listed under organization SSO, click Authorize next to Other-Org."), dm);
  assert.ok(dm.includes("如果组织 SSO 下列出了 Other-Org，点 Other-Org 旁边的 Authorize。"), dm);
  assert.ok(!dm.includes("AMD-AGI"), dm);
});

test("a review of the asker's own whose connection GitHub refused gets the steps in the asker's chat", async () => {
  const world = itemsWorld();
  world.github.defaultAuthor = "carol-gh"; // (written by someone else than the reviewer, who is the asker here)
  world.identity.know("aad-a", "u-alice", "alice-gh", true);
  world.claw.refuse.set(PR.toLowerCase(), [
    403,
    "reviewer_credential_refused",
    { reason: "github_error", github_status: 403 },
  ]);
  const message = groupMessage(`帮我 review 合入 ${PR}`, ALICE, [], "d1", "personal");
  await world.service.request({
    message,
    text: message.text,
    sender: ALICE,
    conversation: world.surface.conversation(message.conversation),
    scope: "",
    lang: () => "zh",
  });
  assert.deepEqual(world.started, []);
  const said = saidIn(world.surface, ALICE_DM);
  const notice = credentialRefusedNotice({ asker: null, pulls: PR, status: 403, org: "AMD-AGI" });
  assert.ok(said.startsWith(notice), said);
  assert.ok(
    said.endsWith(
      "GitHub 拒绝了你连接的 GitHub 授权（HTTP 403），所以没有开始 review。这不是 GitHub 或身份服务的故障，重试没有用：要先重新连接 GitHub。\n\n修复步骤见上；处理好后请再发一次。",
    ),
    said,
  );
});

test("the steps say the same in both languages, and give no application, page or token Claw does not use", () => {
  const en = credentialRefusedText.in("en");
  const zh = credentialRefusedText.in("zh");
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const [lang, steps] of [
    ["en", en.steps({ org: "AMD-AGI" })],
    ["zh", zh.steps({ org: "AMD-AGI" })],
  ] as const) {
    for (const must of [
      "`/github bind`",
      "`/github unbind`",
      "GitHub CLI",
      "AMD-AGI",
      "Authorize",
      "Settings > Applications > Authorized OAuth Apps > GitHub CLI > Organization access",
    ]) {
      assert.ok(steps.includes(must), `${lang}: ${must}`);
    }
    // (granting organization access mends only an SSO 403; after a 401 the steps send the person back to reconnecting)
    assert.ok(
      steps.includes("403") && steps.includes("401"),
      `${lang}: the route without reconnecting is for a 403 only`,
    );
    // (auto-merge is a standing permission for colleagues: named only as what `/github unbind` turns off, never as a step on its own)
    const unbindLine = steps.split("\n").find((line) => line.includes("`/github unbind` "));
    assert.ok(
      unbindLine?.includes("`/github auto-merge on`"),
      `${lang}: unbind says auto-merge must be turned on again`,
    );
    assert.equal(steps.split("`/github auto-merge on`").length, 2, `${lang}: auto-merge is named once`);
    for (const never of ["Clawy", "Configure SSO", "Tokens", "Personal access tokens (classic)"]) {
      assert.ok(!steps.includes(never), `${lang}: ${never}`);
    }
  }
  assert.ok(!/[一-鿿]/u.test(en.steps({ org: "AMD-AGI" })), "the English steps are English");
  assert.ok(/[一-鿿]/u.test(zh.steps({ org: "AMD-AGI" })), "and the Chinese ones Chinese");
});

test("the notice is the why and the steps, English then Chinese, for a colleague's request and for one's own", () => {
  const en = credentialRefusedText.in("en");
  const zh = credentialRefusedText.in("zh");
  const p = { pulls: "AMD-AGI/Hyperloom#12", status: 403, org: "AMD-AGI" } as const;
  assert.equal(
    credentialRefusedNotice({ ...p, asker: "Alice" }),
    `${en.asked({ asker: "Alice", pulls: p.pulls, status: 403 })}\n\n${en.steps({ org: "AMD-AGI" })}\n\n${zh.asked({ asker: "Alice", pulls: p.pulls, status: 403 })}\n\n${zh.steps({ org: "AMD-AGI" })}`,
  );
  assert.equal(
    en.asked({ asker: "Alice", pulls: p.pulls, status: 403 }),
    "Alice asked me to review and merge AMD-AGI/Hyperloom#12 as you, but GitHub refused your GitHub connection (HTTP 403), so I did nothing. This is not a GitHub outage: asking again will not help until it is fixed.",
  );
  assert.equal(
    zh.own({ pulls: p.pulls, status: null }),
    "GitHub 拒绝了你连接的 GitHub 授权，我没法以你的身份读取 AMD-AGI/Hyperloom#12，所以没有做任何事。这不是 GitHub 故障，重试没有用，要先修好授权。",
  );
  // (a colleague whose name is not known is still named in each language)
  const nameless = credentialRefusedNotice({ ...p, asker: "" });
  assert.ok(nameless.startsWith("A colleague asked me to review and merge"), nameless);
  assert.ok(nameless.includes("\n\n有同事 请我以你的名义 review 合入 AMD-AGI/Hyperloom#12"), nameless);
  assert.ok(
    credentialRefusedNotice({ ...p, asker: null }).startsWith(
      "GitHub refused your GitHub connection (HTTP 403), so I could not read",
    ),
  );
});
