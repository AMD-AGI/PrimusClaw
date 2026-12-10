// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A request in a group chat read by a decision model, through the real review service: the reader is the real
 * `DecisionIntentReader` over a scripted decision model, and what it decides is held to the message just as the model that
 * writes JSON is (`intent-check.ts`, `request.ts`). The requests are the ones the worker has always been asked.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { silentLogger, type IntentReader, type RosterMember } from "@primusclaw/personal-agent";

import { answersOf, type Asked, type Script } from "../../../../test-support/decision-script.js";
import { MEMBERS } from "../../../../test-support/review-requests.js";
import {
  ALICE,
  CONV,
  groupMessage,
  reviewWorld,
  saidIn,
  type ReviewWorld,
} from "../../../../test-support/review-world.js";
import { DecisionIntentReader } from "../../src/github/decision-reader.js";
import { SystemOneClient } from "../../src/github/system-one.js";

const PR = "AMD-AGI/Hyperloom#12";
const WEILEI: RosterMember = {
  channelUserId: "29:wl",
  userId: "aad-wl",
  name: "Wei Lei",
  givenName: "Wei",
  surname: "Lei",
  email: "weilei@example.com",
  userPrincipalName: "weilei@example.com",
};
const SURE: Script = { asks_review: 0.99, asks_merge: 0.99, pull_1: 0.99, reviewer: ["person_1", 0.95] };

interface Rig {
  readonly world: ReviewWorld;
  readonly decisions: Asked[];
  readonly written: string[];
}

/** A group whose member list has Wei Lei, who is connected and has said reviews for colleagues may be asked of them. */
function rig(
  script: Script,
  live: boolean,
  options: { readonly down?: boolean; readonly written?: Record<string, unknown> } = {},
): Rig {
  const decisions: Asked[] = [];
  const written: string[] = [];
  const client = new SystemOneClient({
    baseUrl: "https://llm.example.invalid/v1",
    model: "decider",
    logger: silentLogger,
    fetch: (_url, init) => {
      const asked = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Asked;
      decisions.push(asked);
      return Promise.resolve(
        options.down === true
          ? new Response("", { status: 503 })
          : Response.json({ answers: answersOf(asked, script) }),
      );
    },
  });
  const model = options.written ?? { intent: "review_merge", reviewer: "weilei", prs: [PR], model: "" };
  const current: IntentReader = {
    read: () => {
      written.push("intent");
      return Promise.resolve(model);
    },
    readMode: () => Promise.resolve(undefined),
    readAnswer: () => Promise.resolve(undefined),
  };
  const live_ = live ? (["review_intent"] as const) : [];
  const intent = new DecisionIntentReader({ client, current, live: new Set(live_), logger: silentLogger });
  const world = reviewWorld(["AMD-AGI"], { rosters: { [CONV]: [...MEMBERS, WEILEI] }, intent });
  world.identity.know("aad-wl", "u-wl", "wl-gh", true);
  world.link("aad-wl", "Wei Lei", "ak-wl");
  world.bound.add("aad-wl");
  return { world, decisions, written };
}

async function ask(world: ReviewWorld, text: string): Promise<boolean> {
  const message = groupMessage(text, ALICE, []);
  return world.service.request({
    message,
    text: message.text,
    sender: ALICE,
    conversation: world.surface.conversation(message.conversation),
    scope: CONV,
    lang: () => "zh",
  });
}

const started = (world: ReviewWorld) =>
  world.started.map((s) => [s.turn.actingAs, s.turn.reviewOnly, s.turn.reviewTarget.number] as const);

test("a review asked of a person written by name, with no mention, is read by the decision model and starts as them", async () => {
  const r = rig(SURE, true);
  assert.equal(await ask(r.world, `请 weilei 帮我 review ${PR}`), true);
  assert.deepEqual(started(r.world), [["u-wl", true, 12]]);
  assert.deepEqual(r.written, []); // (the model that writes JSON was not asked: one call fewer)
  assert.equal(r.decisions.length, 1);
  assert.equal(r.decisions[0]?.state, `请 weilei 帮我 review ${PR}`);
});

