// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A chat turn that runs on an exchanged identity token (PA_EXCHANGE_FOR_CHAT) carries the person's linked key beside it, as the
 * assistant's path and a review do. Under CLAW_AUTH_PROVIDER=identity a service's token alone is no key: Claw has none to run the
 * turn on, and every turn of a person who is bound and linked failed with the gateway's "token not present".
 *
 *   M1 a bound person with a linked key: the turn is on their token and their key rides beside it
 *   M2 a bound person with no linked key: the token alone (Claw says what is missing: see the engine tests)
 *   M3 a linked person who is not bound runs on the key itself, and no second key rides beside it
 *   M4 a group's turn carries the asker's key the same way
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { ALICE } from "./fixtures.js";
import { link, message, world } from "./world.js";

const TOKEN = "tok-alice";
const KEY = "ak-EXAMPLEmodelkeyvalue000000000000000000000000";

function boundWorld(options: { bound?: boolean; linkedKey?: string } = {}) {
  const w = world({ config: { exchangeForChat: true } });
  if (options.bound ?? true) w.exchange.tokens.set(ALICE.id, TOKEN);
  if (options.linkedKey !== undefined) link(w, ALICE.id, options.linkedKey);
  return w;
}

test("M1 a bound person with a linked key: the turn is on their token and their key rides beside it", async () => {
  const w = boundWorld({ linkedKey: KEY });
  await w.router.handle(message("what is the plan"));
  await w.router.settled();
  assert.equal(w.turns.runs.length, 1);
  const run = w.turns.runs.at(0);
  assert.ok(run);
  assert.deepEqual([run.credential, run.modelKey], [TOKEN, KEY]);
});

test("M2 a bound person with no linked key: the token alone", async () => {
  const w = boundWorld();
  await w.router.handle(message("what is the plan"));
  await w.router.settled();
  assert.equal(w.turns.runs.length, 1);
  const run = w.turns.runs.at(0);
  assert.ok(run);
  assert.deepEqual([run.credential, run.modelKey], [TOKEN, undefined]);
});

test("M3 a linked person who is not bound runs on the key itself, and no second key rides beside it", async () => {
  const w = boundWorld({ bound: false, linkedKey: KEY });
  await w.router.handle(message("what is the plan"));
  await w.router.settled();
  assert.equal(w.turns.runs.length, 1);
  const run = w.turns.runs.at(0);
  assert.ok(run);
  assert.deepEqual([run.credential, run.modelKey], [KEY, undefined]);
});

test("M4 a group's turn carries the asker's key the same way", async () => {
  const w = boundWorld({ linkedKey: KEY });
  await w.router.handle(message("what is the plan", { kind: "group" }));
  await w.router.settled();
  assert.equal(w.turns.runs.length, 1);
  const run = w.turns.runs.at(0);
  assert.ok(run);
  assert.deepEqual([run.credential, run.modelKey], [TOKEN, KEY]);
});
