// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The messages that wait for their sender's sign-in (a forwarded file is read as the person, who is not signed in yet): every
 * message of a person is read after the sign-in, in the order they came; at most five wait for one person and at most a
 * thousand people wait at once, and a message that does not fit is told and goes on without its files; one that waited too long
 * is not read; a message whose handling fails stays held for the sign-in invoke the broker delivers again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { InboundMessage } from "@primusclaw/personal-agent";

import {
  ATT,
  CHAT,
  dm,
  DOC_LINK,
  forwardedFile,
  ORIGINAL,
  referenceAttachment,
  rig,
  signInInvoke,
  TEAMS_USER,
} from "./support.js";

const BYTES = new Uint8Array([1, 2, 3, 4, 5]);
const ISSUED = "graph-token-1"; // (what the fake service issues to the first sign-in it completes)

const FORWARD = (id = "1793695000010"): ReturnType<typeof dm> => dm("", { id, attachments: [forwardedFile()] });

type Rig = ReturnType<typeof rig>;

function message(r: Rig, at = 0): InboundMessage {
  const event = r.routed[at];
  assert.ok(event);
  assert.equal(event.type, "message");
  return event;
}

test("every message that waits for a person's sign-in is read after it, in the order they came; one held too long is not read at all", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  r.graphApi.valid.add(ISSUED);
  await r.handle(FORWARD("old"));
  await r.handle(FORWARD("new"));
  assert.equal(r.outbox.cards.length, 1); // (the cooldown of the card: one is open for both)
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["old", "new"],
  );
  assert.deepEqual(
    r.routed.map((e) => e.type === "message" && e.files.map((f) => f.name)),
    [["plan.docx"], ["plan.docx"]],
  );

  const late = rig();
  await late.handle(FORWARD("late"));
  await late.clock.advance(10 * 60_000 + 1);
  late.fake.codes.set("123456", TEAMS_USER);
  await late.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(late.routed.length, 0);
});

test("a person's sixth waiting message is told and refused in their language, and the five that wait are read in order after the sign-in", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  r.graphApi.valid.add(ISSUED);
  const EACH = 5; // (MAX_HELD_EACH in graph/access.ts)
  for (let i = 0; i < EACH; i++) await r.handle(FORWARD(`own-${String(i)}`));
  assert.equal(r.routed.length, 0);
  assert.equal(r.outbox.cards.length, 1);

  await r.handle(FORWARD("own-over-en"));
  assert.match(r.outbox.texts.at(-1) ?? "", /Several of your forwarded messages are already waiting/u);
  await r.handle({ ...FORWARD("own-over-zh"), locale: "zh-CN" });
  assert.match(r.outbox.texts.at(-1) ?? "", /你已有好几条转发的消息在等你登录/u);
  assert.equal(r.outbox.cards.length, 1); // (no card for a message that could not be held)
  // (the refused ones go on without their files, at once)
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["own-over-en", "own-over-zh"],
  );
  assert.deepEqual(message(r).files, []);

  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["own-over-en", "own-over-zh", "own-0", "own-1", "own-2", "own-3", "own-4"],
  );
  assert.deepEqual(
    message(r, 2).files.map((f) => f.name),
    ["plan.docx"],
  );

  // (at the bound the oldest message, once it waited too long to be read anyway, makes room: nothing else is dropped)
  const full = rig();
  full.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  full.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  full.graphApi.valid.add(ISSUED);
  for (let i = 0; i < EACH; i++) await full.handle(FORWARD(`gone-${String(i)}`));
  await full.clock.advance(10 * 60_000 + 1);
  await full.handle(FORWARD("room"));
  assert.equal(full.routed.length, 0); // (held, not refused)
  assert.equal(full.outbox.cards.length, 2); // (a card of its own: the first is long past)
  full.fake.codes.set("123456", TEAMS_USER);
  await full.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    full.routed.map((e) => e.id),
    ["gone-1", "gone-2", "gone-3", "gone-4", "room"],
  );
});

