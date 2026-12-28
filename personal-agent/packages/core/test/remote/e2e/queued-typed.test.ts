// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// Messages sent behind the running turn of a conversation that is typed into a terminal. The connector types each one at once,
// so the session's Stop does not give them up in the chat: each is read on until the connector ends it or refuses it by name.
// The connector here is the test's: each prompt is only recorded, and the test says what the machine does and when.
import assert from "node:assert/strict";
import { test } from "node:test";

import { remoteAgentText } from "../../../src/locales/remote-agents.js";
import { remoteText } from "../../../src/locales/remote.js";
import { turnText } from "../../../src/locales/turn.js";
import { QUEUED_PROMPTS_MAX } from "../../../src/remote/chats.js";
import { describe } from "../../../src/remote/connector/reasons.js";
import type { FakeCommand, FakeRemote } from "../../../../../test-support/remote-fake.js";
import { ALICE, type RemoteWorld, Script, remoteWorld } from "../../../../../test-support/remote-world.js";
import { AAD, en } from "./helpers.js";
import { ATTACH_AGENT, type Json, agentsCard, attachCaps, buttonsIn, dataOf, press } from "./menu.js";

const CONNECT = { en: "Connect (the terminal keeps working)", zh: "连上（终端照常用）" };
const nowOf = (w: RemoteWorld): number => w.test.clock.epochMs() / 1000;

/** The caps of a connector that types into the terminal of the conversation it holds open (`r-live`). */
function typingCaps(w: RemoteWorld): Record<string, Json> {
  const caps = attachCaps(nowOf(w), { change: { terminal_input: true } });
  const live = ((caps["claude-attach"]?.["resumable"] ?? []) as Json[])[1];
  if (live) live["input"] = "terminal";
  return caps;
}

/** A connector for a conversation a terminal has open: it says so when the chat attaches, and the test says the rest. */
class Terminal extends Script {
  protected override async handle(srv: FakeRemote, cmd: FakeCommand): Promise<void> {
    if (cmd.type === "cancel") return; // (the test says how the turns end, by name)
    if (cmd.type !== "session.new") return super.handle(srv, cmd);
    await srv.emit(cmd.session_id, "session_started", {
      acp_session_id: "acp-1",
      attached: true,
      live_terminal: true,
      input: "terminal",
      modes: [],
      currentMode: null,
    });
  }
}

async function attached(w: RemoteWorld, lang: "en" | "zh" = "en", script = new Terminal()): Promise<string> {
  w.server.addConnector(ALICE, "dev-pod", ATTACH_AGENT, { caps: typingCaps(w) });
  w.server.onCommand = script.hook;
  await press(w, await agentsCard(w), CONNECT[lang]);
  await w.idle();
  const sid = w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";
  assert.ok(sid, w.said().join("\n"));
  return sid;
}

/** Claw's number of a command, as the fake answers it. */
const seqOf = (w: RemoteWorld, cmd: FakeCommand): number => w.server.commands.indexOf(cmd) + 1;

function end(w: RemoteWorld, sid: string, cmd: FakeCommand, stopReason = "end_turn"): Promise<number> {
  return w.server.emit(sid, "turn_end", { stopReason, cmd_id: cmd.cmd_id ?? null, cmd_seq: seqOf(w, cmd) });
}

/** Two messages sent: the first one's turn runs, the second waits behind it. */
async function twoSent(w: RemoteWorld): Promise<{ sid: string; prompts: FakeCommand[] }> {
  const prompts: FakeCommand[] = [];
  const script = new Terminal();
  script.onPrompt = (_srv: FakeRemote, _sid: string, cmd: FakeCommand) => {
    prompts.push(cmd);
    return Promise.resolve();
  };
  const sid = await attached(w, "en", script);
  await w.send("write the report");
  await w.until(() => prompts.length === 1);
  await w.send("second");
  await w.until(() => w.last() === en.inTerminal);
  return { sid, prompts };
}

