// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The reader's speaker gives up a send that never comes back once the reader is cancelled (`remote/follow/speaker.ts`): Python's
// task cancel cuts the awaited send off; without that, a stop that timed out waited for the reader for ever.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Conversation, OutMessage } from "../../src/ports/surface.js";
import { silentLogger } from "../../src/ports/logger.js";
import { TypedEchoes } from "../../src/remote/follow/echoes.js";
import { BurstSpeaker } from "../../src/remote/follow/speaker.js";
import { RemoteTurnState } from "../../src/remote/turn-state.js";
import { FakeClock } from "../../../../test-support/clock.js";
import { openTestStore } from "../../../../test-support/store.js";
import { TEST_TIMINGS, WORLD_ERRORS } from "../../../../test-support/remote-world.js";
import { BOT_NAME } from "../../src/branding.js";

const CHAT = "aad-a";

/** A speaker with text waiting, whose chat's sends never come back; and the sends it tried. */
function speakerThatHangs(
  cutOff: AbortSignal,
  reachable = true,
  post: (message: OutMessage) => Promise<string | undefined> = () => new Promise<never>(() => undefined),
) {
  const { store } = openTestStore();
  store.references.saveReference(CHAT, { conversation: { id: "conv-a" } });
  store.remoteState.attachRemote(CHAT, {
    sessionId: "s1",
    connectorId: "c1",
    agentId: "codex",
    agentLabel: "⬛ Codex",
    host: "dev-pod",
    cwd: "/repo",
  });
  const sends: OutMessage[] = [];
  const deleted: string[] = [];
  const conversation = {
    caps: { messageIds: true, delete: true, edit: true },
    delete: (id: string) => {
      deleted.push(id);
      return Promise.resolve({ ok: true, value: undefined });
    },
    send: (message: OutMessage) => {
      sends.push(message);
      return new Promise<never>(() => undefined); // (Teams never answers)
    },
    post,
  } as unknown as Conversation;
  const echoes = new TypedEchoes();
  const held: { text: string; eventId: string }[] = [];
  const turn = new RemoteTurnState(WORLD_ERRORS);
  const chunk = (id: string, text: string) => ({
    id,
    name: "agent_message_chunk",
    data: { data: { update: { content: { text } } } },
  });
  const speaker = new BurstSpeaker(
    CHAT,
    "s1",
    {
      clock: new FakeClock(),
      logger: silentLogger,
      timings: TEST_TIMINGS,
      reach: {
        reachable: () => reachable,
        muted: () => null,
        holdRemote: (_chat, _label, text, eventId) => {
          // (as the assistant holds it: one burst once, by its event)
          if (!held.some((h) => h.eventId === eventId)) held.push({ text, eventId });
        },
      },
      remoteState: store.remoteState,
      references: store.references,
      echoes,
      conversationFor: () => conversation,
      showPermission: () => new Promise<never>(() => undefined), // (the card's send never comes back either)
      lang: () => "en",
      direct: () => false,
      typed: () => false,
      botName: BOT_NAME,
    },
    turn,
    cutOff,
  );
  speaker.feed(chunk("41", "Said on its own."));
  return { speaker, sends, held, chunk, echoes, deleted };
}

/** Every continuation that is ready runs (no timer, no clock). */
const ready = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("a send that never comes back is given up when the reader is cancelled", async () => {
  const cancel = new AbortController();
  const { speaker, sends } = speakerThatHangs(cancel.signal);
  let done: boolean | undefined;
  void speaker.flush({ force: true, holdOnFailure: false }, "1").then((moved) => {
    done = moved;
  });
  await ready();
  assert.equal(sends.length, 1);
  assert.equal(done, undefined); // (the send is in flight)
  cancel.abort();
  await ready();
  assert.equal(done, false); // given up: not delivered, so the safe position did not move
  assert.equal(speaker.waiting, true); // and the text still waits (the follower's stop holds it)
});

test("a reader cancelled before it speaks sends nothing it waits for", async () => {
  const cancel = new AbortController();
  cancel.abort();
  const { speaker } = speakerThatHangs(cancel.signal);
  let done: boolean | undefined;
  void speaker.flush({ force: true, holdOnFailure: false }, "1").then((moved) => {
    done = moved;
  });
  await ready();
  assert.equal(done, false);
});

test("what is held carries the id of the event it came with, and holding it again holds it once", async () => {
  const { speaker, held, chunk } = speakerThatHangs(new AbortController().signal, false); // (the person may not be woken)
  assert.equal(await speaker.flush({ force: false, holdOnFailure: false }, "41"), true);
  assert.deepEqual(held, [{ text: "Said on its own.", eventId: "41" }]);
  speaker.feed(chunk("41", "Said on its own.")); // the same event read again (a reader that started over): the same hold
  await speaker.flush({ force: false, holdOnFailure: false }, "41");
  assert.equal(held.length, 1);
  speaker.feed(chunk("42", "Said later."));
  await speaker.flush({ force: false, holdOnFailure: false }, "42");
  assert.deepEqual(held.at(-1), { text: "Said later.", eventId: "42" });
});

test("a permission card that never goes out does not hold a cancelled reader", async () => {
  const cancel = new AbortController();
  const { speaker } = speakerThatHangs(cancel.signal);
  let done = false;
  void speaker.ask({ actionId: "a1", tool: "Run make" }).then(() => {
    done = true;
  });
  await ready();
  assert.equal(done, false); // (the card is in flight)
  cancel.abort();
  await ready();
  assert.equal(done, true);
});

test("the end of a session that is never told does not hold a cancelled reader", async () => {
  const cancel = new AbortController();
  const { speaker } = speakerThatHangs(cancel.signal);
  let done = false;
  void speaker.ended("adapter_gone").then(() => {
    done = true;
  });
  await ready();
  assert.equal(done, false);
  cancel.abort();
  await ready();
  assert.equal(done, true);
});

test("a prompt typed at the terminal whose post lands after the reader was cancelled is still kept under its id", async () => {
  const cancel = new AbortController();
  let land: (id: string) => void = () => undefined;
  const { speaker, echoes } = speakerThatHangs(
    cancel.signal,
    true,
    () =>
      new Promise<string>((resolve) => {
        land = resolve;
      }),
  );
  let done = false;
  void speaker.typed("run the linter", "u-1").then(() => {
    done = true;
  });
  await ready();
  assert.equal(done, false); // (the post is in flight)
  cancel.abort();
  await ready();
  assert.equal(done, true); // (the reader is not held by it)
  land("m-1"); // (Teams posts it late)
  await ready();
  assert.deepEqual(echoes.of("u-1"), ["m-1"]);
});

test("a retraction that comes before the post of a typed prompt lands takes its message away as soon as it is recorded", async () => {
  const cancel = new AbortController();
  let land: (id: string) => void = () => undefined;
  const { speaker, echoes, deleted } = speakerThatHangs(
    cancel.signal,
    true,
    () =>
      new Promise<string>((resolve) => {
        land = resolve;
      }),
  );
  void speaker.typed("run the linter", "u-1");
  await ready();
  cancel.abort(); // (the reader was stopped to hand the session on; its post is still in flight)
  await ready();
  await speaker.retract("u-1"); // (the next reader hears the retraction first: nothing is recorded yet)
  assert.deepEqual(deleted, []);
  land("m-1"); // (Teams posts it late)
  await ready();
  assert.deepEqual(deleted, ["m-1"], "the message goes as soon as it is recorded");
  assert.deepEqual(echoes.of("u-1"), [], "and is forgotten");
  assert.deepEqual([...echoes.pending()], []);
});
