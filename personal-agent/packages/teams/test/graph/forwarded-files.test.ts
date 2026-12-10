// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A file in a message the person forwarded to the bot in their 1:1 chat is read with their own Microsoft access: the worker's
 * inbound entry resolves each `<attachment id>` placeholder through Graph (the original message, Chat.Read) and the fetcher reads
 * the file through the shares (Files.Read.All), the token fetched from the token service at each use. Every case runs through
 * `inboundHandler` and `TeamsFileFetcher.fetchFile` (what core calls), with fake Graph and a fake token service: signed in, not
 * signed in and continuing by itself after the sign-in, an expired token, after revocation, a type that is not allowed, a file
 * that is too large, a file the person has no access to, the setting off, and a group chat.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { InboundFile, InboundMessage, UserRef } from "@primusclaw/personal-agent";

import { UndeliverableError } from "../../src/connector/errors.js";
import { TeamsFileFetcher } from "../../src/inbound/fetcher.js";
import {
  AAD,
  ATT,
  CHAT,
  dm,
  DOC_LINK,
  forwardedFile,
  grp,
  ORIGINAL,
  referenceAttachment,
  rig,
  signInInvoke,
  TEAMS_USER,
} from "./support.js";

const BYTES = new Uint8Array([1, 2, 3, 4, 5]);
const ISSUED = "graph-token-1"; // (what the fake service issues to the first sign-in it completes)

type Rig = ReturnType<typeof rig>;

/** The person is signed in, and Graph holds the original message with the files given. */
function signedIn(r: Rig, attachments = [referenceAttachment(ATT, "plan.docx")], token = "gt-held"): void {
  r.fake.signedIn.set(TEAMS_USER, token);
  r.graphApi.valid.add(token);
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
}

const FORWARD = (id = "1793695000010"): ReturnType<typeof dm> => dm("", { id, attachments: [forwardedFile()] });

function message(r: Rig, at = 0): InboundMessage {
  const event = r.routed[at];
  assert.ok(event);
  assert.equal(event.type, "message");
  return event;
}

function theFile(r: Rig): InboundFile {
  const [file] = message(r).files;
  assert.ok(file);
  return file;
}

test("signed in: the forwarded file is named in its words and comes with the message, and the fetcher reads it as the person", async () => {
  const r = rig();
  signedIn(r);
  await r.handle(FORWARD());
  const event = message(r);
  assert.deepEqual(
    event.forwards?.map((f) => f.text),
    ["the plan\n[file: plan.docx]"],
  );
  assert.deepEqual(
    event.files.map((f) => f.name),
    ["plan.docx"],
  );
  const got = await r.fetcher.fetchFile(theFile(r));
  assert.ok(got.ok);
  assert.deepEqual([...got.value.bytes], [...BYTES]);
  assert.equal(got.value.name, "plan.docx");
  const [original, content, download] = r.graphApi.seen;
  assert.equal(
    original?.url,
    `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(CHAT)}/messages/${ORIGINAL}`,
  );
  assert.equal(original.auth, "Bearer gt-held");
  assert.match(
    content?.url ?? "",
    /^https:\/\/graph\.microsoft\.com\/v1\.0\/shares\/u![A-Za-z0-9_-]+\/driveItem\/content$/u,
  );
  assert.equal(content?.auth, "Bearer gt-held");
  assert.equal(download?.auth, ""); // (the token did not follow the redirect to the file host)
  assert.deepEqual(
    r.graphApi.seen.map((s) => s.method),
    ["GET", "GET", "GET"],
  ); // (read only)
});

test("the token is asked for at the token service at each use: the message read and the file read are two lookups", async () => {
  const r = rig();
  signedIn(r);
  await r.handle(FORWARD());
  assert.equal(r.fake.seen.filter((s) => s.path === "/api/usertoken/GetToken").length, 1);
  await r.fetcher.fetchFile(theFile(r));
  await r.fetcher.fetchFile(theFile(r));
  assert.equal(r.fake.seen.filter((s) => s.path === "/api/usertoken/GetToken").length, 3);
});

test("a read is recorded: ids, an outcome and a count, and neither the token, the file's name nor its link", async () => {
  const r = rig();
  signedIn(r);
  await r.handle(FORWARD("a-1"));
  await r.fetcher.fetchFile(theFile(r));
  assert.deepEqual(r.events, [
    { name: "graph_file_read", fields: { aad_object_id: AAD, activity_id: "a-1", outcome: "success", count: 1 } },
  ]);
  const everything = JSON.stringify([r.events, r.outbox.sent]);
  for (const secret of ["gt-held", "plan.docx", "sharepoint", "bot-token"])
    assert.ok(!everything.includes(secret), secret);
});

