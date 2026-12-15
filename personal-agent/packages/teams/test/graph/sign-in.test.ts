// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A person signs in to Microsoft in their 1:1 chat with the bot, through the Bot Framework token service, and signs out. Every
 * case goes through the worker's inbound entry (`inboundHandler`) with a fake token service behind a fake `fetch`: not signed
 * in, already signed in, a magic code, single sign-in, a code that is wrong, a service that is down, a duplicate invoke, sign-out
 * and what a group chat is told. The token is never kept: each use asks the service again.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { UndeliverableError } from "../../src/connector/errors.js";
import { OAUTH_CARD } from "../../src/graph/card.js";
import { AAD, CONNECTION, dm, grp, rig, signInInvoke, TEAMS_USER } from "./support.js";

test("/graph signin, not signed in: one sign-in card with the service's link, and nothing routed", async () => {
  const r = rig();
  await r.handle(dm("/graph signin"));
  assert.equal(r.routed.length, 0);
  assert.equal(r.outbox.sent.length, 1);
  assert.equal(r.outbox.sent[0]?.operation, "send");
  const attachments = r.outbox.sent[0].activity["attachments"] as { contentType: string }[];
  assert.equal(attachments[0]?.contentType, OAUTH_CARD);
  const [card] = r.outbox.cards;
  assert.equal(card?.["connectionName"], CONNECTION);
  assert.deepEqual(card["buttons"], [{ type: "signin", title: "Sign in", value: r.fake.signInLink }]);
  assert.deepEqual(card["tokenExchangeResource"], {
    id: "exchange-id",
    uri: "api://example/app",
    providerId: "provider",
  });
});

test("the sign-in state names the connection, the bot and the chat; every call carries the bot's token and the person's own id", async () => {
  const r = rig();
  await r.handle(dm("/graph"));
  const resource = r.fake.seen.find((s) => s.path === "/api/botsignin/GetSignInResource");
  assert.ok(resource);
  const state = JSON.parse(Buffer.from(resource.query.get("state") ?? "", "base64").toString("utf8")) as {
    ConnectionName: string;
    MsAppId: string;
    Conversation: { conversation: { id: string }; serviceUrl: string };
  };
  assert.equal(state.ConnectionName, CONNECTION);
  assert.equal(state.MsAppId, "bot-app-id");
  assert.equal(state.Conversation.conversation.id, "a:1xYz");
  const lookup = r.fake.seen.find((s) => s.path === "/api/usertoken/GetToken");
  assert.equal(lookup?.query.get("userId"), TEAMS_USER);
  assert.equal(lookup.query.get("channelId"), "msteams");
  assert.equal(lookup.query.get("connectionName"), CONNECTION);
  for (const call of r.fake.seen) assert.equal(call.auth, "Bearer bot-token-for-the-fake-service");
});

test("/graph signin when already signed in says so and posts no card", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-0");
  r.graphApi.valid.add("graph-token-0"); // (Graph accepts it)
  await r.handle(dm("/graph signin"));
  assert.deepEqual(r.outbox.texts, ["You are signed in with Microsoft. To sign out, send /graph signout."]);
  assert.equal(r.outbox.cards.length, 0);
});

test("a sign-in the service holds but Graph refuses is not 'already signed in': it is cleared and a new card is posted", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-stale"); // (Graph does not accept it)
  await r.handle(dm("/graph signin"));
  assert.equal(r.outbox.cards.length, 1);
  assert.equal(r.fake.signedIn.has(TEAMS_USER), false);
  assert.ok(!r.outbox.texts.includes("You are signed in with Microsoft. To sign out, send /graph signout."));
});

test("when the service cannot clear that sign-in either, the card is posted all the same: signing in again replaces it", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-stale");
  r.fake.failSignOut = true;
  await r.handle(dm("/graph signin"));
  assert.equal(r.outbox.cards.length, 1);
});

test("Graph that cannot be reached when the sign-in is checked is 'could not look': neither signed in nor a card", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-0");
  r.graphApi.valid.add("graph-token-0");
  r.graphApi.meStatus = 503;
  await r.handle(dm("/graph signin"));
  assert.equal(r.outbox.cards.length, 0);
  assert.deepEqual(r.outbox.texts, ["I could not reach Microsoft's sign-in service just now. Try again in a minute."]);
});

