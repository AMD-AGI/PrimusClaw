// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The Stop button of an attached session, on its own card and on its row in the lists (in a direct chat, the only card there is):
// the one way a person interrupts the session from the chat. Every ending: it ended, nothing ran, refused, unreachable, pressed
// again, pressed on an old card.
import assert from "node:assert/strict";
import { test } from "node:test";

import { remoteAgentText } from "../../../src/locales/remote-agents.js";
import { remoteText } from "../../../src/locales/remote.js";
import type { FakeCommand } from "../../../../../test-support/remote-fake.js";
import { ALICE, type RemoteWorld, Script, remoteWorld } from "../../../../../test-support/remote-world.js";
import { AAD, attached, en } from "./helpers.js";
import {
  type Json,
  ATTACH_AGENT,
  Watching,
  agentsCard,
  attachCaps,
  buttonsIn,
  dataOf,
  edits,
  insides,
  press,
  shown,
  tap,
  textsIn,
} from "./menu.js";
import { attachedToTerminal } from "./terminal.js";

const STOP = remoteText.in("en").stop;
const WATCH_ONLY = "Watch only (the terminal keeps working)";
const DIRECT = { direct: true } as const;

/** A chat attached to an agent at work on "run everything" that does not end when it is told to cancel. */
async function running(w: RemoteWorld, cancelEnds = true): Promise<{ sid: string; prompts: FakeCommand[] }> {
  const script = new Script({ cancelEnds });
  const prompts: FakeCommand[] = [];
  script.onPrompt = async (srv, sid, cmd) => {
    prompts.push(cmd);
    await srv.tool(sid, "t1", "Run the whole test suite");
  };
  const { sid } = await attached(w, script);
  await w.send("run everything");
  await w.until(() => prompts.length === 1 && w.remote.busyChats().length > 0);
  return { sid, prompts };
}

const cancels = (w: RemoteWorld): number => w.server.commandsOf("cancel").length;

/** The sessions card, as `/agent sessions` or Switch shows it. */
async function sessionsCard(w: RemoteWorld): Promise<Json> {
  await w.click({ primusclaw: "remote", op: "switch", session_id: "" });
  const card = edits(w).at(-1);
  assert.ok(card);
  return card;
}

test("the button says it stops the session, in both languages, and both lists offer it on the attached session's row alone", () =>
  remoteWorld(async (w) => {
    assert.equal(STOP, "Stop the session's turn");
    assert.equal(remoteText.in("zh").stop, "停止会话当前任务");
    // (the texts that point to the button call it by its name)
    for (const lang of ["en", "zh"] as const)
      for (const line of [remoteAgentText.in(lang).stopFirst, remoteAgentText.in(lang).noAnswerableOption]) {
        assert.ok(line.includes(remoteText.in(lang).stop), line);
        assert.ok(!line.includes("/stop"), line);
      }
    const { cid, sid } = await attached(w);
    w.server.addSession(ALICE, cid, "claude", { cwd: "/home/me/other" });
    await w.say("/agents");
    for (const [view, card] of [
      ["agents", w.cards().at(-1) ?? {}],
      ["sessions", await sessionsCard(w)],
    ] as const) {
      const stops: Json[] = buttonsIn(card).filter((b) => b["title"] === STOP);
      assert.deepEqual(stops.map(dataOf), [{ primusclaw: "remote", op: "stop", session_id: sid, view }]);
    }
  }, DIRECT));

for (const view of ["agents", "sessions"] as const)
  test(`in a direct chat Stop on the session's row in the ${view} list cancels its turn, and the list says so`, () =>
    remoteWorld(async (w) => {
      await running(w);
      let card: Json;
      if (view === "agents") {
        await w.send("/agents");
        card = w.cards().at(-1) ?? {};
      } else card = await sessionsCard(w);
      await w.click(tap(card, STOP), undefined, "list-1");
      await w.idle();
      assert.equal(cancels(w), 1);
      const after = edits(w, "list-1").at(-1);
      assert.ok(after && textsIn(after).includes("Stopping the agent."), JSON.stringify(after));
      assert.equal(w.answer(), "Stopped.");
      assert.ok(w.test.store.remoteState.attachedRemote(AAD), "the chat stays attached");
      // (pressed on the card it left: nothing runs now)
      await press(w, after, STOP);
      assert.equal(cancels(w), 1);
      assert.ok(textsIn(edits(w).at(-1) ?? {}).includes("The session has nothing running."));
    }, DIRECT));

test("one press that comes twice cancels once and keeps reading the turn", () =>
  remoteWorld(async (w) => {
    const { sid } = await running(w, false);
    await w.pressStop();
    await w.pressStop();
    assert.equal(cancels(w), 1);
    assert.deepEqual(w.said().slice(-2), [en.stopping, en.stopping]);
    assert.ok(w.remote.busyChats().length > 0, "the turn is still read");
    await w.server.say(sid, "Cut short here.");
    await w.server.end(sid, "cancelled");
    await w.idle();
    assert.equal(w.answer(), "Cut short here.");
  }));

test("a press Claw refuses, or that does not reach it, says so, and the next one asks again", () =>
  remoteWorld(async (w) => {
    await running(w);
    w.server.failOn("POST", "/commands", 500);
    await w.pressStop();
    assert.ok(w.last().includes("could not take that"), w.last());
    assert.equal(cancels(w), 0);
    assert.ok(w.remote.busyChats().length > 0, "the turn goes on and is still read");
    w.server.fail.clear();
    await w.pressStop();
    await w.idle();
    assert.equal(cancels(w), 1);
    assert.equal(w.answer(), "Stopped.");
  }));

