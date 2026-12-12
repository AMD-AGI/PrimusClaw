// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The Bot Framework token service client: what it asks (address, the connection, the person's channel id, the bot's token), what
 * it makes of each answer ("none" is not "could not look"), that it keeps nothing, and that a refused bot token is dropped.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { TokenService, TokenServiceError } from "../../src/graph/token-service.js";
import { FakeClock } from "../../../../test-support/index.js";
import { BOT_TOKEN, CONNECTION, FakeBotToken, FakeTokenService, TEAMS_USER } from "./support.js";

const USER = { channelUserId: TEAMS_USER, channelId: "msteams" };

function rig(bot = new FakeBotToken()) {
  const fake = new FakeTokenService();
  const service = new TokenService({
    url: "https://token.botframework.com",
    connection: CONNECTION,
    bot,
    fetch: (url, init) => fake.fetch(url, init),
    clock: new FakeClock(),
  });
  return { fake, service, bot };
}

test("a person with no sign-in is undefined (404), a person with one gets the service's token", async () => {
  const { fake, service } = rig();
  assert.equal(await service.token(USER), undefined);
  fake.signedIn.set(TEAMS_USER, "graph-token-7");
  assert.equal(await service.token(USER), "graph-token-7");
});

test("a service that is unreachable, or answers 500 or garbage, is 'could not look': an error, never undefined", async () => {
  const { fake, service } = rig();
  fake.down = true;
  await assert.rejects(service.token(USER), TokenServiceError);
  fake.down = false;
  fake.forceStatus = 500;
  await assert.rejects(service.token(USER), (e: unknown) => e instanceof TokenServiceError && e.status === 500);
  fake.forceStatus = 0;
  fake.signedIn.set(TEAMS_USER, "");
  await assert.rejects(service.token(USER), /without a token/u);
});

test("a refused bot token (401) is dropped so the next call gets a new one; the error says the status and no token", async () => {
  const bot = new FakeBotToken();
  const { fake, service } = rig(bot);
  fake.forceStatus = 401;
  await assert.rejects(
    service.token(USER),
    (e: unknown) => e instanceof TokenServiceError && e.status === 401 && !e.message.includes(BOT_TOKEN),
  );
  assert.deepEqual(bot.invalidated, [BOT_TOKEN]);
});

test("a bot token that cannot be had is an error of the service client, and nothing is sent", async () => {
  const bot = new FakeBotToken();
  bot.get = () => Promise.reject(new Error("imds down"));
  const { fake, service } = rig(bot);
  await assert.rejects(service.token(USER), /no bot token/u);
  assert.equal(fake.seen.length, 0);
});

test("every use is a call: nothing is cached, not even for the same person a moment apart", async () => {
  const { fake, service } = rig();
  fake.signedIn.set(TEAMS_USER, "graph-token-7");
  await service.token(USER);
  await service.token(USER);
  await service.token(USER, "123456");
  assert.equal(fake.seen.length, 3);
});

test("exchange: a token the service cannot exchange is undefined, a service that fails is an error", async () => {
  const { fake, service } = rig();
  assert.equal(await service.exchange(USER, "not-known"), undefined);
  fake.exchangeable.set("sso", TEAMS_USER);
  assert.ok(await service.exchange(USER, "sso"));
  fake.forceStatus = 502;
  await assert.rejects(service.exchange(USER, "sso"), TokenServiceError);
});

test("sign-out is a DELETE for this person and this connection; anything but 200 is an error", async () => {
  const { fake, service } = rig();
  await service.signOut(USER);
  const [call] = fake.seen;
  assert.equal(call?.method, "DELETE");
  assert.equal(call.path, "/api/usertoken/SignOut");
  assert.equal(call.query.get("connectionName"), CONNECTION);
  fake.forceStatus = 500;
  await assert.rejects(service.signOut(USER), TokenServiceError);
});

test("an id with characters that mean something in a query is one value, not more parameters", async () => {
  const { fake, service } = rig();
  await service.token({ channelUserId: "29:a&code=1&userId=other", channelId: "msteams" });
  const [call] = fake.seen;
  assert.equal(call?.query.get("userId"), "29:a&code=1&userId=other");
  assert.equal(call.query.has("code"), false);
});
