// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// `/stop` is a command to the assistant itself: a session the chat is attached to never gets it, busy or not, in a 1:1 chat or a
// group, however it is written. What interrupts a session is the button on that session's own card or on its row in the lists.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { InboundQuote } from "../../../src/ports/surface.js";
import { remoteText } from "../../../src/locales/remote.js";
import type { FakeCommand } from "../../../../../test-support/remote-fake.js";
import { ALICE as CLAW_ALICE, Script, USER_A } from "../../../../../test-support/remote-world.js";
import { type Json, buttonsIn, dataOf, textsIn } from "../../remote/e2e/menu.js";
import { message } from "../world.js";
import { type Routed, TWO_AGENTS, attachedThroughRouter, routed } from "./remote-routed.js";

/** Every way of writing it that the chat reads as `/stop` while it is attached. */
const SPELLINGS = [
  "/stop",
  "/STOP",
  " /stop ",
  "／stop",
  "/stop.",
  "/stop 。",
  "/stop，",
  "/stop…",
  "/ stop",
  "、stop",
  "//stop",
  "／ＳＴＯＰ",
  "\u200b/stop\u00a0",
  "`/stop`",
  "/停止",
  "stop",
  "Stop",
  "Stop.",
  "停",
  "停止。",
  "停一下",
  "停掉它",
  "stop the agent",
];
const DIRECT = { remote: { direct: true } } as const;
const GROUP_KEY = "aad-a#g-1";
const GOES_ON = {
  en: "I have nothing running. The attached session goes on.",
  zh: "我没有在运行的任务，接入的会话照常继续。",
};

/** What went to the machine for the attached session after it started (`resume`: it was attached again). */
const sent = (w: Routed): string[] =>
  w.rw.server.commands
    .filter((c) => c.type !== "session.new" && c.type !== "resume")
    .map((c) => (c.type === "prompt" ? String(c.body["text"]) : c.type));

/** An agent that starts each prompt's turn and leaves it running. */
function busyAgent(): { script: Script; prompts: FakeCommand[] } {
  const script = new Script();
  const prompts: FakeCommand[] = [];
  script.onPrompt = (_srv, _sid, cmd) => {
    prompts.push(cmd);
    return Promise.resolve();
  };
  return { script, prompts };
}

/** The attached session is at work on "long job", and "and then this" waits behind it. */
async function atWork(w: Routed): Promise<{ sid: string; prompts: FakeCommand[] }> {
  const { script, prompts } = busyAgent();
  const sid = await attachedThroughRouter(w, script);
  await w.r.router.handle(message("long job"));
  await w.rw.until(() => prompts.length === 1);
  await w.r.router.handle(message("and then this"));
  await w.rw.until(() => prompts.length === 2);
  return { sid, prompts };
}

/** The two turns end as they would have with no `/stop`: each answer comes to the chat. */
async function bothAnswer(w: Routed, sid: string, prompts: readonly FakeCommand[]): Promise<void> {
  for (const [i, cmd] of prompts.entries()) {
    await w.rw.server.say(sid, `Answer ${String(i + 1)}.`);
    await w.rw.server.emit(sid, "turn_end", {
      stopReason: "end_turn",
      cmd_id: cmd.cmd_id ?? null,
      cmd_seq: w.rw.server.commands.indexOf(cmd) + 1,
    });
    await w.rw.until(() => w.rw.said().some((t) => t.includes(`Answer ${String(i + 1)}.`)));
  }
  await w.rw.idle();
}

for (const options of [DIRECT, {}])
  test(`/stop, however it is written, never reaches a busy session (${"remote" in options ? "direct chat" : "status card"})`, () =>
    routed(async (w) => {
      const { sid, prompts } = await atWork(w);
      for (const said of SPELLINGS) {
        await w.r.router.handle(message(said));
        assert.deepEqual(sent(w), ["long job", "and then this"], `${said}: nothing went to the session`);
        assert.ok(Object.values(GOES_ON).includes(w.rw.last()), `${said}: ${w.rw.last()}`);
        assert.equal(w.attachedSession(), sid, `${said}: still attached`);
      }
      // (what was sent to the session was not given up either: both turns are read to their ends)
      await bothAnswer(w, sid, prompts);
    }, options));