test("a press after the turn ended on its own cancels nothing and says so", () =>
  remoteWorld(async (w) => {
    const { sid } = await running(w);
    await w.server.say(sid, "All green.");
    await w.server.end(sid);
    await w.idle();
    await w.pressStop();
    assert.equal(cancels(w), 0);
    assert.equal(w.last(), "The session has nothing running.");
  }));

test("a press on the card of a session the chat has left, or while it is on another one, cancels nothing", () =>
  remoteWorld(async (w) => {
    const script = new Script({ cancelEnds: false });
    const { sid } = await attached(w, script);
    const card = shown(w);
    await w.say("/agent new claude /home/me/other");
    script.onPrompt = (srv, session) => srv.tool(session, "t1", "Run the whole test suite").then(() => undefined);
    await w.send("run everything");
    await w.until(() => w.server.commandsOf("prompt").length === 1);
    const now = w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";
    assert.ok(now && now !== sid, now);
    await press(w, card, STOP, { settle: false });
    assert.equal(cancels(w), 0, "the session the chat is on now is not the one the card names");
    assert.ok(textsIn(edits(w).at(-1) ?? {}).includes(en.otherSessionCard));
    await w.server.end(now);
    await w.idle();
    await w.say("/agent detach");
    await press(w, card, STOP);
    assert.equal(cancels(w), 0);
    assert.ok(textsIn(edits(w).at(-1) ?? {}).includes(en.notAttachedCard));
  }));

test("the row of a session that is only watched has no Stop: the terminal runs it", () =>
  remoteWorld(async (w) => {
    w.server.addConnector(ALICE, "dev-pod", ATTACH_AGENT, { caps: attachCaps(w.test.clock.epochMs() / 1000) });
    w.server.onCommand = new Watching().hook;
    await press(w, await agentsCard(w), WATCH_ONLY);
    await w.idle();
    assert.ok(w.test.store.remoteState.attachedRemote(AAD));
    assert.ok(!buttonsIn(await agentsCard(w)).some((b) => dataOf(b)["op"] === "stop"));
  }));

const STOP_TERMINAL = remoteText.in("zh").stopTerminal;
const attachedId = (w: RemoteWorld): string => w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";

/** The list as it is now, while a turn runs (the chat does not go quiet), and whether the attached session's row offers Stop. */
async function listNow(w: RemoteWorld): Promise<{ card: Json; stop: boolean }> {
  await w.send("/agents");
  const card = w.cards().at(-1) ?? {};
  return { card, stop: buttonsIn(card).some((b) => b["title"] === STOP_TERMINAL) };
}

test("a turn started at the terminal has no Stop in the list, and a press on an older card says nothing was interrupted", () =>
  remoteWorld(async (w) => {
    const { sid, emit, seq } = await attachedToTerminal(w);
    assert.equal((await listNow(w)).stop, false, "nothing runs");
    await w.send("跑一下测试");
    await w.until(() => w.server.commandsOf("prompt").length === 1);
    const { card, stop } = await listNow(w);
    assert.equal(stop, true, "sent from the chat");
    await emit("turn_end", {
      stopReason: "end_turn",
      cmd_id: w.server.commandsOf("prompt")[0]?.cmd_id ?? null,
      cmd_seq: seq(0),
    });
    await w.idle();
    // The person at the terminal starts one of their own.
    const from = w.operations().length;
    const typed = (text: string): Promise<number> =>
      emit("user_message_chunk", { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } } });
    await typed("再跑一遍");
    await w.server.tool(sid, "t9", "Run the whole test suite");
    await typed("也看下日志"); // (what is read last: the chat has read the turn's first step by then)
    await w.until(() => JSON.stringify(w.operations().slice(from)).includes("也看下日志"));
    assert.equal((await listNow(w)).stop, false, "the terminal's own turn");
    await press(w, card, STOP_TERMINAL, { settle: false });
    assert.equal(cancels(w), 0);
    const said = textsIn(edits(w).at(-1) ?? {});
    assert.ok(
      said.includes("终端里正在跑的任务是在那边发起的，没有打断。要停它，请在终端里按 Esc。"),
      said.join(" | "),
    );
  }, DIRECT));

test("after a worker restart a terminal's row has no Stop either, whether or not Claw can say that it is a terminal", () =>
  remoteWorld(async (w) => {
    await attachedToTerminal(w);
    // (as after a restart: what a session is, is kept in memory)
    const forget = (): void => {
      const { chats } = insides(w);
      chats.readOnlyKnown.clear();
      chats.terminalInput.clear();
    };
    forget();
    w.server.failOn("GET", "/events", 500);
    assert.equal((await listNow(w)).stop, false, "it cannot be read");
    w.server.fail.clear();
    forget();
    assert.equal((await listNow(w)).stop, false, "read back");
    assert.equal(insides(w).chats.terminalInput.get(AAD), attachedId(w));
  }, DIRECT));

test("only the chat whose session card is its window is windowed", () =>
  remoteWorld(async (w) => {
    assert.equal(w.remote.windowed(AAD), false); // (not attached)
    await attached(w);
    const window = w.test.store.remoteState.attachedRemote(AAD)?.window;
    assert.equal(w.remote.windowed(AAD), window === "card");
    w.test.store.remoteState.setRemoteWindow(AAD, "card");
    assert.equal(w.remote.windowed(AAD), true);
    w.test.store.remoteState.setRemoteWindow(AAD, "chat");
    assert.equal(w.remote.windowed(AAD), false);
  }));