test("a token Graph answers 403 on GET /me (the connection did not grant User.Read) is 'signed in but missing a permission': said so, no card, the sign-in left alone", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-0");
  r.graphApi.valid.add("graph-token-0"); // (Graph knows the token; it is /me the connection's permissions do not cover)
  r.graphApi.meStatus = 403;
  await r.handle(dm("/graph signin"));
  assert.equal(r.outbox.cards.length, 0);
  assert.equal(r.fake.signedIn.has(TEAMS_USER), true); // (not cleared: signing in again would not give the permission)
  assert.equal(r.outbox.texts.length, 1);
  assert.match(r.outbox.texts[0] ?? "", /signed in with Microsoft, but .*User\.Read/u);
  assert.ok(!/could not reach/u.test(r.outbox.texts[0] ?? ""));
  const zh = rig();
  zh.fake.signedIn.set(TEAMS_USER, "graph-token-0");
  zh.graphApi.valid.add("graph-token-0");
  zh.graphApi.meStatus = 403;
  await zh.handle(dm("/graph signin", { locale: "zh-CN" }));
  assert.match(zh.outbox.texts[0] ?? "", /已用 Microsoft 登录，但.*User\.Read/u);
});

test("a second request inside the cooldown does not post a second card", async () => {
  const r = rig();
  await r.handle(dm("/graph signin", { id: "m1" }));
  await r.handle(dm("/graph signin", { id: "m2" }));
  assert.equal(r.outbox.cards.length, 1);
  await r.clock.advance(10_001);
  await r.handle(dm("/graph signin", { id: "m3" }));
  assert.equal(r.outbox.cards.length, 2);
});

test("a card that could not be published starts no cooldown: the /graph signin a moment after gets a card", async () => {
  const r = rig();
  r.outbox.fail = new UndeliverableError("the connector refused it");
  await r.handle(dm("/graph signin", { id: "lost" }));
  assert.equal(r.outbox.cards.length, 0);
  r.outbox.fail = undefined;
  await r.handle(dm("/graph signin", { id: "retry" })); // (inside the cooldown a posted card would start)
  assert.equal(r.outbox.cards.length, 1);
  await r.handle(dm("/graph signin", { id: "again" }));
  assert.equal(r.outbox.cards.length, 1); // (the card that was posted does start it)
});

test("a redelivered /graph message is answered once", async () => {
  const r = rig();
  await r.handle(dm("/graph signin", { id: "same" }));
  await r.handle(dm("/graph signin", { id: "same" }));
  assert.equal(r.outbox.sent.length, 1);
});

test("the card and the answers are in the person's language", async () => {
  const r = rig();
  await r.handle(dm("/graph signin", { locale: "zh-CN" }));
  assert.match(JSON.stringify(r.outbox.cards[0]), /Microsoft 账号登录/u);
  assert.equal((r.outbox.cards[0]?.["buttons"] as { title: string }[])[0]?.title, "登录");
});

test("a service answer whose link is not https never becomes a button", async () => {
  const r = rig();
  r.fake.signInLink = "javascript:alert(1)";
  await r.handle(dm("/graph signin"));
  assert.equal(r.outbox.cards.length, 0);
  assert.deepEqual(r.outbox.texts, ["I could not reach Microsoft's sign-in service just now. Try again in a minute."]);
});

test("the magic code finishes the sign-in: the code is redeemed at the service, a success is recorded and said once", async () => {
  const r = rig();
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(r.outbox.texts, ["You are signed in with Microsoft. To sign out, send /graph signout."]);
  assert.deepEqual(r.events, [
    { name: "graph_signin", fields: { aad_object_id: AAD, activity_id: "1793695000002", outcome: "success" } },
  ]);
  assert.equal(r.routed.length, 0);
});

test("a wrong magic code is a failure: recorded with its reason, said, and the person is not signed in", async () => {
  const r = rig();
  await r.handle(signInInvoke("signin/verifyState", { state: "000000" }));
  assert.deepEqual(r.outbox.texts, ["The Microsoft sign-in did not complete. Send /graph signin to try again."]);
  assert.deepEqual(r.events, [
    {
      name: "graph_signin",
      fields: { aad_object_id: AAD, activity_id: "1793695000002", outcome: "failure", reason: "rejected" },
    },
  ]);
  assert.equal(r.fake.signedIn.size, 0);
});

test("a magic code that is not a code is not sent to the service", async () => {
  const r = rig();
  await r.handle(signInInvoke("signin/verifyState", { state: "12 &code=1" }));
  assert.equal(r.fake.seen.filter((s) => s.query.has("code")).length, 0);
  assert.equal(r.events[0]?.fields["outcome"], "failure");
});