test("a redelivery of a message that waits is that message: it is read once after the sign-in, and its copies do not fill the five places", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  r.graphApi.valid.add(ISSUED);
  for (let i = 0; i < 6; i++) await r.handle(FORWARD("same"));
  assert.equal(r.routed.length, 0); // (held every time: none is refused as the sixth)
  assert.ok(!r.outbox.texts.some((text) => /already waiting/u.test(text))); // (nobody is told the places are full)
  assert.equal(r.outbox.cards.length, 1);
  await r.handle(FORWARD("other"));
  assert.equal(r.routed.length, 0);
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["same", "other"],
  );
});

test("a held message the card could not be offered for is taken back, and the messages held before it still wait", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  r.graphApi.valid.add(ISSUED);
  await r.handle(FORWARD("kept"));
  await r.clock.advance(10_001); // (past the cooldown: the next message asks the service for a card)
  r.fake.failResource = true;
  await r.handle(FORWARD("not-kept"));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["not-kept"],
  );
  r.fake.failResource = false;
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["not-kept", "kept"],
  );
});

test("when handling a held message fails, it and the ones after it stay held, in order, for the sign-in invoke the broker delivers again", async () => {
  const r = rig({ routeFails: 1 });
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  await r.handle(FORWARD("first"));
  await r.handle(FORWARD("second"));
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  const invoke = signInInvoke("signin/verifyState", { state: "123456" });
  await assert.rejects(r.handle(invoke), /a transient failure/u);
  assert.equal(r.routed.length, 0);
  await r.handle({ ...invoke, id: "redelivered" });
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["first", "second"],
  );
});

test("at the cap of waiting messages a new sender is told and refused, and no message whose card promised to go on is dropped", async () => {
  const r = rig();
  const CAP = 1000; // (MAX_HELD in graph/access.ts)
  const from = (i: number) => ({ id: `29:user-${String(i)}`, name: "Person", aadObjectId: `aad-${String(i)}` });
  const forward = (i: number, id: string) => dm("", { id, from: from(i), attachments: [forwardedFile()] });
  for (let i = 0; i < CAP; i++) await r.handle(forward(i, `held-${String(i)}`));
  assert.equal(r.routed.length, 0);
  assert.equal(r.outbox.cards.length, CAP);

  await r.handle(forward(CAP, "one-too-many"));
  // (the new sender is told, gets no card, and the message goes on without its files)
  assert.equal(r.outbox.cards.length, CAP);
  assert.match(r.outbox.texts.at(-1) ?? "", /Too many people are waiting to sign in with Microsoft/u);
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["one-too-many"],
  );
  assert.deepEqual(message(r).files, []);
  assert.deepEqual(
    message(r).forwards?.map((f) => f.text),
    ["the plan\n[file not passed on: you are not signed in to Microsoft: send /graph signin]"],
  );

  // (the first person's message is still held: their sign-in reads it)
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  r.graphApi.valid.add(ISSUED);
  r.fake.codes.set("123456", "29:user-0");
  await r.handle({ ...signInInvoke("signin/verifyState", { state: "123456" }), from: from(0) });
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["one-too-many", "held-0"],
  );
  assert.deepEqual(
    message(r, 1).files.map((f) => f.name),
    ["plan.docx"],
  );

  // (a person who already waits adds to their own messages at the cap; the refused one is held once there is room)
  await r.handle(forward(1, "held-1-again"));
  assert.equal(r.outbox.cards.length, CAP); // (no new card: the cooldown of their own card holds)
  await r.handle(forward(CAP, "now-fits"));
  assert.equal(r.outbox.cards.length, CAP + 1);
  assert.equal(r.routed.length, 2);
  // (full again: refused; a message held too long makes room, being gone anyway)
  await r.handle(forward(CAP + 1, "full-again"));
  assert.equal(r.routed.length, 3);
  assert.equal(r.outbox.cards.length, CAP + 1);
  await r.clock.advance(10 * 60_000 + 1);
  await r.handle(forward(CAP + 2, "late-comer"));
  assert.equal(r.routed.length, 3);
  assert.equal(r.outbox.cards.length, CAP + 2);
});