test("a review only is not a merge, whatever the decision model says of merging", async () => {
  const r = rig({ ...SURE, asks_merge: 1 }, true); // (it reads a merge into "请 weilei 帮我 review <PR>")
  await ask(r.world, `请 weilei 帮我 review ${PR}`);
  assert.deepEqual(started(r.world), [["u-wl", true, 12]]); // (the words say a review only: never merged)
});

for (const [name, merge, reviewOnly] of [
  ["a merge asked for plainly", 0.97, false],
  ["a merge it is not sure of is a review only", 0.96, true],
] as const) {
  test(`a request the words do not settle is a merge only when the decision model is sure (${name})`, async () => {
    const r = rig({ ...SURE, asks_merge: merge }, true);
    await ask(r.world, `weilei 能帮我看看 ${PR} 吗`);
    assert.deepEqual(started(r.world), [["u-wl", reviewOnly, 12]]);
    assert.deepEqual(r.written, []);
  });
}

test("a pull request named in passing is not reviewed: the decision model says which the request is about", async () => {
  const r = rig({ ...SURE, pull_2: 0.01 }, true);
  const other = "AMD-AGI/Hyperloom#10";
  assert.equal(await ask(r.world, `请 weilei 帮我 review 合入 ${PR}，${other} 已经合了`), true);
  assert.deepEqual(started(r.world), [["u-wl", false, 12]]); // (the words alone read both pull requests)
  assert.deepEqual(r.written, []);
  assert.deepEqual(Object.keys(r.decisions[0]?.questions ?? {}).slice(2, 4), ["pull_1", "pull_2"]);
});

test("a decision model that cannot be reached leaves the request to the model that writes JSON", async () => {
  const r = rig(SURE, true, { down: true });
  await ask(r.world, `请 weilei 帮我 review 合入 ${PR}`);
  assert.deepEqual(started(r.world), [["u-wl", false, 12]]);
  assert.deepEqual(r.written, ["intent"]);
});

test("a name that fits several members is left to the model that writes JSON, which asks which", async () => {
  const r = rig(SURE, true, { written: { intent: "review_merge", reviewer: "Carol", prs: [PR], model: "" } });
  await ask(r.world, `请 Carol 帮我 review 合入 ${PR}`);
  assert.deepEqual(r.world.started, []);
  assert.deepEqual(r.written, ["intent"]);
  assert.ok(saidIn(r.world.surface, CONV).includes("有不止一位叫「Carol」的成员"), saidIn(r.world.surface, CONV));
  assert.deepEqual(Object.keys(r.decisions[0]?.questions ?? {}), ["asks_review", "asks_merge", "pull_1"]);
});

test("a message that is not a request is chat, with no model to write JSON asked", async () => {
  const r = rig({ asks_review: 0.01 }, true);
  assert.equal(await ask(r.world, `${PR} 的 CI 红了，weilei 知道原因`), false);
  assert.deepEqual(r.written, []);
  assert.deepEqual(r.world.started, []);
});

test("in shadow the review is the one the model that writes JSON reads, whatever the decision model says", async () => {
  const text = `请 weilei 帮我 review 合入 ${PR}`;
  const alone = rig(SURE, false);
  // (a decision model that disagrees: it reads no request at all)
  const shadowed = rig({ asks_review: 0 }, false);
  await ask(alone.world, text);
  await ask(shadowed.world, text);
  assert.deepEqual(started(shadowed.world), started(alone.world));
  assert.deepEqual(started(alone.world), [["u-wl", false, 12]]);
  assert.deepEqual(
    shadowed.world.started.map((s) => s.prompt),
    alone.world.started.map((s) => s.prompt),
  );
  assert.deepEqual(shadowed.written, ["intent"]);
  assert.equal(shadowed.decisions.length, 1);
});