test("single sign-in: the invoke's token is exchanged at the service and the person is signed in", async () => {
  const r = rig();
  r.fake.exchangeable.set("sso-jwt", TEAMS_USER);
  await r.handle(
    signInInvoke("signin/tokenExchange", { id: "exchange-id", connectionName: CONNECTION, token: "sso-jwt" }),
  );
  const call = r.fake.seen.find((s) => s.path === "/api/usertoken/exchange");
  assert.deepEqual(call?.body, { token: "sso-jwt" });
  assert.equal(r.events[0]?.fields["outcome"], "success");
  assert.equal(r.fake.signedIn.has(TEAMS_USER), true);
});

test("single sign-in the service cannot exchange: a failure is recorded and a card without single sign-in is posted", async () => {
  const r = rig();
  await r.handle(signInInvoke("signin/tokenExchange", { id: "exchange-id", connectionName: CONNECTION, token: "bad" }));
  assert.equal(r.events[0]?.fields["outcome"], "failure");
  assert.equal(r.outbox.cards.length, 1);
  assert.equal(r.outbox.cards[0]?.["tokenExchangeResource"], undefined);
  assert.equal((r.outbox.cards[0]?.["buttons"] as unknown[]).length, 1);
});

test("single sign-in the service cannot exchange, for the card /graph signin just posted: the card without single sign-in is posted inside the cooldown", async () => {
  const r = rig();
  await r.handle(dm("/graph signin", { id: "m1" }));
  assert.equal(r.outbox.cards.length, 1);
  assert.notEqual(r.outbox.cards[0]?.["tokenExchangeResource"], undefined); // (the card Teams answers with signin/tokenExchange)
  // (Teams sends the exchange for that card a moment later, well inside the cooldown of the card just posted)
  await r.handle(signInInvoke("signin/tokenExchange", { id: "exchange-id", connectionName: CONNECTION, token: "bad" }));
  assert.equal(r.events[0]?.fields["outcome"], "failure");
  assert.equal(r.outbox.cards.length, 2);
  assert.equal(r.outbox.cards[1]?.["tokenExchangeResource"], undefined);
  assert.equal((r.outbox.cards[1]?.["buttons"] as unknown[]).length, 1);
  // (the fallback card is not a way around the cooldown for anything else: a second /graph signin a moment later gets none)
  await r.handle(dm("/graph signin", { id: "m2" }));
  assert.equal(r.outbox.cards.length, 2);
});

test("a sign-in Graph refused and /graph signin cleared is confirmed again when the person signs in anew a moment later", async () => {
  const r = rig();
  const signedIn = "You are signed in with Microsoft. To sign out, send /graph signout.";
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  r.fake.signedIn.set(TEAMS_USER, "graph-token-stale"); // (Graph stops taking it)
  await r.handle(dm("/graph signin"));
  assert.equal(r.fake.signedIn.has(TEAMS_USER), false);
  r.fake.codes.set("654321", TEAMS_USER);
  await r.handle({ ...signInInvoke("signin/verifyState", { state: "654321" }), id: "1793695000009" });
  assert.equal(r.outbox.texts.filter((t) => t === signedIn).length, 2);
});

test("a sign-in Graph refused that the service could not clear is confirmed again when the person signs in anew a moment later", async () => {
  const r = rig();
  const signedIn = "You are signed in with Microsoft. To sign out, send /graph signout.";
  r.fake.codes.set("123456", TEAMS_USER);
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" })); // (Graph does not take what it issued)
  r.fake.failSignOut = true;
  await r.handle(dm("/graph signin")); // (refused by Graph, and the service keeps it: the card is posted all the same)
  assert.equal(r.outbox.cards.length, 1);
  r.fake.failSignOut = false;
  r.fake.codes.set("654321", TEAMS_USER);
  await r.handle({ ...signInInvoke("signin/verifyState", { state: "654321" }), id: "1793695000009" });
  assert.equal(r.outbox.texts.filter((t) => t === signedIn).length, 2);
});

test("the same sign-in invoke twice (Teams sends one per client) is one confirmation, and the second is not a failure", async () => {
  const r = rig();
  r.fake.exchangeable.set("sso-jwt", TEAMS_USER);
  const invoke = signInInvoke("signin/tokenExchange", {
    id: "exchange-id",
    connectionName: CONNECTION,
    token: "sso-jwt",
  });
  await r.handle(invoke);
  await r.handle({ ...invoke, id: "1793695000003" });
  assert.equal(r.outbox.texts.length, 1);
  assert.deepEqual(
    r.events.map((e) => e.fields["outcome"]),
    ["success", "success"],
  );
});

