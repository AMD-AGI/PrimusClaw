// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A terminal that shows a question, cannot be read, is in use, or whose process is hard to prove: what is typed there and what never is. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { enterGuard, inputBox, TerminalInput } from "../src/terminal-input.js";
import { Harness, tmpdir } from "./support/harness.js";
import { REF, RULE, hs, terminal, until, queuedIn, typed, NO_TMUX } from "./support/terminal.js";

describe("questions and hard screens in the terminal, through a real tmux", { skip: NO_TMUX }, () => {
  test("a terminal whose registry row is torn: proven by the task folder its process holds, listed live, typed into once its screen is free", { skip: process.platform !== "linux" }, async () => {
    // (Claude Code never writes a torn row again: on one dev pod every conversation of the folder was "unknown" and
    // the one in use had no Connect)
    const work = tmpdir("cc-work-");
    const OTHER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [
        { sessionId: REF, cwd: work, title: "project", updatedAt: "2026-11-09T10:00:00.000Z" },
        { sessionId: OTHER, cwd: work, title: "an old one", updatedAt: "2026-11-06T10:00:00.000Z" },
      ] },
    });
    hs.push(h);
    const uid = process.getuid!();
    const project = fs.realpathSync(work).replace(/[^A-Za-z0-9]/g, "-");
    const tasks = path.join(tmpdir("cc-tmp-"), `claude-${uid}`, project, REF, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const hold = path.join(tmpdir("cc-hold-"), "turn");
    const t = terminal(fs.realpathSync(work), h.attachDir, 6_000, { FAKE_TORN_ROW: "1", FAKE_TASKS_DIR: tasks, FAKE_TITLE: "project", FAKE_HOLD_FILE: hold }, true);
    // The row is torn (empty, not just being written), and nothing lists the process; its conversation was written since it started.
    fs.writeFileSync(t.row, "");
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(t.row, old, old);
    h.setLive([]);
    // Another interactive conversation of the folder written since it started (a /resume there would look the same): its screen
    // decides, the name in the rule above its box being the held one's.
    fs.writeFileSync(path.join(path.dirname(t.transcript), `${OTHER}.jsonl`),
      `${JSON.stringify({ type: "user", sessionId: OTHER, entrypoint: "cli" })}\n${JSON.stringify({ type: "custom-title", customTitle: "an old one", sessionId: OTHER })}\n`);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "system", sessionId: REF, entrypoint: "cli" })}\n${JSON.stringify({ type: "custom-title", customTitle: "project", sessionId: REF })}\n`);
    await h.online();
    const hb = await h.claw.until("a heartbeat that lists it live, typed into", () => [...h.claw.heartbeats].reverse().find((b) =>
      b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.input === "terminal"));
    const listed = hb.agents[0].capabilities.resumable;
    assert.deepEqual(listed.map((r: any) => [r.ref, r.state]), [[REF, "live"], [OTHER, "idle"]], "the old one is free: that process holds REF");
    const sid = await h.attach(REF);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.input, "terminal");
    const one = h.prompt(sid, "from the phone");
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 30_000);
    assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["from the phone"]);
    await h.claw.until("the reply", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "echo: from the phone"));
    // A turn of the terminal's own runs (`esc to interrupt` under the box, and no row says so): the phone's next message is typed at
    // once all the same, and Claude Code queues it until that turn ends.
    // (held running until the message is seen queued: a turn that ends by the clock ended first on a busy machine)
    fs.writeFileSync(hold, "");
    t.tmux("send-keys", "-t", "%0", "-l", "typed at the terminal");
    t.tmux("send-keys", "-t", "%0", "Enter");
    await until("its turn running on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"));
    const two = h.prompt(sid, "while it works");
    await until("the message queued by Claude Code", () => queuedIn(t.transcript).includes("while it works"));
    // Never held back as busy: what the phone is told is that the busy terminal has it. That notice follows the transcript's entry, so
    // it is waited for; a slow machine may add the one for a paste drawn late (`terminal_working` with no `held`) before it.
    await h.claw.until("held by the terminal", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === two && e.data.held === "terminal"));
    fs.rmSync(hold);
    assert.deepEqual(h.claw.eventsOf(sid, "terminal_input_queued").filter((e) => e.data.cmd_seq === two && !(e.data.reason === "terminal_working" && e.data.held === undefined))
      .map((e) => [e.data.reason, e.data.held]), [["terminal_working", "terminal"]]);
    const end2 = await h.claw.until("the second turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === two), 30_000);
    assert.deepEqual([end2.data.stopReason, end2.data.error], ["end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["from the phone", "typed at the terminal", "while it works"]);
  });

  test("a terminal whose registry row is torn, with a question of its own on the screen: the phone is told what it asks, the messages wait for as long as it is up (no terminal_state_unknown), and go in order once it is answered", { skip: process.platform !== "linux" }, async () => {
    // (a background agent's dangerous `rm` question hid the box, and with it the name that proves a torn-row process: every message
    // was held as a state the connector could not tell, "waiting for the terminal", and refused 10 minutes later)
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalWaitMs: 1_500 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "project", updatedAt: "2026-11-09T10:00:00.000Z" }] },
    });
    hs.push(h);
    const uid = process.getuid!();
    const project = fs.realpathSync(work).replace(/[^A-Za-z0-9]/g, "-");
    const tasks = path.join(tmpdir("cc-tmp-"), `claude-${uid}`, project, REF, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const question = path.join(tmpdir("cc-question-"), "up");
    const t = terminal(fs.realpathSync(work), h.attachDir, 300, { FAKE_TORN_ROW: "1", FAKE_TASKS_DIR: tasks, FAKE_TITLE: "project", FAKE_QUESTION_FILE: question }, true);
    fs.writeFileSync(t.row, "");
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(t.row, old, old);
    h.setLive([]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "system", sessionId: REF, entrypoint: "cli" })}\n${JSON.stringify({ type: "custom-title", customTitle: "project", sessionId: REF })}\n`);
    await h.online();
    const live = (b: any) => b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.input === "terminal";
    await h.claw.until("a heartbeat that lists it live, typed into", () => h.claw.heartbeats.some(live));
    const sid = await h.attach(REF);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.deepEqual([started.input, started.registry_row_unreadable], ["terminal", true], "the chat is told the row cannot be read");
    // The terminal's own question comes up in place of the box: nothing proves the process any more (a look made since says so).
    fs.writeFileSync(question, "");
    await until("the question on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("Do you want to proceed?"));
    const asked = h.claw.heartbeats.length;
    await h.claw.until("a heartbeat made with the question up that no longer proves it", () => h.claw.heartbeats.slice(asked + 1).some((b) => !live(b)));
    const one = h.prompt(sid, "first from the phone");
    const two = h.prompt(sid, "second from the phone");
    const told = await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === one));
    assert.equal(told.data.reason, "terminal_dialog");
    assert.equal(told.data.dialog, 'Bash command: rm -rf "$(echo …/build)"', "what it asks, its path cut");
    assert.equal(told.data.registry_row_unreadable, true);
    // Held well past terminalWaitMs: still waiting, nothing refused, nothing typed into the question.
    await new Promise((r) => setTimeout(r, 3_500));
    assert.deepEqual(h.turnEnds(sid), [], "still waiting");
    assert.deepEqual(h.claw.eventsOf(sid, "command_rejected"), []);
    assert.ok(!h.claw.eventsOf(sid, "terminal_input_queued").some((e) => e.data.reason === "terminal_state_unknown"), "never held as a state it cannot read");
    assert.deepEqual(typed(t.transcript), []);
    // Answered at the terminal: both go in, in order.
    fs.rmSync(question);
    const end2 = await h.claw.until("the second turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === two), 30_000);
    const end1 = h.turnEnds(sid).find((e) => e.data.cmd_seq === one)!;
    assert.deepEqual([end1.data.stopReason, end1.data.error, end2.data.stopReason, end2.data.error], ["end_turn", undefined, "end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["first from the phone", "second from the phone"]);
  });

  test("a question on a screen whose process nothing proves, its registry row readable but saying nothing of it: the phone is told what it asks, and the message is refused after terminalWaitMs as before (a reviewer on #865)", { skip: process.platform !== "linux" }, async () => {
    // (only the torn row hides the proof for as long as the question is up; a row that reads but says nothing is the old unknown)
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalWaitMs: 1_500 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "project", updatedAt: "2026-11-09T10:00:00.000Z" }] },
    });
    hs.push(h);
    const uid = process.getuid!();
    const project = fs.realpathSync(work).replace(/[^A-Za-z0-9]/g, "-");
    const tasks = path.join(tmpdir("cc-tmp-"), `claude-${uid}`, project, REF, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const question = path.join(tmpdir("cc-question-"), "up");
    const t = terminal(fs.realpathSync(work), h.attachDir, 300, { FAKE_TORN_ROW: "1", FAKE_TASKS_DIR: tasks, FAKE_TITLE: "project", FAKE_QUESTION_FILE: question }, true);
    fs.writeFileSync(t.row, "");
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(t.row, old, old);
    h.setLive([]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "system", sessionId: REF, entrypoint: "cli" })}\n${JSON.stringify({ type: "custom-title", customTitle: "project", sessionId: REF })}\n`);
    await h.online();
    const live = (b: any) => b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.input === "terminal";
    await h.claw.until("a heartbeat that lists it live, typed into", () => h.claw.heartbeats.some(live));
    const sid = await h.attach(REF);
    fs.writeFileSync(question, "");
    await until("the question on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("Do you want to proceed?"));
    const asked = h.claw.heartbeats.length;
    await h.claw.until("a heartbeat made with the question up that no longer proves it", () => h.claw.heartbeats.slice(asked + 1).some((b) => !live(b)));
    // The row reads now, but says no status: nothing proves the process, and the row is not the torn one.
    fs.writeFileSync(t.row, JSON.stringify({ pid: t.pid, sessionId: REF }));
    const seq = h.prompt(sid, "from the phone");
    const told = await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
    assert.equal(told.data.reason, "terminal_dialog");
    assert.equal(told.data.dialog, 'Bash command: rm -rf "$(echo …/build)"');
    assert.equal(told.data.registry_row_unreadable, undefined);
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.deepEqual([end.data.stopReason, end.data.error], ["error", "terminal_state_unknown"]);
    assert.deepEqual(typed(t.transcript), [], "nothing was typed");
  });

  for (const c of [
    { name: "the box still holding the text: Enter then", clears: false },
    { name: "the question having emptied the box: typed again, then Enter", clears: true },
  ]) {
    test(`a question shows after the text is typed, before Enter: no key reaches it, the phone is told, and once it is answered at the terminal, ${c.name}`, async () => {
      // (the hard rule: a phone's message never becomes a key of a confirmation; an Enter there would approve a tool call)
      const work = tmpdir("cc-work-");
      const h = await Harness.create({
        work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
        attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
      });
      hs.push(h);
      const dir = tmpdir("cc-dialog-");
      const approved = path.join(dir, "approved");
      const dismiss = path.join(dir, "dismiss");
      const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: approved, FAKE_DIALOG_DISMISS: dismiss, ...(c.clears ? { FAKE_DIALOG_CLEARS: "1" } : {}) });
      h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
      await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
      const sid = await h.attach(REF);
      const seq = h.prompt(sid, "1 yes please go ahead");
      const told = await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
      assert.equal(told.data.reason, "terminal_dialog");
      // Held for longer than any echo wait: still nothing approved, nothing submitted, the turn not ended.
      await new Promise((r) => setTimeout(r, 2_500));
      assert.equal(fs.existsSync(approved), false, "no Enter reached the question");
      assert.deepEqual(typed(t.transcript), [], "nothing was submitted");
      assert.equal(h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), undefined, "still waiting");
      fs.writeFileSync(dismiss, "");
      const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
      assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
      assert.equal(fs.existsSync(approved), false, "no Enter reached the question");
      assert.deepEqual(typed(t.transcript), ["1 yes please go ahead"], "submitted once");
    });
  }

  test("a question that shows in the very moment the message goes in does not take it as its choice (a lone 1): it goes in as a paste, then once the question is answered", async () => {
    // (Claude Code 2.1.285, measured: a typed `1` while a permission question shows approves it; a pasted one does not)
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const dir = tmpdir("cc-dialog-");
    const approved = path.join(dir, "approved");
    const dismiss = path.join(dir, "dismiss");
    const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: approved, FAKE_DIALOG_DISMISS: dismiss, FAKE_DIALOG_ON_KEY: "1" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "1");
    const told = await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
    assert.equal(told.data.reason, "terminal_dialog");
    assert.equal(fs.existsSync(approved), false, "the question did not take the message as its choice");
    fs.writeFileSync(dismiss, "");
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
    assert.equal(fs.existsSync(approved), false);
    assert.deepEqual(typed(t.transcript), ["1"], "submitted once, after the question");
  });

  test("a question that shows in the moment between the last screen read and the Enter is not approved by it: End then Enter choose No, and the message goes in after (a reviewer on #648)", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const dir = tmpdir("cc-dialog-");
    const approved = path.join(dir, "approved");
    const escs = path.join(dir, "escs");
    const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: approved, FAKE_DIALOG_AT_ENTER: "1", FAKE_ESC_FILE: escs });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.equal(fs.existsSync(approved), false, "the Enter did not approve the question");
    assert.equal(fs.existsSync(`${approved}.denied`), true, "it chose No (the person's tool call is denied, never approved)");
    assert.equal(fs.existsSync(escs), false, "no Esc");
    assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["from the phone"], "submitted once, after the question went");
  });

  test("a phone cancel while the message waits on a question: no Esc reaches the terminal (it would deny the person's question), the turn ends cancelled (a reviewer on #648)", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const dir = tmpdir("cc-dialog-");
    const approved = path.join(dir, "approved");
    const escs = path.join(dir, "escs");
    const dismiss = path.join(dir, "dismiss");
    const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: approved, FAKE_DIALOG_DISMISS: dismiss, FAKE_ESC_FILE: escs });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
    h.claw.issue("cancel", sid);
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.equal(end.data.stopReason, "cancelled");
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(fs.existsSync(escs), false, "no Esc");
    assert.equal(fs.existsSync(`${approved}.denied`), false, "the person's question was left to them");
    assert.equal(fs.existsSync(approved), false);
    assert.equal(h.turnEnds(sid).filter((e) => e.data.cmd_seq === seq).length, 1, "ended once");
    fs.writeFileSync(dismiss, "");
    await until("its own text taken out once the question went", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty", 5_000);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.deepEqual(typed(t.transcript), [], "nothing submitted after the cancel");
    assert.equal(fs.existsSync(escs), false, "no Esc");
  });

  test("a phone cancel while a question holds it, and the person types into the box meanwhile: their text is never taken out (only the phone's own text is)", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const dir = tmpdir("cc-dialog-");
    const approved = path.join(dir, "approved");
    const dismiss = path.join(dir, "dismiss");
    const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: approved, FAKE_DIALOG_DISMISS: dismiss });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
    h.claw.issue("cancel", sid);
    await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 10_000);
    t.tmux("send-keys", "-t", "%0", "-l", " and mine");
    fs.writeFileSync(dismiss, "");
    await new Promise((r) => setTimeout(r, 1_500));
    assert.ok(t.tmux("capture-pane", "-p", "-t", "%0").includes("from the phone and mine"), "the box left as it is");
    assert.deepEqual(typed(t.transcript), [], "nothing submitted");
  });

  test("a phone cancel after the text went into the box but before its Enter: no further key, nothing submitted, the turn ends cancelled once (a reviewer on #648, r2)", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const escs = path.join(tmpdir("cc-esc-"), "escs");
    const t = terminal(work, h.attachDir, 300, { FAKE_ESC_FILE: escs });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "cancel me before the enter");
    // (the moment the text shows in the box: the Enter waits two screen reads, 250 ms apart, after it)
    await until("the text in the box", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("cancel me before the enter"), 10_000);
    h.claw.issue("cancel", sid);
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 10_000);
    assert.equal(end.data.stopReason, "cancelled");
    await new Promise((r) => setTimeout(r, 1_500));
    assert.deepEqual(typed(t.transcript), [], "not submitted after the cancel");
    assert.equal(fs.existsSync(escs), false, "no Esc");
    assert.equal(h.turnEnds(sid).filter((e) => e.data.cmd_seq === seq).length, 1, "ended once");
    assert.equal(inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")), "empty", "its own text taken out of the box again");
  });

  test("a phone cancel of a message Claude Code queued behind the person's running turn: no Esc (it would stop the person's turn); a turn it started at an idle prompt: Esc as before (a reviewer on #648)", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "assistant", updatedAt: "2026-11-10T03:00:00.000Z" }] },
    });
    hs.push(h);
    const escs = path.join(tmpdir("cc-esc-"), "escs");
    const t = terminal(work, h.attachDir, 3_000, { FAKE_BUSY_MS: "20000", FAKE_ESC_FILE: escs });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "busy", cwd: work }]);
    await until("its turn running on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"));
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "queued one");
    await until("the message queued by Claude Code", () => queuedIn(t.transcript).includes("queued one"), 18_000);
    h.claw.issue("cancel", sid);
    await h.claw.until("that nothing was interrupted", () => h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.reason === "terminal_not_interrupted"), 10_000);
    assert.equal(fs.existsSync(escs), false, "no Esc into the person's turn");
    // (the queued one is still Claude Code's to run: it runs once the person's turn ends, and the phone follows it to its end)
    const end1 = await h.claw.until("the queued one's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 40_000);
    assert.equal(end1.data.stopReason, "end_turn");
    await until("the queued one done", () => typed(t.transcript).includes("queued one") && !t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"), 30_000);
    // A turn it started itself at an idle prompt (3 s of work): a cancel stops it with Esc, as before.
    const two = h.prompt(sid, "second");
    await until("its own turn running", () => typed(t.transcript).includes("second") && t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"), 15_000);
    // (the connector reads the transcript on its own tick: the cancel goes once it has read the turn's start, well inside its 3 s)
    await new Promise((r) => setTimeout(r, 1_000));
    h.claw.issue("cancel", sid);
    const end2 = await h.claw.until("the second's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === two), 15_000);
    assert.equal(end2.data.stopReason, "cancelled");
    await until("the Esc", () => fs.existsSync(escs), 5_000);
  });

  test("a question shows after the text is typed, and the person at the terminal types into the box meanwhile: their text is left, the message refused", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const dir = tmpdir("cc-dialog-");
    const approved = path.join(dir, "approved");
    const dismiss = path.join(dir, "dismiss");
    const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: approved, FAKE_DIALOG_DISMISS: dismiss });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
    t.tmux("send-keys", "-t", "%0", "-l", " and mine");
    fs.writeFileSync(dismiss, "");
    const end = await h.claw.until("the refusal", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.equal(end.data.error, "terminal_input_failed");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fs.existsSync(approved), false);
    assert.deepEqual(typed(t.transcript), [], "nothing was submitted");
    assert.match(String(h.audit().find((a) => a.kind === "terminal_input_refused")?.detail), /the box does not hold exactly what was typed/);
  });

  test("the submit is one write: End and Enter as the bytes of one send-keys -H key, after a bracketed paste (a question cannot come up between them)", async () => {
    const calls: string[][] = [];
    let submitted = false;
    const screen = (held: string) => `  ready\n${RULE}\n❯ ${held}\n${RULE}\n  ⏸ manual mode on`;
    const runner = { run: async (args: string[]) => {
      calls.push(args);
      if (args[0] === "send-keys" && args.includes("-H")) submitted = true;
      return args[0] === "capture-pane" ? screen(submitted ? "" : "from the phone") : args[0] === "display-message" ? `0 0 ${process.pid}` : "";
    } };
    const t = new TerminalInput({ socket: "/nonexistent", pane: "%0", pid: process.pid, procStart: null }, runner, 1_000, 1);
    await t.type("from the phone");
    const keys = calls.filter((c) => c[0] === "send-keys" || c[0] === "paste-buffer" || c[0] === "load-buffer");
    assert.deepEqual(keys.map((c) => c[0]), ["load-buffer", "paste-buffer", "send-keys"], "a paste, then one send-keys");
    assert.deepEqual(keys[2], ["send-keys", "-t", "%0", "-H", "1b", "5b", "46", "0d"]);
    assert.ok(!calls.some((c) => c[0] === "send-keys" && c.includes("-l")), "never typed as keystrokes");
  });

  test("Enter's guard reads the one screen: the box there, exactly the text, no question; a long text the box wraps is still exact", () => {
    const box = (held: string[], below = "  ⏸ manual mode on") => `  ready\n${RULE}\n❯ ${held[0]}\n${held.slice(1).map((l) => `  ${l}`).join("\n")}${held.length > 1 ? "\n" : ""}${RULE}\n${below}`;
    assert.equal(enterGuard(box(["hello from the phone"]), "hello from the phone"), null);
    // (RULE is 40 columns: a row holds 38 at most, its prompt or indent included; a wide character takes two)
    assert.equal(enterGuard(box(["这是一段很长的手机消息，用来测试输入框", "如何显示。"]), "这是一段很长的手机消息，用来测试输入框如何显示。"), null, "wrapped, wide characters");
    assert.equal(enterGuard(box(["这是一段很长的手机消息", "用来测试输入框如何显示。"]), "这是一段很长的手机消息用来测试输入框如何显示。"), "the box does not hold exactly what was typed", "a row ending short is a line break, not a wrap");
    assert.equal(enterGuard(box(["intro", "── Results ────────", "> quoted"]), "intro\n── Results ────────\n> quoted"), null, "a heading of dashes in the message is not the box's edge");
    assert.equal(enterGuard(box(["line one", "line two"]), "line one\nline two"), null);
    assert.equal(enterGuard(box(["[Pasted text #1 +2 lines]"]), "a\nb\nc"), null, "a long paste, its line breaks counted");
    assert.equal(enterGuard(box(["[Pasted text #1 +40 lines]"]), "a\nb\nc"), "the box does not hold exactly what was typed", "another paste");
    assert.equal(enterGuard(box(["[Pasted text #3]"]), "x".repeat(1500)), null, "one long line, collapsed");
    assert.equal(enterGuard(box(["[Pasted text #3]"]), "short"), "the box does not hold exactly what was typed", "a short line is never collapsed");
    assert.equal(enterGuard(box(["[Pasted text #3]", "more"]), "x".repeat(1500)), "the box does not hold exactly what was typed");
    // Exactly the text: a wrap may drop the space it broke at, nothing else may differ.
    assert.equal(enterGuard(box(["aaaaaaaa bbbbbbbb cccccccc dddddd", "eeeeee"]), "aaaaaaaa bbbbbbbb cccccccc dddddd eeeeee"), null, "wrapped at a space: the next word did not fit");
    assert.equal(enterGuard(box(["x".repeat(36), "xxxx"]), "x".repeat(40)), null, "wrapped inside a word: the row full");
    assert.equal(enterGuard(box(["x".repeat(35), "x"]), "x".repeat(36)), "the box does not hold exactly what was typed", "one more column was free (codex r3)");
    assert.equal(enterGuard(box([`${"x".repeat(35)}`, "你好"]), `${"x".repeat(35)}你好`), null, "a wide character does not fit the last free column");
    // As Claude Code 2.1.285 and 2.1.322 drew them in a 120-column pane (the words replaced): a row ends two columns
    // short of the rule. Refused before, so the message stayed in the box unsent ("the box does not hold exactly what was typed").
    const wide = (held: string[], rule = "─".repeat(120)) => `  ready\n${rule}\n❯ ${held[0]}\n${held.slice(1).map((l) => `  ${l}`).join("\n")}\n${rule}\n  ⏵⏵ bypass permissions on`;
    const mixed = `Agent “终端”│${"测".repeat(51)}`;   // (the ambiguous-width “ ” │ take one column each, as Claude Code draws them)
    assert.equal(enterGuard(wide([mixed, "试，对吗？"]), `${mixed}试，对吗？`), null, "117 columns, and the next character is wide");
    assert.equal(enterGuard(wide(["x".repeat(116), "x".repeat(14)]), "x".repeat(130)), null, "118 columns of one long word");
    assert.equal(enterGuard(wide([`${"x".repeat(111)}中中`, "中yyyy"]), `${"x".repeat(111)}中中中yyyy`), null);
    assert.equal(enterGuard(wide(["x".repeat(115), "x"]), "x".repeat(116)), "the box does not hold exactly what was typed", "one column was still free");
    // (codex r2 on #648) a line break of the box's own is not a wrapped space
    assert.equal(enterGuard(box(["hello", "world"]), "hello world"), "the box does not hold exactly what was typed", "a line break is not a space");
    assert.equal(enterGuard(box(["aaaaaaaa bbbbbbbb cccc", "dd"]), "aaaaaaaa bbbbbbbb cccc dd"), "the box does not hold exactly what was typed", "the next word would have fit");
    assert.equal(enterGuard(box(["hello", "world"]), "hello\nworld"), null, "the text's own line break");
    assert.equal(enterGuard(box(["hellofrom the phone"]), "hello from the phone"), "the box does not hold exactly what was typed", "a space taken out");
    assert.equal(enterGuard(box(["hello from th e phone"]), "hello from the phone"), "the box does not hold exactly what was typed", "a space put in");
    assert.equal(enterGuard(box(["hello from the"]), "hello from the phone"), "the box does not hold exactly what was typed", "cut short");
    assert.equal(enterGuard(box(["line one", "", "line three"]), "line one\n\nline three"), null, "an empty line");
    assert.equal(enterGuard(box(["line one", "line three"]), "line one\n\nline three"), "the box does not hold exactly what was typed");
    assert.equal(enterGuard(box(["hello from the phone and more"]), "hello from the phone"), "the box does not hold exactly what was typed");
    assert.equal(enterGuard(box(["hello"], "  ⏸ manual mode on\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel"), "hello"), "a question or a menu is on the screen");
    assert.equal(enterGuard(" Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend", "hello"), "no input box on the screen");
    // A turn running under the box does not hold Enter back: Claude Code queues what is submitted meanwhile.
    assert.equal(enterGuard(box(["hello"], "  ⏵⏵ bypass permissions on · esc to interrupt"), "hello"), null);
    // The agent's own words above the box that look like a question do not hold Enter back.
    assert.equal(enterGuard(`● Do you want to proceed? Esc to cancel\n${box(["hello"])}`, "hello"), null);
  });

  test("someone typing in the terminal for longer than terminalWaitMs: the phone is told it waits, then that it was not sent (terminal_busy), never 'unconfirmed', and nothing is typed", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalWaitMs: 1_500, terminalEchoMs: 300 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    const sid = await h.attach(REF);
    t.tmux("send-keys", "-t", "%0", "-l", "half typed by the person");
    await until("their text in the box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "typed");
    const seq = h.prompt(sid, "from the phone");
    const queued = await h.claw.until("the queue notice", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
    assert.equal(queued.data.reason, "terminal_typing");
    const end = await h.claw.until("the refusal", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 10_000);
    assert.equal(end.data.error, "terminal_busy", "said not sent, by name");
    assert.equal(h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.cmd_seq === seq)?.data.reason, "terminal_busy");
    assert.ok(!h.turnEnds(sid).some((e) => e.data.error === "terminal_input_unconfirmed"), "never unconfirmed");
    assert.ok(t.tmux("capture-pane", "-p", "-t", "%0").includes("half typed by the person"), "their text left as it is");
    assert.ok(!t.tmux("capture-pane", "-p", "-t", "%0").includes("from the phone"), "nothing typed");
  });

  test("a screen that cannot be read is refused by name after terminalScreenWaitMs, not held for terminalWaitMs", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalScreenWaitMs: 500 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    const sid = await h.attach(REF);
    t.setMode("nobox");
    await until("no box on the screen", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "unknown");
    const t0 = Date.now();
    const seq = h.prompt(sid, "not typed");
    const end = await h.claw.until("the refusal", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 10_000);
    assert.equal(end.data.error, "terminal_screen_unknown");
    assert.ok(Date.now() - t0 < 8_000, `refused in ${Date.now() - t0} ms`);
    const queued = h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq);
    assert.equal(queued?.data.reason, "terminal_screen", "the phone was told it waits, before the refusal");
    assert.deepEqual(typed(t.transcript).filter((x) => x === "not typed"), []);
  });

  test("the owner can turn it off: then the same conversation is only watched", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000 } as never, agentToml: "terminal_input = false",
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    const sid = await h.attach(REF);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.deepEqual([started.read_only, started.live_terminal], [true, undefined]);
    assert.match(String(started.read_only_why), /turned off/);
    h.prompt(sid, "not typed");
    const rejected = await h.claw.until("the refusal", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.equal(rejected.data.reason, "read_only_live_session");
    assert.deepEqual(typed(t.transcript), []);
  });
});