test("not signed in: the sign-in card is posted, the message is not routed yet, and it is read by itself after the sign-in", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  await r.handle(FORWARD());
  assert.equal(r.routed.length, 0);
  assert.equal(r.outbox.cards.length, 1);
  assert.match(
    JSON.stringify(r.outbox.cards[0]),
    /To read the files you forwarded, sign in with your Microsoft account/u,
  );
  assert.deepEqual(r.events, [
    {
      name: "graph_access_denied",
      fields: { aad_object_id: AAD, activity_id: "1793695000010", reason: "not_signed_in" },
    },
  ]);
  assert.equal(r.graphApi.seen.length, 0); // (nothing is asked of Graph without a token)

  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.routed.length, 1);
  assert.deepEqual(
    message(r).files.map((f) => f.name),
    ["plan.docx"],
  );
  assert.match(r.outbox.texts.at(-1) ?? "", /I am reading what you forwarded now/u);
  assert.equal((await r.fetcher.fetchFile(theFile(r))).ok, true);
});

test("a duplicate sign-in invoke does not read the held message a second time", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  await r.handle(FORWARD());
  r.fake.exchangeable.set("sso", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  const invoke = signInInvoke("signin/tokenExchange", { id: "x", connectionName: "c", token: "sso" });
  await r.handle(invoke);
  await r.handle({ ...invoke, id: "1793695000099" });
  assert.equal(r.routed.length, 1);
  // (the sign-in is said once: the duplicate, which finds no message waiting, does not say it again)
  assert.deepEqual(
    r.outbox.texts.filter((t) => /signed in with Microsoft/u.test(t)),
    ["You are signed in with Microsoft. I am reading what you forwarded now."],
  );
});

test("a sign-in that did not hold: the held message goes on with its files said not to be passed on, and no second card is posted", async () => {
  const r = rig();
  await r.handle(FORWARD());
  r.fake.codes.set("123456", TEAMS_USER); // (signed in at the service, but Graph does not accept what it issued)
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.outbox.cards.length, 1);
  assert.deepEqual(
    message(r).forwards?.map((f) => f.text),
    ["the plan\n[file not passed on: you are not signed in to Microsoft: send /graph signin]"],
  );
  assert.deepEqual(message(r).files, []);
});

test("an expired token (Graph refuses it): the person is signed out at the service and asked to sign in again", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "gt-expired"); // (the service still has it; Graph no longer takes it)
  await r.handle(FORWARD("e-1"));
  assert.equal(r.routed.length, 0);
  assert.equal(r.outbox.cards.length, 1);
  assert.equal(r.fake.signedIn.has(TEAMS_USER), false);
  assert.deepEqual(r.events, [
    { name: "graph_access_denied", fields: { aad_object_id: AAD, activity_id: "e-1", reason: "expired", status: 401 } },
  ]);
});

test("a token that expires between the message read and the file read: the person is told to sign in again", async () => {
  const r = rig();
  signedIn(r);
  await r.handle(FORWARD("e-2"));
  r.graphApi.valid.delete("gt-held");
  const got = await r.fetcher.fetchFile(theFile(r));
  assert.ok(!got.ok);
  assert.equal(got.error.reason, "your Microsoft sign-in has expired: send /graph signin");
  assert.equal(r.events.at(-1)?.fields["reason"], "expired");
  // the refused sign-in is cleared at the service: `/graph signin` then starts a new one, it does not say "already signed in"
  assert.equal(r.fake.signedIn.has(TEAMS_USER), false);
  await r.handle(dm("/graph signin", { id: "again" }));
  assert.equal(r.outbox.cards.length, 1);
});

test("a sign-in confirmation that could not be delivered does not stop the held message from being read", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  await r.handle(FORWARD());
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  r.outbox.fail = new UndeliverableError("the connector refused it");
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.routed.length, 1);
  assert.deepEqual(
    message(r).files.map((f) => f.name),
    ["plan.docx"],
  );
});

test("a sign-in card that could not be delivered leaves the message held and not handled: the sign-in the person makes by /graph signin reads it", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  r.outbox.fail = new UndeliverableError("the connector refused it");
  await r.handle(FORWARD("undelivered-1"));
  assert.equal(r.routed.length, 0);
  assert.equal(r.processed.has("undelivered-1"), false); // (marked processed, the held message would be read without its files)
  r.outbox.fail = undefined;
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["undelivered-1"],
  );
  assert.deepEqual(
    message(r).files.map((f) => f.name),
    ["plan.docx"],
  );
  assert.equal((await r.fetcher.fetchFile(theFile(r))).ok, true);
});