test("Stop keeps reading the message the terminal already has: it is not said withdrawn, and its reply comes back", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    await w.pressStop();
    await w.until(() => w.said().includes(en.stopping + en.queuedKept({ n: 1 })));
    assert.ok(
      !w
        .said()
        .join("\n")
        .includes(en.queueDropped({ n: 1 }).trim()),
    );
    await end(w, sid, prompts[0] as FakeCommand, "cancelled");
    await w.server.say(sid, "Second answered.");
    await end(w, sid, prompts[1] as FakeCommand);
    await w.idle();
    assert.equal(w.answer(), "Second answered.");
  }));

test("where messages are typed into a terminal, the Stop on the session's row says it interrupts the terminal", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    await w.send("/agents");
    const stops: Json[] = buttonsIn(w.cards().at(-1) ?? {}).filter((b) => dataOf(b)["op"] === "stop");
    assert.deepEqual(
      stops.map((b) => b["title"]),
      ["Stop the session's turn (interrupts the terminal)"],
    );
    for (const cmd of prompts.slice()) await end(w, sid, cmd);
    await w.idle();
  }));

test("Stop whose connector does not have the queued message yet: it is refused by name and the person is told", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    await w.pressStop();
    await w.until(() => w.said().includes(en.stopping + en.queuedKept({ n: 1 })));
    await w.server.emit(sid, "command_rejected", {
      type: "prompt",
      reason: "cancelled",
      cmd_id: prompts[1]?.cmd_id ?? null,
      cmd_seq: seqOf(w, prompts[1] as FakeCommand),
    });
    await w.until(() => w.said().some((t) => t.startsWith(en.notThrough({ reason: "" }))));
    await end(w, sid, prompts[0] as FakeCommand, "cancelled");
    await w.idle(); // (no turn is read for the refused message)
  }));

test("no message sent behind a running turn is answered with an offer to /stop, up to the one past the limit", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    for (let n = 2; n <= QUEUED_PROMPTS_MAX; n++) {
      await w.send(`message ${String(n)}`);
      await w.until(() => w.said().filter((t) => t === en.inTerminal).length === n);
    }
    await w.send("one too many");
    await w.until(() => w.last() === en.queueFull({ n: QUEUED_PROMPTS_MAX, typed: true }));
    assert.doesNotMatch(w.said().join("\n"), /\/stop/);
    for (const lang of ["en", "zh"] as const) {
      const said = remoteAgentText.in(lang);
      const all = [said.inTerminal, said.notInTerminalYet({ why: "x" }), said.notThrough({ reason: "x" })];
      all.push(
        ...[1, 2].map((n) => said.queuedBehind({ n })),
        ...[true, false].map((typed) => said.queueFull({ n: 5, typed })),
      );
      assert.doesNotMatch(all.join("\n"), /\/stop/, lang);
    }
    for (const cmd of prompts.slice()) await end(w, sid, cmd);
    await w.idle();
  }));

/** How often the chat was given a text that says nothing came: "no text output" or a bare "Done". */
const emptyEndings = (w: RemoteWorld): number =>
  w.said().filter((t) => t.includes(remoteText.in("en").noTextOutput) || t === turnText.in("en").doneShort).length;

test("the end of a message an earlier one's turn took in (`folded`) says nothing: no 'no output', no message", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    await w.server.say(sid, "One reply for both.");
    await end(w, sid, prompts[0] as FakeCommand);
    await w.server.emit(sid, "turn_end", {
      stopReason: "end_turn",
      folded: true,
      cmd_id: prompts[1]?.cmd_id ?? null,
      cmd_seq: seqOf(w, prompts[1] as FakeCommand),
    });
    await w.idle();
    assert.equal(w.answer(), "One reply for both.");
    assert.equal(emptyEndings(w), 0, w.said().join("\n"));
  }));

