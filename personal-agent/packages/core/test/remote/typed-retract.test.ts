// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// What a prompt typed at the terminal a chat shares looks like in the chat when Claude Code puts it back into the terminal's box
// (Esc before anything came of it) and the person sends another in its place: the terminal shows one prompt, so the chat does. The
// connector says it with `user_message_retracted` (connector/src/prompt-rewind.ts); a prompt is named by the `messageId` its
// `user_message_chunk` carried.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ECHOES_KEPT, TypedEchoes } from "../../src/remote/follow/echoes.js";
import type { JsonObject } from "../../src/json.js";
import { decode } from "../../src/remote/events.js";
import { WORLD_ERRORS } from "../../../../test-support/remote-world.js";

const frame = (name: string, update: JsonObject) => ({ name, id: "1", data: { data: { update } } });

test("a prompt typed at the terminal is read with the id the connector gave it, and a prompt taken back is read as that id", () => {
  const typed = decode(
    frame("user_message_chunk", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "run it" },
      messageId: "u-1",
    }),
    WORLD_ERRORS,
  );
  assert.deepEqual([typed.typed, typed.typedId, typed.retracted], ["run it", "u-1", null]);
  // (a connector that gives no id: the prompt is shown as before, and cannot be taken back)
  const old = decode(frame("user_message_chunk", { content: { type: "text", text: "run it" } }), WORLD_ERRORS);
  assert.deepEqual([old.typed, old.typedId], ["run it", null]);
  const back = decode(frame("user_message_retracted", { messageId: "u-1" }), WORLD_ERRORS);
  assert.deepEqual([back.retracted, back.typed], ["u-1", null]);
  // (a retraction that names nothing usable takes nothing away)
  for (const update of [{}, { messageId: "" }, { messageId: 7 }, { messageId: "x".repeat(200) }]) {
    assert.equal(decode(frame("user_message_retracted", update), WORLD_ERRORS).retracted, null, JSON.stringify(update));
  }
});

test("a prompt taken back before any message of it is recorded is marked taken back when one is", () => {
  const echoes = new TypedEchoes();
  assert.equal(echoes.takeBack("a"), false, "nothing to take away yet");
  echoes.remember("a", "m-a1");
  assert.deepEqual([...echoes.pending()], [["a", 0]]);
  echoes.remember("b", "m-b1"); // (another prompt is not touched)
  assert.deepEqual([...echoes.pending()], [["a", 0]]);
});

test("the record of shown prompts keeps every message of a prompt, marks one the terminal took back until it is settled, and keeps only the newest few", () => {
  const echoes = new TypedEchoes();
  echoes.remember("a", "m-a1");
  echoes.remember("a", "m-a2"); // (a prompt with two blocks of text is shown as two messages)
  assert.deepEqual(echoes.of("a"), ["m-a1", "m-a2"]);
  assert.equal(echoes.takeBack("never shown"), false);
  assert.deepEqual([...echoes.pending()], [], "a prompt that stands is not pending");
  assert.equal(echoes.takeBack("a"), true);
  assert.deepEqual([...echoes.pending()], [["a", 0]]);
  echoes.settle("a", ["m-a2"]); // (the first was taken away, the second could not be)
  echoes.tried("a");
  assert.deepEqual(echoes.of("a"), ["m-a2"]);
  assert.deepEqual([...echoes.pending()], [["a", 1]]);
  echoes.settle("a", []);
  assert.deepEqual(echoes.of("a"), []);
  assert.deepEqual([...echoes.pending()], []);
  echoes.settle("never shown", ["m-x"]);
  assert.deepEqual(echoes.of("never shown"), [], "what was never shown is not made up by a settle");
  for (let i = 0; i < 40; i++) echoes.remember("long", `m${String(i)}`);
  assert.equal(echoes.of("long").length, 40, "every block of a long prompt is kept");
  for (let i = 0; i < ECHOES_KEPT + 5; i++) echoes.remember(`p${String(i)}`, `m${String(i)}`);
  assert.deepEqual(echoes.of("p0"), [], "the oldest was let go");
  assert.deepEqual(echoes.of(`p${String(ECHOES_KEPT + 4)}`), [`m${String(ECHOES_KEPT + 4)}`]);
});