test("a refused sign-in the service cannot clear: /graph signin a moment after the card still posts a card", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "gt-expired"); // (the service still has it; Graph does not take it)
  r.fake.failSignOut = true;
  await r.handle(FORWARD("e-3"));
  assert.equal(r.outbox.cards.length, 1);
  await r.handle(dm("/graph signin", { id: "again-3" })); // (inside the card cooldown)
  assert.equal(r.outbox.cards.length, 2);
  assert.ok(!r.outbox.texts.includes("You are signed in with Microsoft. To sign out, send /graph signout."));
});

test("a refused sign-in the service cannot clear, met while a forwarded file is read a moment after a card: a new card is posted, and the message waits for it", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  await r.handle(FORWARD("c-1")); // (not signed in: the first card)
  assert.equal(r.outbox.cards.length, 1);
  r.fake.signedIn.set(TEAMS_USER, "gt-expired"); // (signed in since, with a token Graph does not take, and the service cannot clear it)
  r.fake.failSignOut = true;
  await r.handle(FORWARD("c-2")); // (inside the card cooldown)
  assert.equal(r.routed.length, 0);
  assert.equal(r.outbox.cards.length, 2);
  r.fake.failSignOut = false;
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["c-2"],
  );
});

test("a refused sign-in the service did clear keeps the card cooldown: a second forward a moment after the card posts no second card", async () => {
  const r = rig();
  await r.handle(FORWARD("c-3")); // (not signed in: the first card)
  r.fake.signedIn.set(TEAMS_USER, "gt-expired");
  await r.handle(FORWARD("c-4")); // (Graph refuses the token, the service clears it; the card is the one posted a moment ago)
  assert.equal(r.fake.signedIn.has(TEAMS_USER), false);
  assert.equal(r.outbox.cards.length, 1);
  assert.equal(r.routed.length, 0);
});

test("a held message whose handling fails stays held: the sign-in invoke the broker delivers again reads it", async () => {
  const r = rig({ routeFails: 1 });
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  await r.handle(FORWARD("held-1"));
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  const invoke = signInInvoke("signin/verifyState", { state: "123456" });
  await assert.rejects(r.handle(invoke), /a transient failure/u);
  assert.equal(r.routed.length, 0);
  await r.handle({ ...invoke, id: "redelivered" });
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["held-1"],
  );
  assert.equal((await r.fetcher.fetchFile(theFile(r))).ok, true);
});

test("after revocation (/graph signout) the next forwarded file asks for the sign-in again, and a message that waited is dropped", async () => {
  const r = rig();
  signedIn(r);
  await r.handle(dm("/graph signout", { id: "so-1" }));
  await r.handle(FORWARD("a-1"));
  assert.equal(r.routed.length, 0);
  assert.equal(r.outbox.cards.length, 1);
  assert.equal(r.graphApi.seen.length, 0);
  // the message that waited for the sign-in is gone with the revocation: signing in later does not read it
  await r.handle(dm("/graph signout", { id: "so-2" }));
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.routed.length, 0);
});

test("a sign-out the service cannot do (/graph signout) still drops the message that waited: a later sign-in does not read it, and the person is told it failed", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  await r.handle(FORWARD("w-1"));
  assert.equal(r.outbox.cards.length, 1);
  r.fake.failSignOut = true;
  await r.handle(dm("/graph signout", { id: "so-4" }));
  assert.match(r.outbox.texts.at(-1) ?? "", /I could not sign you out just now/u);
  r.fake.failSignOut = false;
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.routed.length, 0);
  assert.ok(!r.outbox.texts.some((t) => /I am reading what you forwarded now/u.test(t)));
});

test("a sign-out the service cannot do (/unlink) still drops the message that waited, and answers that it did not clear the sign-in", async () => {
  const r = rig();
  const asker: UserRef = { id: AAD, channelUserId: TEAMS_USER, name: "", email: "" };
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  await r.handle(FORWARD("w-2"));
  r.fake.failSignOut = true;
  assert.equal(await r.graph.signOut(asker), false);
  r.fake.failSignOut = false;
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.routed.length, 0);
});