test("in a streaming chat nothing is opened for a `folded` message: no bubble, no bare 'Done'", () =>
  remoteWorld(
    async (w) => {
      const { sid, prompts } = await twoSent(w);
      await w.server.say(sid, "One reply for both.");
      await end(w, sid, prompts[0] as FakeCommand);
      await w.server.emit(sid, "turn_end", {
        stopReason: "end_turn",
        folded: true,
        cmd_id: prompts[1]?.cmd_id ?? null,
        cmd_seq: seqOf(w, prompts[1] as FakeCommand),
      });
      await w.idle();
      const opened = w.surface.outbox.filter((r) => r.op === "stream.open");
      assert.equal(opened.length, 1, JSON.stringify(w.surface.outbox.map((r) => r.op)));
      assert.equal(emptyEndings(w), 0, w.said().join("\n"));
    },
    { streaming: true },
  ));

test("a folded end that was stopped says nothing either", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    await w.pressStop();
    await w.until(() => w.said().includes(en.stopping + en.queuedKept({ n: 1 })));
    await end(w, sid, prompts[0] as FakeCommand, "cancelled");
    await w.server.emit(sid, "turn_end", {
      stopReason: "cancelled",
      folded: true,
      cmd_id: prompts[1]?.cmd_id ?? null,
      cmd_seq: seqOf(w, prompts[1] as FakeCommand),
    });
    await w.idle();
    assert.equal(w.said().filter((t) => t === en.stopped).length, 1, w.said().join("\n"));
  }));

test("a second Stop before the stopped turn's end was read keeps reading the queued message, as it says", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    await w.pressStop();
    await w.until(() => w.said().includes(en.stopping + en.queuedKept({ n: 1 })));
    await w.pressStop({ later: true });
    await w.until(() => w.said().includes(en.stoppedWatching + en.queuedKept({ n: 1 })));
    await end(w, sid, prompts[0] as FakeCommand, "cancelled");
    await w.server.say(sid, "Second answered.");
    await end(w, sid, prompts[1] as FakeCommand);
    await w.idle();
    assert.equal(w.answer(), "Second answered.");
  }));

test("Stop the connector did not interrupt anything for: the chat says so, and the turn is not told as stopped", () =>
  remoteWorld(async (w) => {
    const { sid, prompts } = await twoSent(w);
    await w.pressStop();
    await w.until(() => w.said().includes(en.stopping + en.queuedKept({ n: 1 })));
    await w.server.emit(sid, "command_rejected", { type: "cancel", reason: "terminal_not_interrupted", cmd_id: "c-9" });
    await w.until(() => w.said().includes(describe("terminal_not_interrupted", "en")));
    await end(w, sid, prompts[0] as FakeCommand); // (no words of its own: still not "Stopped")
    await w.server.say(sid, "Second answered.");
    await end(w, sid, prompts[1] as FakeCommand);
    await w.idle();
    assert.ok(!w.said().includes(en.stopped), w.said().join("\n"));
    assert.equal(w.answer(), "Second answered.");
  }));

test('a connector restart over three messages in a terminal is said once, with no "continue" and no "cut short"', () =>
  remoteWorld(async (w) => {
    const prompts: FakeCommand[] = [];
    const script = new Terminal();
    script.onPrompt = (_srv: FakeRemote, _sid: string, cmd: FakeCommand) => {
      prompts.push(cmd);
      return Promise.resolve();
    };
    const sid = await attached(w, "en", script);
    for (const n of [0, 1, 2]) {
      await w.send(`message ${String(n)}`);
      await w.until(() => prompts.length === n + 1);
    }
    const before = w.said().length;
    await w.server.emit(sid, "session_recovered", {
      reason: "connector_restart",
      interrupted: true,
      continuing: false,
    });
    for (const [i, cmd] of prompts.entries())
      await w.server.emit(sid, "turn_end", {
        stopReason: "error",
        error: "connector_restarted",
        ...(i > 0 ? { folded: true } : {}),
        cmd_id: cmd.cmd_id ?? null,
        cmd_seq: seqOf(w, cmd),
      });
    await w.idle();
    const after = w.said().slice(before);
    const words = remoteText.in("en");
    const told = after.filter((t) => t.includes("connector of"));
    assert.equal(told.length, 1, after.join("\n---\n"));
    assert.match(told[0] ?? "", /check the terminal before you send it again/);
    assert.doesNotMatch(after.join("\n"), /continue|cut the last turn/);
    const zh = remoteText.in("zh").recoveredTyped({ where: "w" });
    assert.match(zh, /终端里可能还在执行，重发前先看终端/);
    assert.doesNotMatch(zh, /继续|打断/);
    assert.equal(after.filter((t) => t.includes(words.noTextOutput)).length, 0, after.join("\n"));
  }));

