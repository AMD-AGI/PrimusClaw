// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// Which prompts of a session are not over: kept for the sessions used last only, so a worker that runs for weeks does not keep a
// record of every session it ever saw.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ChatRegistry, PROMPT_SESSIONS_KEPT } from "../../src/remote/chats.js";

test("a prompt is open from its send to its end, also when its end was read before the send answered", () => {
  const chats = new ChatRegistry();
  chats.promptSent("s", 4);
  assert.equal(chats.promptsOpen("s"), true);
  chats.promptEnded("s", 4);
  assert.equal(chats.promptsOpen("s"), false);
  chats.promptEnded("s", 6);
  chats.promptSent("s", 6);
  assert.equal(chats.promptsOpen("s"), false);
});

test("the session used longest ago is forgotten first, and no more than the limit are kept", () => {
  const chats = new ChatRegistry();
  chats.promptSent("first", 1);
  chats.promptSent("second", 1);
  for (let i = 0; i < PROMPT_SESSIONS_KEPT - 2; i++) {
    chats.promptSent(`s${String(i)}`, 1);
    chats.promptEnded(`s${String(i)}`, 1);
  }
  chats.promptSent("first", 2); // (used again)
  chats.promptSent("one more", 1);
  assert.deepEqual(
    ["first", "second", "one more"].map((s) => chats.promptsOpen(s)),
    [true, false, true],
  );
});
