// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A person who writes (or presses a button) in their 1:1 chat during quiet hours is in the conversation: the approvals held for
 * them are released at once (`Release.releaseApprovals`, tested with the real release in proactive/held-approvals.test.ts). The
 * router asks for it on every 1:1 event, whatever the message is, and a failure never costs the person their message.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Logger } from "../../src/ports/logger.js";
import { silentLogger } from "../../src/ports/logger.js";
import type { RemotePrompt } from "../../src/routing/features.js";
import { ALICE } from "./fixtures.js";
import { clickOf, groupAsked, link, message, said, world } from "./world.js";

/** A world whose release records who it was asked for, and how many turns the engine had been asked to start by then. */
function quietWorld(options: Parameters<typeof world>[0] = {}) {
  const asked: string[] = [];
  const turnsThen: number[] = [];
  const w = world({
    ...options,
    proactive: {
      releaseApprovals: (userId) => {
        asked.push(userId);
        turnsThen.push(w.turns.calls.length);
        return Promise.resolve();
      },
      ...options.proactive,
    },
  });
  link(w, ALICE.id, "ak-alice");
  return { w, asked, turnsThen };
}

test("a message in a 1:1 chat that is not attached releases the held approvals before it is handled", async () => {
  const { w, asked, turnsThen } = quietWorld();
  await w.router.handle(message("hello"));
  await w.router.settled();
  assert.deepEqual(asked, [ALICE.id]);
  assert.deepEqual(turnsThen, [0]); // (asked before the message's turn was started)
  assert.deepEqual(w.turns.calls, [["create", "ak-alice", "hello"]]);
});

test("a message in a 1:1 chat attached to a coding agent releases them too, and still goes to the agent", async () => {
  const prompts: RemotePrompt[] = [];
  const { w, asked } = quietWorld({
    remote: { enabled: true, attached: () => true, prompt: (p) => (prompts.push(p), Promise.resolve()) },
  });
  await w.router.handle(message("run the tests again"));
  await w.router.settled();
  assert.deepEqual(asked, [ALICE.id]);
  assert.deepEqual(
    prompts.map((p) => p.prompt),
    ["run the tests again"],
  );
});

test("a mistyped command is a message of the person too: it releases them and is answered as before", async () => {
  const { w, asked } = quietWorld();
  await w.router.handle(message("/qiet 22:00-08:00"));
  await w.router.settled();
  assert.deepEqual(asked, [ALICE.id]);
  // (it goes the way it did without the release: to the turn as the person's words, not read as a command)
  assert.deepEqual(w.turns.calls, [["create", "ak-alice", "/qiet 22:00-08:00"]]);
});

test("a command typed right releases them as well", async () => {
  const { w, asked } = quietWorld();
  await w.router.handle(message("/quiet 22:00-08:00"));
  await w.router.settled();
  assert.deepEqual(asked, [ALICE.id]);
  assert.ok(
    said(w).some((line) => line.includes("22:00-08:00")),
    said(w).join(" | "),
  );
});

test("a press of a button in the 1:1 chat releases them", async () => {
  const { w, asked } = quietWorld();
  await w.router.handle(clickOf("bind", {}));
  await w.router.settled();
  assert.deepEqual(asked, [ALICE.id]);
});

test("a message in a group releases nothing: the group is not the person's own chat", async () => {
  const { w, asked } = quietWorld();
  groupAsked(w);
  const inGroup = message("hello team", { kind: "group", conversation: "g-1" });
  await w.router.handle({ ...inGroup, mentioned: true });
  await w.router.settled();
  assert.deepEqual(asked, []);
  assert.deepEqual(w.turns.calls, [["create", "ak-alice", "hello team"]]);
});

test("a release that fails is logged and never costs the person their message", async () => {
  const warnings: string[] = [];
  const logger: Logger = {
    ...silentLogger,
    warn: (text, fields) => void warnings.push(`${text} ${JSON.stringify(fields)}`),
  };
  const { w, asked } = quietWorld({
    logger,
    proactive: { releaseApprovals: () => Promise.reject(new TypeError("the store is busy")) },
  });
  await w.router.handle(message("hello"));
  await w.router.settled();
  assert.deepEqual(asked, []);
  assert.deepEqual(w.turns.calls, [["create", "ak-alice", "hello"]]);
  assert.deepEqual(warnings, [
    'approvals held in quiet hours could not be delivered to a person who wrote {"error":"TypeError"}',
  ]);
});