/** A command of the chat however its slash and its end are written, and one with words that make it no command. */
const COMMANDS = [
  "/agents.",
  "／agents",
  "/help?",
  "／help",
  "/new 。",
  "／new",
  "／whoami",
  "/whoami.",
  "、agents。",
  "／board",
];
const WITH_WORDS = ["/stop the build", "/stop，别跑了", "／stop now", "/new fix the tests", "／help me"];
const QUOTE: InboundQuote = {
  messageId: "m-1",
  author: "Bob",
  text: "the build is red",
  fromBot: false,
  sentAt: "",
  deleted: false,
  source: "entity",
};
const FILE = { name: "notes.md", type: "md", handle: {} };

for (const group of [false, true])
  test(`a command of the chat is never a prompt of the attached session (${group ? "group" : "1:1"})`, () =>
    routed(async (w) => {
      const { script, prompts } = busyAgent();
      await attachedThroughRouter(w, script);
      const chat = group ? ({ kind: "group" } as const) : {};
      if (group) {
        await w.say("/agent detach");
        await w.say("切到 dev-pod 上的 codex 会话", { group });
      }
      await w.r.router.handle(message("long job", chat));
      await w.rw.until(() => prompts.length === 1);
      for (const said of [...COMMANDS, ...WITH_WORDS]) {
        await w.r.router.handle(message(said, chat));
        await w.r.router.settled();
        assert.deepEqual(sent(w), ["long job"], `${said}: nothing went to the session`);
      }
      for (const more of [{ quotes: [QUOTE] }, { files: [FILE] }])
        for (const said of ["/stop", "/stop 。", "／stop", "Stop.", "／agents", "/stop the build"]) {
          await w.r.router.handle({ ...message(said, chat), ...more });
          await w.r.router.settled();
          assert.deepEqual(sent(w), ["long job"], `${said} with ${Object.keys(more).join("")}`);
        }
    }, DIRECT));

test("/stop to a chat whose session is idle says the same, and the next message still goes to the session", () =>
  routed(async (w) => {
    const { script, prompts } = busyAgent();
    const sid = await attachedThroughRouter(w, script);
    await w.r.router.handle(message("/stop"));
    assert.equal(w.rw.last(), GOES_ON.en);
    await w.r.router.handle(message("go on"));
    await w.rw.until(() => prompts.length === 1);
    assert.deepEqual(sent(w), ["go on"]);
    await bothAnswer(w, sid, prompts);
  }, DIRECT));

test("/stop in a group bound to a busy session never reaches the session", () =>
  routed(async (w) => {
    w.rw.server.addConnector(CLAW_ALICE, "dev-pod", TWO_AGENTS);
    const { script, prompts } = busyAgent();
    w.rw.server.onCommand = script.hook;
    await w.say("/agent new claude /home/me/repo");
    await w.say("/agent detach");
    await w.say("切到 dev-pod 上的 claude 会话", { group: true });
    const sid = w.rw.test.store.remoteState.attachedRemote(GROUP_KEY)?.sessionId ?? "";
    assert.ok(sid, w.rw.said().join("\n"));
    await w.r.router.handle(message("long job", { kind: "group" }));
    await w.rw.until(() => prompts.length === 1);
    for (const said of SPELLINGS) {
      await w.r.router.handle(message(said, { kind: "group" }));
      assert.deepEqual(sent(w), ["long job"], `${said}: nothing went to the session`);
      assert.ok(Object.values(GOES_ON).includes(w.rw.last()), `${said}: ${w.rw.last()}`);
      assert.equal(w.rw.test.store.remoteState.attachedRemote(GROUP_KEY)?.sessionId, sid, `${said}: still bound`);
    }
    assert.deepEqual(w.r.turns.calls, [], "and it is no message for the assistant either");
    await bothAnswer(w, sid, prompts);
  }));