test("only the newest message that waits for a person's sign-in is read; one held too long is not read at all", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
  r.graphApi.valid.add(ISSUED);
  await r.handle(FORWARD("old"));
  await r.handle(FORWARD("new"));
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(
    r.routed.map((e) => e.id),
    ["new"],
  );

  const late = rig();
  await late.handle(FORWARD("late"));
  await late.clock.advance(10 * 60_000 + 1);
  late.fake.codes.set("123456", TEAMS_USER);
  await late.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(late.routed.length, 0);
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

  // (a person who already waits replaces their own message at the cap; the refused one is held once there is room)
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

test("a sign-in after the held message was dropped for waiting too long says so: it does not say the message is being read", async () => {
  const r = rig();
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { attachments: [referenceAttachment(ATT, "plan.docx")] });
  await r.handle(FORWARD("late-2"));
  await r.clock.advance(10 * 60_000 + 1);
  r.fake.codes.set("123456", TEAMS_USER);
  r.graphApi.valid.add(ISSUED);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.routed.length, 0);
  assert.deepEqual(r.outbox.texts.slice(-1), [
    "You are signed in with Microsoft. The message you forwarded waited more than ten minutes and is gone: forward it again.",
  ]);
  assert.ok(!r.outbox.texts.some((t) => /I am reading what you forwarded now/u.test(t)));
});

test("a file type that is not on the allowlist is refused by name and never fetched", async () => {
  const r = rig();
  signedIn(r, [referenceAttachment(ATT, "setup.exe")]);
  await r.handle(FORWARD("t-1"));
  assert.deepEqual(message(r).files, []);
  assert.match(
    message(r).forwards?.[0]?.text ?? "",
    /\[file not passed on: setup\.exe, files of type \.exe are not taken; /u,
  );
  assert.equal(r.graphApi.seen.filter((s) => s.url.includes("/shares/")).length, 0);
  assert.deepEqual(r.events, [
    {
      name: "graph_file_read",
      fields: { aad_object_id: AAD, activity_id: "t-1", outcome: "failure", reason: "type_not_allowed" },
    },
  ]);
});

test("a file that is too large is refused while it downloads, and recorded", async () => {
  const r = rig({ maxFileBytes: 2 * 1024 * 1024 });
  signedIn(r);
  r.graphApi.files.set(DOC_LINK, { bytes: new Uint8Array(2 * 1024 * 1024 + 1) });
  await r.handle(FORWARD("l-1"));
  const got = await r.fetcher.fetchFile(theFile(r));
  assert.ok(!got.ok);
  assert.equal(got.error.reason, "it is larger than 2 MB");
  assert.deepEqual(r.events, [
    {
      name: "graph_file_read",
      fields: { aad_object_id: AAD, activity_id: "l-1", outcome: "failure", reason: "too_large" },
    },
  ]);
});

test("a file the person has no access to: refused in their words, recorded as a denied access with the status", async () => {
  for (const status of [403, 404]) {
    const r = rig();
    signedIn(r);
    r.graphApi.files.set(DOC_LINK, { bytes: BYTES, status });
    await r.handle(FORWARD("n-1"));
    const got = await r.fetcher.fetchFile(theFile(r));
    assert.ok(!got.ok, String(status));
    assert.equal(got.error.reason, "you have no access to that file");
    assert.deepEqual(r.events, [
      { name: "graph_access_denied", fields: { aad_object_id: AAD, activity_id: "n-1", reason: "no_access", status } },
    ]);
  }
});

test("a message the person cannot open (they are not in its chat): its files are said not to be passed on, and it is recorded", async () => {
  const r = rig();
  signedIn(r);
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { status: 403 });
  await r.handle(FORWARD("m-1"));
  assert.deepEqual(
    message(r).forwards?.map((f) => f.text),
    ["the plan\n[file not passed on: you cannot open the message it was forwarded from]"],
  );
  assert.deepEqual(message(r).files, []);
  assert.equal(r.events[0]?.fields["reason"], "no_access");
  assert.equal(r.events[0].fields["status"], 403);
});

test("Graph that cannot be reached says so and does not say the person has no access", async () => {
  const r = rig();
  signedIn(r);
  r.graphApi.messages.set(`${CHAT}/${ORIGINAL}`, { status: 503 });
  await r.handle(FORWARD());
  assert.match(message(r).forwards?.[0]?.text ?? "", /Microsoft could not be reached just now/u);
  assert.deepEqual(r.events, []);
});

test("a placeholder the original does not carry as a file is not passed on; a file of another message is not taken for it", async () => {
  const r = rig();
  signedIn(r, [referenceAttachment("another-id", "other.docx")]);
  await r.handle(FORWARD());
  assert.match(
    message(r).forwards?.[0]?.text ?? "",
    /\[file not passed on: the message it came from does not carry it as a file\]/u,
  );
  assert.deepEqual(message(r).files, []);
});

