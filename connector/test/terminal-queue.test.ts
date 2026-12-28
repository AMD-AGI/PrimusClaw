// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** Messages sent while a turn runs in the terminal: each is typed at once and ends by name, whatever stops, restarts or closes it. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { dialogOnScreen, inputBox } from "../src/terminal-input.js";
import { Harness, tmpdir } from "./support/harness.js";
import { REF, hs, terminal, until, queuedIn, typed, NO_TMUX } from "./support/terminal.js";

describe("messages sent while a turn runs in the terminal, through a real tmux", { skip: NO_TMUX }, () => {
  // Messages sent while the turn of an earlier message of the phone's runs: each is typed at once, not when that turn ends.
  /** A connected typed session whose turns take `workMs`; `escs` records every Esc the terminal gets. */
  const several = async (workMs: number, extraEnv: Record<string, string> = {}) => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const escs = path.join(tmpdir("cc-esc-"), "escs");
    const t = terminal(work, h.attachDir, workMs, { FAKE_ESC_FILE: escs, FAKE_ESC_STOPS: "1", ...extraEnv });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const screen = () => t.tmux("capture-pane", "-p", "-t", "%0");
    /** The first message, its turn under way. */
    const first = async (text: string) => {
      const seq = h.prompt(sid, text);
      await until("its turn running", () => typed(t.transcript).includes(text) && screen().includes("esc to interrupt"));
      return seq;
    };
    const queuedNow = (n: number, ms = 20_000) => until(`${n} queued by Claude Code`, () => queuedIn(t.transcript).length === n, ms);
    const endOf = (seq: number, ms = 20_000) => h.claw.until(`the end of ${seq}`, () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), ms);
    const ends = () => h.turnEnds(sid).map((e) => [e.data.cmd_seq, e.data.stopReason, e.data.error]);
    const rejected = () => h.claw.eventsOf(sid, "command_rejected").map((e) => [e.data.cmd_seq, e.data.reason]);
    const says = (text: string) => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === text);
    const escCount = () => (fs.existsSync(escs) ? fs.readFileSync(escs, "utf8").split("\n").filter(Boolean).length : 0);
    return { h, t, sid, screen, first, queuedNow, endOf, ends, rejected, says, escCount };
  };

  test("two more messages sent during a message's turn are typed at once; each gets its own turn and its end, in the order sent, the reply before it", async () => {
    const s = await several(6_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    const three = s.h.prompt(s.sid, "three");
    await s.queuedNow(2);
    assert.equal(s.ends().length, 0, "typed while the first message's turn still ran");
    const e1 = await s.endOf(one);
    const e2 = await s.endOf(two);
    const e3 = await s.endOf(three);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "end_turn", undefined], [three, "end_turn", undefined]]);
    assert.ok(s.says("echo: one")!.seq < e1.seq);
    assert.ok(e1.seq < s.says("echo: two")!.seq && s.says("echo: two")!.seq < e2.seq);
    assert.ok(e2.seq < s.says("echo: three")!.seq && s.says("echo: three")!.seq < e3.seq);
    assert.deepEqual([e1, e2, e3].map((e) => e.data.folded), [undefined, undefined, undefined], "each had a turn of its own");
    assert.deepEqual([e1, e2, e3].map((e) => e.data.whole_reply), [undefined, undefined, undefined]);
    assert.equal(s.h.claw.eventsOf(s.sid, "user_message_chunk").filter((e) => !e.data.replay && ["one", "two", "three"].includes(e.data.update.content.text)).length, 0, "no echo of the phone's own is news");
    assert.deepEqual(s.h.claw.eventsOf(s.sid, "terminal_input_queued").map((e) => [e.data.cmd_seq, e.data.held]), [[two, "terminal"], [three, "terminal"]],
      "none is said to wait; of each behind the first the phone is told once that the terminal has it");
  });

  test("a turn whose step is told as it starts, its words and its tool_use line after it: one step, and the turn ends once, after its reply", async () => {
    const s = await several(3_000);
    const one = await s.first("one");
    const line = (doc: Record<string, unknown>) => fs.appendFileSync(s.t.transcript, `${JSON.stringify({ sessionId: REF, timestamp: new Date().toISOString(), ...doc })}\n`);
    line({ type: "call-started", toolUseId: "toolu_1", name: "Bash", input: { command: "sleep 2" }, promptUuid: "p", lastRowUuid: "p" });
    await s.h.claw.until("the step", () => s.h.claw.eventsOf(s.sid, "tool_call")[0]);
    assert.deepEqual(s.ends(), [], "told while the turn runs");
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Waiting." }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 2" } }] } });
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } });
    await s.endOf(one);
    const kinds = ["tool_call", "agent_message_chunk", "tool_call_update", "turn_end"];
    assert.deepEqual(s.h.claw.eventsOf(s.sid).filter((e) => kinds.includes(e.type) && !e.data.replay).map((e) => [e.type, e.data.update?.content?.text ?? e.data.update?.toolCallId ?? e.data.cmd_seq]), [
      ["tool_call", "toolu_1"], ["agent_message_chunk", "Waiting."], ["tool_call_update", "toolu_1"], ["agent_message_chunk", "echo: one"], ["turn_end", one],
    ]);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined]]);
  });

  test("messages Claude Code takes into the running turn end with it, in order; the same words twice are two messages", async () => {
    const s = await several(6_000, { FAKE_QUEUE: "absorb" });
    const one = await s.first("again");
    const two = s.h.prompt(s.sid, "again");
    const three = s.h.prompt(s.sid, "again");
    await s.queuedNow(2);
    await s.endOf(three);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "end_turn", undefined], [three, "end_turn", undefined]]);
    assert.deepEqual(queuedIn(s.t.transcript), ["again", "again"]);
    // (the reply went with the first: the two it took in say so)
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.folded), [undefined, true, true]);
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.whole_reply), [true, undefined, undefined], "the whole of that turn is its reply");
  });

  test("queued messages that come out together as prompts of their own: one reply, the second's end has it and the third's is folded", async () => {
    const s = await several(5_000, { FAKE_QUEUE: "together" });
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    const three = s.h.prompt(s.sid, "three");
    await s.queuedNow(2);
    await s.endOf(three);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "end_turn", undefined], [three, "end_turn", undefined]]);
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.folded), [undefined, undefined, true]);
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.whole_reply), [undefined, true, undefined]);
    assert.ok((await s.endOf(one)).seq < s.says("echo: two\nthree")!.seq);
  });

  test("a message behind that fails while the first still runs ends after it: a chat reading the first would pass over it", async () => {
    const s = await several(5_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    await s.queuedNow(1);
    // (the connector reads the enqueue on its own tick)
    await new Promise((r) => setTimeout(r, 500));
    // (the person takes the queue back into the box at the terminal)
    fs.appendFileSync(s.t.transcript, `${JSON.stringify({ type: "queue-operation", operation: "popAll", sessionId: REF, content: "two" })}\n`);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.deepEqual(s.ends(), [], "held until the first one's end");
    await s.endOf(two);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "error", "terminal_input_withdrawn"]]);
  });

  test("a message behind that is never typed (a slash command) is refused at once, and its end waits for the first one's", async () => {
    const s = await several(3_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "/compact");
    const three = s.h.prompt(s.sid, "three");
    await s.queuedNow(1);
    assert.deepEqual(s.rejected(), [[two, "terminal_command_refused"]]);
    assert.deepEqual(s.ends(), [], "held until the first one's end");
    await s.endOf(three);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "error", "terminal_command_refused"], [three, "end_turn", undefined]]);
    assert.deepEqual(typed(s.t.transcript), ["one", "three"]);
  });

  test("a message sent while the first one's turn has a question up waits for it, is typed once it is answered, and both end in order", async () => {
    const question = path.join(tmpdir("cc-q-"), "up");
    const s = await several(6_000, { FAKE_QUESTION_FILE: question });
    const one = await s.first("one");
    // (its Enter is checked for a moment after it: the question comes once that is over)
    await new Promise((r) => setTimeout(r, 1_000));
    fs.writeFileSync(question, "");
    await until("the question", () => dialogOnScreen(s.t.tmux("capture-pane", "-p", "-e", "-t", "%0")));
    const two = s.h.prompt(s.sid, "two");
    await s.h.claw.until("the notice", () => s.h.claw.eventsOf(s.sid, "terminal_input_queued").find((e) => e.data.cmd_seq === two && e.data.reason === "terminal_dialog"));
    assert.deepEqual(queuedIn(s.t.transcript), [], "nothing typed while the question is up");
    fs.unlinkSync(question);
    await s.queuedNow(1);
    await s.endOf(two);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "end_turn", undefined]]);
    assert.deepEqual(s.h.claw.eventsOf(s.sid, "terminal_input_queued").filter((e) => e.data.cmd_seq === two).map((e) => [e.data.reason, e.data.held]),
      [["terminal_dialog", undefined], ["terminal_working", "terminal"]], "told that it waits, then that the terminal has it");
  });

  test("messages that wait for a question at an idle prompt go in once it is answered, and of each the phone is told that the terminal has it", async () => {
    const question = path.join(tmpdir("cc-q-"), "up");
    const s = await several(1_000, { FAKE_QUESTION_FILE: question });
    fs.writeFileSync(question, "");
    await until("the question", () => dialogOnScreen(s.t.tmux("capture-pane", "-p", "-e", "-t", "%0")));
    const one = s.h.prompt(s.sid, "one");
    await s.h.claw.until("the notice", () => s.h.claw.eventsOf(s.sid, "terminal_input_queued").find((e) => e.data.cmd_seq === one));
    const two = s.h.prompt(s.sid, "two");
    fs.unlinkSync(question);
    await s.endOf(two);
    const told = (seq: number) => s.h.claw.eventsOf(s.sid, "terminal_input_queued").filter((e) => e.data.cmd_seq === seq);
    assert.deepEqual(told(one).map((e) => [e.data.reason, e.data.held]), [["terminal_dialog", undefined], ["terminal_dialog", "terminal"]]);
    assert.equal(told(two).at(-1)?.data.held, "terminal");
    assert.equal(told(two).filter((e) => e.data.held).length, 1);
    assert.ok(told(one).at(-1)!.seq < s.says("echo: one")!.seq, "before its reply");
  });

  test("/stop with two messages queued behind the phone's turn: one Esc, the first ends cancelled, the others run and keep their ends; a second /stop stops them", async () => {
    const s = await several(6_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    const three = s.h.prompt(s.sid, "three");
    await s.queuedNow(2);
    s.h.claw.issue("cancel", s.sid);
    await s.endOf(one);
    await until("the queued ones run", () => typed(s.t.transcript).includes("three"));
    await new Promise((r) => setTimeout(r, 1_000));
    assert.deepEqual(s.ends(), [[one, "cancelled", undefined]], "the two still run");
    assert.deepEqual(s.rejected(), [], "none dropped");
    assert.equal(s.escCount(), 1);
    // They are the phone's own turn now: stopped as one.
    s.h.claw.issue("cancel", s.sid);
    await s.endOf(three);
    assert.deepEqual(s.ends(), [[one, "cancelled", undefined], [two, "cancelled", undefined], [three, "cancelled", undefined]]);
    assert.equal(s.escCount(), 2);
    assert.ok(!s.says("echo: two\nthree"), "stopped before it answered");
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.folded), [undefined, undefined, true], "they came out as one turn, two's");
  });

  test("/stop before a message behind was submitted: it is refused by name and never sent", async () => {
    const s = await several(8_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "not yet submitted");
    await until("its text in the box", () => s.screen().includes("not yet submitted"), 10_000);
    s.h.claw.issue("cancel", s.sid);
    await s.endOf(two);
    await s.endOf(one);
    assert.deepEqual(s.ends(), [[one, "cancelled", undefined], [two, "cancelled", undefined]]);
    assert.deepEqual(s.rejected(), [[two, "cancelled"]]);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.deepEqual(typed(s.t.transcript), ["one"]);
    assert.deepEqual(queuedIn(s.t.transcript), []);
    assert.equal(inputBox(s.t.tmux("capture-pane", "-p", "-e", "-t", "%0")), "empty");
  });

  test("a message queued behind a prompt the person at the terminal queued is not taken for the phone's turn: /stop sends no Esc for it", async () => {
    const s = await several(4_000);
    const one = await s.first("one");
    s.t.tmux("send-keys", "-t", "%0", "-l", "the person's own");
    s.t.tmux("send-keys", "-t", "%0", "Enter");
    await s.queuedNow(1);
    await new Promise((r) => setTimeout(r, 500));
    const two = s.h.prompt(s.sid, "two");
    await s.queuedNow(2);
    await s.endOf(one);
    // (the person's prompt runs first, then the phone's: one turn each)
    await until("the phone's second runs", () => typed(s.t.transcript).includes("two"), 20_000);
    await new Promise((r) => setTimeout(r, 1_000));
    s.h.claw.issue("cancel", s.sid);
    await s.endOf(two);
    assert.equal(s.escCount(), 0);
  });

  for (const queue of ["next", "absorb"]) {
    test(`the same words queued by the person at the terminal and then by the phone: the first out are the person's (${queue})`, async () => {
      const s = await several(3_000, { FAKE_QUEUE: queue });
      const one = await s.first("one");
      s.t.tmux("send-keys", "-t", "%0", "-l", "go on");
      s.t.tmux("send-keys", "-t", "%0", "Enter");
      await s.queuedNow(1);
      await new Promise((r) => setTimeout(r, 500));
      const two = s.h.prompt(s.sid, "go on");
      await s.queuedNow(2);
      await s.endOf(two);
      assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "end_turn", undefined]]);
      const answers = s.h.claw.eventsOf(s.sid, "agent_message_chunk").filter((e) => e.data.update.content.text === "echo: go on").length;
      if (queue === "next") assert.equal(answers, 2, "the phone's ended with its own turn, not with the person's before it");
    });
  }

  test("the same words once the person's are out of the queue are the phone's: typed at a prompt, and queued behind a turn", async () => {
    const s = await several(1_500);
    const person = (text: string) => { s.t.tmux("send-keys", "-t", "%0", "-l", text); s.t.tmux("send-keys", "-t", "%0", "Enter"); };
    const ran = (text: string) => typed(s.t.transcript).filter((x) => x === text).length;
    const one = await s.first("one");
    person("go on");
    await s.queuedNow(1);
    await s.endOf(one);
    await until("the person's turn over", () => ran("go on") === 1 && !s.screen().includes("esc to interrupt"));
    const two = s.h.prompt(s.sid, "go on");
    assert.deepEqual([(await s.endOf(two)).data.stopReason, ran("go on")], ["end_turn", 2]);
    const three = await s.first("three");
    const four = s.h.prompt(s.sid, "go on");
    assert.deepEqual([(await s.endOf(four)).data.stopReason, ran("go on")], ["end_turn", 3]);
    assert.deepEqual(s.ends().map(([seq]) => seq), [one, two, three, four]);
  });

  test("the same words the person had queued before the chat attached come out first, and are theirs", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 4_000);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "busy", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    for (const text of ["a long task", "go on"]) { t.tmux("send-keys", "-t", "%0", "-l", text); t.tmux("send-keys", "-t", "%0", "Enter"); }
    await until("the person's second queued", () => queuedIn(t.transcript).length === 1);
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "go on");
    await until("the phone's queued", () => queuedIn(t.transcript).length === 2);
    const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 25_000);
    const answers = h.claw.eventsOf(sid, "agent_message_chunk").filter((e) => e.data.update.content.text === "echo: go on").length;
    assert.deepEqual([end.data.stopReason, answers], ["end_turn", 2]);
  });

  test("/stop with two messages queued behind the person's turn: no Esc, neither is said cancelled, each keeps its own end and the phone is told nothing was interrupted", async () => {
    const s = await several(2_000, { FAKE_BUSY_MS: "8000" });
    await until("the person's turn running", () => s.screen().includes("esc to interrupt"));
    const one = s.h.prompt(s.sid, "one");
    const two = s.h.prompt(s.sid, "two");
    await s.queuedNow(2);
    await new Promise((r) => setTimeout(r, 500));
    s.h.claw.issue("cancel", s.sid);
    await s.h.claw.until("that nothing was interrupted", () => s.rejected().length > 0, 8_000);
    assert.deepEqual(s.h.claw.eventsOf(s.sid, "command_rejected").map((e) => [e.data.type, e.data.reason]), [["cancel", "terminal_not_interrupted"]]);
    assert.deepEqual(s.ends(), [], "still followed");
    await s.endOf(two, 30_000);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "end_turn", undefined]]);
    assert.ok(s.says("echo: one"));
    assert.ok(s.says("echo: two"));
    assert.equal(s.escCount(), 0);
  });

  test("/stop mid-answer: what the stopped turn had written goes out before its end, and a second /stop right behind sends no second Esc", async () => {
    const s = await several(8_000, { FAKE_ESC_LAG_MS: "600", FAKE_ESC_PARTIAL: "1" });
    const one = await s.first("one");
    await new Promise((r) => setTimeout(r, 500));
    s.h.claw.issue("cancel", s.sid);
    s.h.claw.issue("cancel", s.sid);
    const end = await s.endOf(one);
    assert.equal(end.data.stopReason, "cancelled");
    await s.h.claw.until("the half answer", () => s.says("half: one"));
    assert.ok(s.says("half: one")!.seq < end.seq, "before the end of its turn");
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(s.escCount(), 1);
  });

  test("/stop when the message was taken into the person's running turn: no Esc, and it ends with that turn", async () => {
    const s = await several(2_000, { FAKE_BUSY_MS: "8000", FAKE_QUEUE: "absorb-now" });
    await until("the person's turn running", () => s.screen().includes("esc to interrupt"));
    const one = s.h.prompt(s.sid, "one");
    await s.queuedNow(1);
    await until("taken into that turn", () => fs.readFileSync(s.t.transcript, "utf8").includes("queued_command"));
    await new Promise((r) => setTimeout(r, 500));
    s.h.claw.issue("cancel", s.sid);
    await s.h.claw.until("that nothing was interrupted", () => s.rejected().length > 0, 8_000);
    const end = await s.endOf(one, 30_000);
    assert.deepEqual([end.data.stopReason, end.data.folded], ["end_turn", undefined], "the first of the phone's: the reply is its own");
    assert.equal(end.data.whole_reply, true, "taken in midway: its answer may come before a later tool call");
    assert.equal(s.escCount(), 0);
    assert.ok(s.says("echo: one"));
  });

  test("a restart after the first message's turn ended reports only the ones still to end", async () => {
    const s = await several(5_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    const three = s.h.prompt(s.sid, "three");
    await s.queuedNow(2);
    await s.endOf(one);
    await s.h.stop();
    s.h.connect({ timing: { spectateMs: 20, spectateCheckMs: 60_000 } as never });
    s.h.start();
    await s.endOf(three);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "error", "connector_restarted"], [three, "error", "connector_restarted"]]);
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.folded), [undefined, undefined, true], "the first one left says it for both");
  });

  test("closing the session with several messages in flight ends every one of them", async () => {
    const s = await several(20_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    const three = s.h.prompt(s.sid, "three");
    await s.queuedNow(2);
    s.h.claw.issue("close", s.sid);
    await s.endOf(three);
    assert.deepEqual(s.ends(), [one, two, three].map((q) => [q, "error", "session_closed"]));
  });

  test("at most five wait behind the first", async () => {
    const s = await several(40_000);
    await s.first("m0");
    for (const n of [1, 2, 3, 4, 5]) s.h.prompt(s.sid, `m${n}`);
    // (five are typed one after another: longer on a machine that runs the whole suite at once)
    await s.queuedNow(5, 30_000);
    assert.deepEqual(s.rejected(), []);
    // (all typed by now: the five wait in Claude Code's queue, not here, and still count)
    const sixth = s.h.prompt(s.sid, "m6");
    await s.h.claw.until("the refusal", () => s.rejected().length > 0);
    assert.deepEqual(s.rejected(), [[sixth, "too_many_queued_prompts"]]);
  });

  test("a restart with three messages in flight ends each by name, in order, and types none again", async () => {
    const s = await several(8_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    const three = s.h.prompt(s.sid, "three");
    await s.queuedNow(2);
    await new Promise((r) => setTimeout(r, 1_000));
    await s.h.stop();
    s.h.connect({ timing: { spectateMs: 20, spectateCheckMs: 60_000 } as never });
    s.h.start();
    await s.endOf(three);
    assert.deepEqual(s.ends(), [one, two, three].map((q) => [q, "error", "connector_restarted"]));
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.folded), [undefined, true, true]);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.deepEqual(queuedIn(s.t.transcript), ["two", "three"], "not typed again");
  });

  test("the terminal moving to another conversation ends every message in flight, in order", async () => {
    const s = await several(20_000);
    const one = await s.first("one");
    const two = s.h.prompt(s.sid, "two");
    await s.queuedNow(1);
    await new Promise((r) => setTimeout(r, 500));
    const row = JSON.parse(fs.readFileSync(s.t.row, "utf8"));
    fs.writeFileSync(s.t.row, JSON.stringify({ ...row, sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }));
    await s.endOf(two);
    assert.deepEqual(s.ends(), [[one, "end_turn", undefined], [two, "error", "terminal_switched"]]);
  });

  test("every former busy signal at once (row busy, main turn not ended, a message still queued, a large transcript, esc to interrupt, an unmeasured version): typed at once", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
    work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
    attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "assistant", updatedAt: "2026-11-10T03:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_IDLE_STATUS: "busy", FAKE_BUSY_MS: "10000", FAKE_QUEUE: "absorb", FAKE_VERSION: "9.9.9" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "busy", cwd: work }]);
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: REF, content: "later" })}\n`);
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "assistant", sessionId: REF, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(700_000) }] } })}\n`);
    await until("its turn running on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"));
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "from the phone");
    await until("the message queued by Claude Code", () => queuedIn(t.transcript).includes("from the phone"), 8_000);
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 25_000);
    assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
  });

  test("a busy terminal that draws the paste 5 s late: the paste is waited for (the phone told it waits), then submitted and queued by Claude Code", async () => {
    // (a terminal busy with seven background agents and queued notifications: "the terminal did not show the typed
    // text" after 3 s, twice, for a message it took at once a minute later)
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "assistant", updatedAt: "2026-11-10T03:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_IDLE_STATUS: "busy", FAKE_BUSY_MS: "15000", FAKE_DRAW_LAG_MS: "5000" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "busy", cwd: work }]);
    await until("its turn running on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"));
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "from the phone");
    const told = await h.claw.until("the notice that it waits", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === one), 8_000);
    assert.equal(told.data.reason, "terminal_working");
    // (sent while the first is not in the terminal yet: a chat says of it that it waits too, so it is told as well once it is there)
    const two = h.prompt(sid, "right behind it");
    await until("the message queued by Claude Code", () => queuedIn(t.transcript).includes("from the phone"), 15_000);
    await h.claw.until("the second in the terminal", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === two && e.data.held === "terminal"), 20_000);
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 30_000);
    // (told it waits, then that Claude Code's queue holds it: only the terminal can take it back from there)
    assert.deepEqual(h.claw.eventsOf(sid, "terminal_input_queued").filter((e) => e.data.cmd_seq === one).map((e) => [e.data.reason, e.data.held]),
      [["terminal_working", undefined], ["terminal_working", "terminal"]]);
    assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
    assert.ok(!h.audit().some((a) => a.kind === "terminal_input_refused"), "never refused");
  });

  test("a paste the terminal never shows within terminalShowMs is refused by a reason of its own (terminal_input_unseen), and nothing is submitted", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalShowMs: 1_500 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "assistant", updatedAt: "2026-11-10T03:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_IDLE_STATUS: "busy", FAKE_BUSY_MS: "15000", FAKE_DRAW_LAG_MS: "6000" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "busy", cwd: work }]);
    await until("its turn running on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"));
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "from the phone");
    const end = await h.claw.until("the refusal", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 10_000);
    assert.equal(end.data.error, "terminal_input_unseen");
    assert.equal(h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.cmd_seq === one)?.data.reason, "terminal_input_unseen");
    assert.match(String(h.audit().find((a) => a.kind === "terminal_input_refused")?.detail), /did not show the typed text in 2 s \(the box: empty\)/);
    assert.deepEqual(queuedIn(t.transcript), [], "nothing was submitted");
  });
});