test("/stop while attached ends the assistant's own turn alone, says the session goes on, and an error is said as one", () =>
  routed(async (w) => {
    let release = (): void => undefined;
    w.r.turns.hold = new Promise((resolve) => {
      release = resolve;
    });
    await w.r.router.handle(message("look into it")); // (asked before the chat was attached: it still runs)
    const { sid } = await atWork(w);
    const interrupts = () => w.r.claw.calls.filter((c) => c[0] === "interrupt").length;
    w.r.claw.interruptFails = "unreachable";
    await w.r.router.handle(message("/stop"));
    assert.equal(
      w.rw.last(),
      "I could not reach PrimusClaw to stop it. Please send /stop again in a moment. The attached session goes on.",
    );
    w.r.claw.interruptFails = 503;
    await w.r.router.handle(message("/stop"));
    assert.equal(w.rw.last(), "PrimusClaw could not stop the task (error 503). The attached session goes on.");
    w.r.claw.interruptFails = undefined;
    await w.r.router.handle(message("/stop"));
    assert.equal(w.rw.last(), "Stopping the running task. The attached session goes on.");
    assert.equal(interrupts(), 3);
    release();
    await w.r.router.settled();
    await w.r.router.handle(message("/stop")); // (again: nothing of the assistant's runs now)
    assert.equal(w.rw.last(), GOES_ON.en);
    assert.equal(interrupts(), 3);
    assert.deepEqual(sent(w), ["long job", "and then this"]);
    assert.equal(w.attachedSession(), sid);
  }, DIRECT));

test("/stop while attached says that a queued message was dropped, also when nothing runs yet", () =>
  routed(async (w) => {
    let started = (): void => undefined;
    w.r.turns.holdBeforeRunning = new Promise((resolve) => {
      started = resolve;
    });
    await w.r.router.handle(message("look into it")); // (its session is not made yet: nothing runs)
    await w.r.router.handle(message("and that"));
    await attachedThroughRouter(w);
    await w.r.router.handle(message("/stop"));
    assert.equal(
      w.rw.last(),
      "Nothing is running. The message queued behind it was dropped too. The attached session goes on.",
    );
    started();
    await w.r.router.settled();
    assert.equal(w.r.turns.calls.length, 1); // ("and that" is never asked)
  }, DIRECT));

test("with the assistant on, /stop in an attached chat is the assistant's, told that a session is attached", () => {
  const stops: unknown[] = [];
  const assistant = {
    on: () => true,
    stop: (...args: unknown[]) => (stops.push(args.slice(3)), Promise.resolve(true)),
  };
  return routed(
    async (w) => {
      const { sid } = await atWork(w);
      for (const said of ["/stop", "停掉它"]) await w.r.router.handle(message(said));
      assert.deepEqual(stops, [
        [undefined, "en", true],
        [undefined, "zh", true],
      ]);
      assert.deepEqual(sent(w), ["long job", "and then this"]);
      await w.say("/agent detach");
      await w.r.router.handle(message("/stop"));
      assert.deepEqual(stops.at(-1), [undefined, "zh", false], "not attached: as it always was");
      assert.equal(w.attachedSession(), null, sid);
    },
    { ...DIRECT, assistant },
  );
});

test("in a direct chat the session is interrupted on purpose from its row in /agents, by a button that says so", () =>
  routed(async (w) => {
    const { sid } = await atWork(w);
    await w.r.router.handle(message("/agents"));
    const stops: Json[] = buttonsIn(w.rw.cards().at(-1) ?? {}).filter((b) => dataOf(b)["op"] === "stop");
    assert.deepEqual(
      stops.map((b) => [b["title"], dataOf(b)["session_id"]]),
      [[remoteText.in("en").stop, sid]],
    );
    await w.r.router.handle(w.rw.asTeamsSendsIt(dataOf(stops[0]), USER_A, "card-1"));
    assert.deepEqual(sent(w), ["long job", "and then this", "cancel"]);
    const lines = textsIn(w.rw.cards().at(-1) ?? {});
    assert.ok(lines.includes("Stopping the agent. The message queued behind it was dropped too."), lines.join(" | "));
    await w.rw.idle();
    assert.equal(w.attachedSession(), sid);
  }, DIRECT));