test("a token service that cannot be reached is 'could not look': the message goes on and nothing is said to be signed out", async () => {
  const r = rig();
  signedIn(r);
  r.fake.down = true;
  await r.handle(FORWARD());
  assert.equal(r.outbox.cards.length, 0);
  assert.match(message(r).forwards?.[0]?.text ?? "", /Microsoft's sign-in service could not be reached just now/u);
});

test("a forward that does not say which message it came from is not read from Graph", async () => {
  const r = rig();
  signedIn(r);
  const html = `<blockquote itemscope="" itemtype="http://schema.skype.com/Forward" itemid="1793694000000"><p>the plan</p><attachment id="${ATT}"></attachment></blockquote>`;
  await r.handle(dm("", { id: "h-1", attachments: [{ contentType: "text/html", content: html }] }));
  assert.match(
    message(r).forwards?.[0]?.text ?? "",
    /\[file not passed on: Teams did not say which message it came from\]/u,
  );
  assert.equal(r.graphApi.seen.length, 0);
});

test("more forwarded messages than five are not all read: the rest are said not to be passed on", async () => {
  const r = rig();
  signedIn(r);
  const attachments = Array.from({ length: 7 }, (_, n) => {
    const id = `17936940000${String(n).padStart(2, "0")}`;
    r.graphApi.messages.set(`${CHAT}/${id}`, {
      attachments: [referenceAttachment(`att-${String(n)}`, `f${String(n)}.txt`)],
    });
    r.graphApi.files.set(DOC_LINK, { bytes: BYTES });
    return forwardedFile(`att-${String(n)}`, { originalMessageId: id });
  }).map((a, n) => ({ ...a, id: `17936940000${String(n).padStart(2, "0")}` }));
  await r.handle(dm("", { id: "many", attachments }));
  const reads = r.graphApi.seen.filter((s) => s.url.includes("/messages/"));
  assert.equal(reads.length, 5);
  assert.equal(message(r).files.length, 5);
  assert.equal(
    (message(r).forwards ?? []).filter((f) => f.text.includes("only 5 forwarded messages are read at once")).length,
    2,
  );
});

test("with the setting off a forwarded file is read as it always was: its words as they are, no file, nothing asked of anyone", async () => {
  const r = rig({ graph: false });
  signedIn(r);
  await r.handle(FORWARD());
  assert.deepEqual(
    message(r).forwards?.map((f) => f.text),
    ["the plan"],
  );
  assert.deepEqual(message(r).files, []);
  assert.equal(r.graphApi.seen.length + r.fake.seen.length + r.outbox.sent.length, 0);
});

test("signed in: the words Graph's file annotation adds are cut with the forwarded text's copy in the plain text, so they are not the person's own words", async () => {
  const r = rig();
  signedIn(r);
  await r.handle(
    dm(`please look the plan <attachment id="${ORIGINAL}"></attachment>`, { attachments: [forwardedFile()] }),
  );
  assert.deepEqual(
    message(r).forwards?.map((f) => f.text),
    ["the plan\n[file: plan.docx]"],
  );
  assert.equal(message(r).text, "please look");
});

test("in a group chat a forwarded file is not read from Graph, whoever is signed in", async () => {
  const r = rig();
  signedIn(r);
  await r.handle({ ...grp("", true), attachments: [forwardedFile()] });
  assert.deepEqual(
    message(r).forwards?.map((f) => f.text),
    ["the plan"],
  );
  assert.deepEqual(message(r).files, []);
  assert.equal(r.graphApi.seen.length + r.fake.seen.length, 0);
});

test("a message already processed (a redelivery) is not read from Graph again", async () => {
  const r = rig();
  signedIn(r);
  r.processed.add("done-1");
  await r.handle(FORWARD("done-1"));
  assert.equal(r.graphApi.seen.length + r.fake.seen.length, 0);
});

test("a core fetch of a graph file the worker has no Graph reader for is refused, not sent to any address", async () => {
  const r = rig();
  signedIn(r);
  await r.handle(FORWARD());
  const bare = new TeamsFileFetcher({ fetch: r.graphApi.fetch, clock: r.clock });
  const before = r.graphApi.seen.length;
  const got = await bare.fetchFile(theFile(r));
  assert.ok(!got.ok);
  assert.equal(got.error.reason, "it is not a file this worker can fetch");
  assert.equal(r.graphApi.seen.length, before);
});