test('a restart the follower hears of, in a terminal, asks for no "continue" either', () =>
  remoteWorld(async (w) => {
    const sid = await attached(w);
    await w.server.emit(sid, "session_recovered", {
      reason: "connector_restart",
      interrupted: true,
      continuing: false,
    });
    await w.until(() => w.said().some((t) => t.includes("check the terminal before you send it again")));
    assert.doesNotMatch(w.said().join("\n"), /send "continue"/);
  }));

for (const streaming of [false, true]) {
  test(`the answer to a message put into the running turn, written before a later tool call, is not lost (${streaming ? "streaming" : "progress message"})`, () =>
    remoteWorld(
      async (w) => {
        const { sid, prompts } = await twoSent(w);
        await w.server.say(sid, "17*23 = 391.");
        await w.server.emit(sid, "tool_call", { update: { toolCallId: "t1", title: "echo step2" } });
        await w.server.say(sid, "DONE-ONE");
        await w.server.emit(sid, "turn_end", {
          stopReason: "end_turn",
          whole_reply: true,
          cmd_id: prompts[0]?.cmd_id ?? null,
          cmd_seq: seqOf(w, prompts[0] as FakeCommand),
        });
        await w.server.emit(sid, "turn_end", {
          stopReason: "end_turn",
          folded: true,
          cmd_id: prompts[1]?.cmd_id ?? null,
          cmd_seq: seqOf(w, prompts[1] as FakeCommand),
        });
        await w.idle();
        assert.equal(w.answer(), "17*23 = 391.<br><br>DONE-ONE");
        assert.equal(emptyEndings(w), 0, w.said().join("\n"));
      },
      { streaming },
    ));
}

/** One of two messages goes into the other's turn: its answer, then `later` texts, each after a tool call. */
async function answeredEarly(w: RemoteWorld, later: readonly string[]): Promise<void> {
  const { sid, prompts } = await twoSent(w);
  await w.server.say(sid, "17*23 = 391.");
  for (const [i, text] of later.entries()) {
    await w.server.emit(sid, "tool_call", { update: { toolCallId: `t${String(i)}`, title: `step ${String(i)}` } });
    await w.server.say(sid, text);
  }
  for (const [i, cmd] of prompts.slice(0, 2).entries())
    await w.server.emit(sid, "turn_end", {
      stopReason: "end_turn",
      ...(i > 0 ? { folded: true } : { whole_reply: true }),
      cmd_id: cmd.cmd_id ?? null,
      cmd_seq: seqOf(w, cmd),
    });
  await w.idle();
}

test("that answer is not lost behind many later steps", () =>
  remoteWorld(async (w) => {
    const steps = Array.from({ length: 12 }, (_, i) => `step ${String(i)} is done.`);
    await answeredEarly(w, steps);
    assert.equal(w.answer(), ["17*23 = 391.", ...steps].join("<br><br>"));
  }));

for (const streaming of [false, true])
  test(`a whole reply too long for the chat keeps its end, and says what was cut (${streaming ? "streaming" : "progress message"})`, () =>
    remoteWorld(
      async (w) => {
        const before = w.said().length;
        const steps = Array.from({ length: 24 }, (_, i) => `step ${String(i)}: ${"word ".repeat(300)}`);
        await answeredEarly(w, [...steps, "All of it is done."]);
        const said = w.said().slice(before).join("\n");
        assert.ok(said.includes(remoteText.in("en").answerStartCut.trim()), said.slice(0, 400));
        assert.match(said, /All of it is done\./);
        assert.match(said, /step 23:/);
        assert.doesNotMatch(said, /step 14:/);
        assert.ok(!said.includes(remoteText.in("en").answerShortened.trim()));
      },
      { streaming },
    ));