test("a service that is down is 'could not look', never 'signed out' or a success", async () => {
  const r = rig();
  r.fake.codes.set("123456", TEAMS_USER);
  r.fake.down = true;
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.deepEqual(r.events, [
    {
      name: "graph_signin",
      fields: { aad_object_id: AAD, activity_id: "1793695000002", outcome: "failure", reason: "token_service" },
    },
  ]);
  assert.deepEqual(r.outbox.texts, ["I could not reach Microsoft's sign-in service just now. Try again in a minute."]);
  await r.handle(dm("/graph signin", { id: "m9" }));
  assert.equal(r.outbox.cards.length, 0);
  assert.equal(r.outbox.texts.length, 2);
});

test("/graph signout clears the person's sign-in at the service, and the service no longer has it", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-0");
  await r.handle(dm("/graph signout"));
  const call = r.fake.seen.find((s) => s.path === "/api/usertoken/SignOut");
  assert.equal(call?.method, "DELETE");
  assert.equal(call.query.get("userId"), TEAMS_USER);
  assert.equal(r.fake.signedIn.has(TEAMS_USER), false);
  assert.deepEqual(r.outbox.texts, [
    "You are signed out of Microsoft: I will not act as you there until you sign in again.",
  ]);
});

test("/graph signout when the service cannot be reached says it could not, and does not say the sign-in is gone", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-0");
  r.fake.forceStatus = 500;
  await r.handle(dm("/graph signout"));
  assert.match(r.outbox.texts[0] ?? "", /could not sign you out/u);
  assert.doesNotMatch(r.outbox.texts[0] ?? "", /signed out of Microsoft/u);
  assert.equal(r.fake.signedIn.has(TEAMS_USER), true);
});

test("a group chat is told where to sign in; /graph said in a group without the bot is not the bot's", async () => {
  const r = rig();
  await r.handle(grp("/graph signin", true));
  assert.deepEqual(r.outbox.texts, [
    "Microsoft sign-in is done in a 1:1 chat with me: open one and send /graph signin.",
  ]);
  assert.equal(r.fake.seen.length, 0);
  await r.handle(grp("/graph signin", false));
  assert.equal(r.outbox.texts.length, 1);
  assert.equal(r.routed.length, 1); // (an ordinary group message: the router decides)
});

test("words that merely start like the command are the person's words, not the sign-in", async () => {
  const r = rig();
  await r.handle(dm("/graphs", { id: "a" }));
  await r.handle(dm("/graph signin now please", { id: "b" }));
  await r.handle(dm("please run /graph signout", { id: "c" }));
  assert.equal(r.routed.length, 3);
  assert.equal(r.fake.seen.length, 0);
});

test("with the sign-in off, /graph and the sign-in invokes are not the worker's: nothing is asked of any service", async () => {
  const r = rig({ graph: false });
  await r.handle(dm("/graph signin"));
  await r.handle(signInInvoke("signin/verifyState", { state: "123456" }));
  assert.equal(r.routed.length, 1);
  assert.equal(r.outbox.sent.length, 0);
  assert.equal(r.fake.seen.length, 0);
});

test("the token is asked for at the service at each use and never kept: two lookups are two calls", async () => {
  const r = rig();
  r.fake.signedIn.set(TEAMS_USER, "graph-token-0");
  r.graphApi.valid.add("graph-token-0");
  await r.handle(dm("/graph signin", { id: "a" }));
  await r.handle(dm("/graph signin", { id: "b" }));
  assert.equal(r.fake.seen.filter((s) => s.path === "/api/usertoken/GetToken").length, 2);
  for (const sent of r.outbox.sent) assert.doesNotMatch(JSON.stringify(sent), /graph-token-0/u);
  for (const event of r.events) assert.doesNotMatch(JSON.stringify(event), /graph-token|bot-token/u);
});

test("a reply the connector could not deliver ends the message without failing it, and it is not answered again", async () => {
  const r = rig();
  r.outbox.fail = new UndeliverableError("the connector refused it");
  await r.handle(dm("/graph signout", { id: "gone" }));
  assert.equal(r.processed.has("gone"), true);
});
