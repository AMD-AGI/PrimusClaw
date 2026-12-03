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

test("the record of shown prompts gives a message once, and keeps only the newest few", () => {
  const echoes = new TypedEchoes();
  echoes.remember("a", "m-a");
  assert.equal(echoes.take("a"), "m-a");
  assert.equal(echoes.take("a"), undefined, "taken once");
  assert.equal(echoes.take("never shown"), undefined);
  for (let i = 0; i < ECHOES_KEPT + 5; i++) echoes.remember(`p${String(i)}`, `m${String(i)}`);
  assert.equal(echoes.take("p0"), undefined, "the oldest was let go");
  assert.equal(echoes.take(`p${String(ECHOES_KEPT + 4)}`), `m${String(ECHOES_KEPT + 4)}`);
});
