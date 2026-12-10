// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the code reads from a request before any model does, and hands a reader that only classifies it (`RequestFacts`): every
 * pull request the message names, and whom it names as its reviewer, among the people it mentions and the members of the chat
 * whose names it writes. A reader is asked for a choice only where there is one person to choose.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { IntentReader, ListedPerson, RequestFacts, RosterMember, UserRef } from "../../src/index.js";
import { MEMBERS } from "../../../../test-support/review-requests.js";
import {
  ALICE,
  BOB,
  CONV,
  groupMessage,
  reviewWorld,
  type ReviewWorld,
} from "../../../../test-support/review-world.js";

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

interface Seen {
  facts: RequestFacts | undefined;
  people: readonly ListedPerson[] | undefined;
  calls: number;
}

/** A reader that only records what it is handed (and reads no request: the message is chat). */
function recording(members: readonly RosterMember[], seen: Seen): ReviewWorld {
  const intent: IntentReader = {
    read: async (_key, _text, _mentions, _channel, facts) => {
      seen.calls += 1;
      seen.facts = facts;
      seen.people = await facts?.people();
      return { intent: "none" };
    },
    readMode: () => Promise.resolve(undefined),
    readAnswer: () => Promise.resolve(undefined),
  };
  return reviewWorld(["AMD-AGI"], { rosters: { [CONV]: members }, intent });
}

async function ask(world: ReviewWorld, text: string, people: readonly UserRef[] = [BOB]): Promise<void> {
  const message = groupMessage(text, ALICE, people);
  await world.service.request({
    message,
    text: message.text,
    sender: ALICE,
    conversation: world.surface.conversation(message.conversation),
    scope: CONV,
    lang: () => "zh",
  });
}

async function peopleIn(text: string, members: readonly RosterMember[] = MEMBERS) {
  const seen: Seen = { facts: undefined, people: undefined, calls: 0 };
  await ask(recording(members, seen), text);
  assert.equal(seen.calls, 1);
  return seen;
}

test("a person who is mentioned is the one to choose, with the marker the text has them at", async () => {
  const seen = await peopleIn(`请 {Bob} 帮我 review ${PR}`);
  assert.deepEqual(seen.people, [{ reviewer: "29:b", name: "Bob", marker: "⟦0⟧" }]);
  assert.deepEqual(seen.facts?.pulls, [PR]);
});

test("a person written by name, with no mention, is found in the member list as the words stand in the text", async () => {
  const seen = await peopleIn(`请 weilei 帮我 review ${PR}`, [...MEMBERS, WEILEI]);
  assert.deepEqual(seen.people, [{ reviewer: "weilei", name: "Wei Lei", marker: "" }]);
  const twoWords = await peopleIn(`请 Wei Lei 帮我 review ${PR}`, [...MEMBERS, WEILEI]);
  assert.deepEqual(twoWords.people, [{ reviewer: "wei lei", name: "Wei Lei", marker: "" }]);
});

test("a name written and the same person mentioned are one person: the mention", async () => {
  const seen = await peopleIn(`bob 请 {Bob} 帮我 review ${PR}`);
  assert.deepEqual(seen.people, [{ reviewer: "29:b", name: "Bob", marker: "⟦0⟧" }]);
});

test("everyone the message names is listed, so that a request that names several is not read by choosing one", async () => {
  const seen = await peopleIn(`请 {Bob} 帮我 review ${PR}，cc Lin Mei`);
  assert.deepEqual(
    seen.people?.map((p) => p.name),
    ["Bob", "Lin, Mei"],
  );
});

test("no one named is no one listed", async () => {
  const seen = await peopleIn(`请 Zed 帮我 review ${PR}`);
  assert.deepEqual(seen.people, []);
});

test("a name that fits several members of the chat cannot be told apart: no list at all", async () => {
  const seen = await peopleIn(`请 Carol 帮我 review ${PR}`);
  assert.equal(seen.people, undefined);
});

test("a member list that cannot be read leaves what the text writes unknown: no list at all", async () => {
  const seen: Seen = { facts: undefined, people: undefined, calls: 0 };
  const intent: IntentReader = {
    read: async (_key, _text, _mentions, _channel, facts) => {
      seen.calls += 1;
      seen.people = await facts?.people();
      return { intent: "none" };
    },
    readMode: () => Promise.resolve(undefined),
    readAnswer: () => Promise.resolve(undefined),
  };
  const world = reviewWorld(["AMD-AGI"], { intent }); // (no member list for the group: Teams could not give it)
  await ask(world, `请 {Bob} 帮我 review ${PR}，cc Lin Mei`);
  assert.equal(seen.calls, 1);
  assert.equal(seen.people, undefined); // (Lin Mei may be a second reviewer; with the list unread, no one can tell)
});

for (const [name, text, model] of [
  ["a model field", `请 {Bob} 帮我 review ${PR} model: claude-opus-5.5`, "claude-opus-5.5"],
  ["a model field in chinese", `请 {Bob} 帮我 review ${PR} 模型：gpt-6-luna`, "gpt-6-luna"],
  ["no model", `请 {Bob} 帮我 review ${PR}`, ""],
  ["用 X", `请 {Bob} 用 gpt-6-luna 帮我 review ${PR}`, undefined],
  ["the word model", `请 {Bob} 帮我 review ${PR}，看看 model 的部分`, undefined],
] as const) {
  test(`the model a request writes is read from the asker's words (${name})`, async () => {
    const seen = await peopleIn(text);
    assert.equal(seen.facts?.model, model);
  });
}

test("a model a quoted message writes is not the model the asker asks for", async () => {
  const seen: Seen = { facts: undefined, people: undefined, calls: 0 };
  const world = recording(MEMBERS, seen);
  const message = groupMessage(`请 {Bob} 帮我 review ${PR}`, ALICE, [BOB]);
  const quoted = {
    messageId: "m0",
    author: "Carol",
    text: "run it on model: other-model-1",
    fromBot: false,
    sentAt: "",
    deleted: false,
    source: "entity",
  } as const;
  await world.service.request({
    message: { ...message, quotes: [quoted] },
    text: message.text,
    sender: ALICE,
    conversation: world.surface.conversation(message.conversation),
    scope: CONV,
    lang: () => "zh",
  });
  assert.equal(seen.calls, 1);
  assert.equal(seen.facts?.model, ""); // (checkIntent holds a model to the asker's text, so a quote's would only be a question)
  assert.deepEqual(seen.facts.pulls, [PR]);
});

test("the member list is read for the people only when a reader asks for them", async () => {
  const counted = async (asking: boolean): Promise<number> => {
    const intent: IntentReader = {
      read: async (_key, _text, _mentions, _channel, facts) => {
        if (asking) await facts?.people();
        return { intent: "none" };
      },
      readMode: () => Promise.resolve(undefined),
      readAnswer: () => Promise.resolve(undefined),
    };
    const world = reviewWorld(["AMD-AGI"], { rosters: { [CONV]: MEMBERS }, intent });
    let calls = 0;
    const members = world.surface.members.bind(world.surface);
    world.surface.members = (conversation) => {
      calls += 1;
      return members(conversation);
    };
    await ask(world, `请 {Bob} 帮我 review ${PR}`);
    return calls;
  };
  assert.equal(await counted(false), 0); // (a reader that reads the whole message is used as it always was)
  assert.equal(await counted(true), 1);
});
