// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The turn Claude Code takes by itself in a terminal (session.ts `noteTask`): a command that a message typed from here put in the
 * background is over, Claude Code is notified of it and answers. It ends with one `turn_end` that names no prompt (`agent_initiated`),
 * as in a session the connector runs itself (agent-turns.test.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import test, { describe } from "node:test";
import { inputBox } from "../src/terminal-input.js";
import { transcriptUpdates } from "../src/attach.js";
import { Harness, tmpdir } from "./support/harness.js";
import { NO_TMUX, REF, hs, queuedIn, terminal, typed, until } from "./support/terminal.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a turn the agent takes by itself in a terminal, through a real tmux", { skip: NO_TMUX }, () => {
  const setUp = async (o: { workMs?: number; idleMs?: number; env?: Record<string, string>; before?: (t: ReturnType<typeof terminal>, work: string) => Promise<void> } = {}) => {
    const work = tmpdir("cc-work-");
    const timing = { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: o.idleMs ?? 60_000 } as never;
    const h = await Harness.create({ work, timing, attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-12-28T10:00:00.000Z" }] } });
    hs.push(h);
    const t = terminal(work, h.attachDir, o.workMs ?? 400, { FAKE_ESC_STOPS: "1", ...o.env });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    await o.before?.(t, work);
    const sid = await h.attach(REF);
    /** What came out of the turns, in order: the agent's words, and the ends (a prompt's by its number, the agent's own as `own`). */
    const told = () => h.claw.eventsOf(sid).filter((e) => !e.data.replay && (e.type === "agent_message_chunk" || e.type === "turn_end"))
      .map((e) => (e.type === "turn_end" ? (e.data.agent_initiated === true ? "own" : e.data.cmd_seq) : e.data.update.content.text));
    const own = () => h.turnEnds(sid).filter((e) => e.data.agent_initiated === true);
    /** The person at the terminal types `text` and submits it. */
    const person = (text: string) => { t.tmux("send-keys", "-t", "%0", "-l", text); t.tmux("send-keys", "-t", "%0", "Enter"); };
    const says = (text: string) => until(`"${text}"`, () => told().includes(text));
    /** The turns the terminal has finished, as its transcript says. */
    const finished = (n: number) => until(`${n} turns over there`, () => fs.readFileSync(t.transcript, "utf8").split("turn_duration").length - 1 >= n);
    return { h, t, sid, work, told, own, person, says, finished, timing, file: (name: string) => path.join(work, name) };
  };

  test("work of a message's turn that finishes later: its answer, then one end that names no prompt; one for each such turn, whatever still runs", async () => {
    const s = await setUp();
    const one = s.h.prompt(s.sid, `background ${s.file("first")}`);
    await s.h.turnEnd(s.sid, 1);
    const two = s.h.prompt(s.sid, `background ${s.file("second")}`);
    await s.h.turnEnd(s.sid, 2);
    fs.writeFileSync(s.file("first"), "");
    const end = await s.h.turnEnd(s.sid, 3);
    assert.deepEqual(end.data, { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "result" });
    fs.writeFileSync(s.file("second"), "");
    await s.h.turnEnd(s.sid, 4);
    const next = s.h.prompt(s.sid, "say");
    await s.h.turnEnd(s.sid, 5);
    await wait(300);
    assert.deepEqual(s.told(), [`echo: background ${s.file("first")}`, one, `echo: background ${s.file("second")}`, two, "finished first", "own", "finished second", "own", "echo: say", next]);
    assert.equal(s.h.claw.eventsOf(s.sid).filter((e) => /task_|task-notification/.test(e.type + JSON.stringify(e.data))).length, 0, "the notification itself is not sent on");
  });

  test("no end for a turn the person starts, nor for one that answers work their turn put in the background", async () => {
    const s = await setUp();
    const one = s.h.prompt(s.sid, "one");
    await s.h.turnEnd(s.sid, 1);
    s.person(`background ${s.file("theirs")}`);
    await s.says(`echo: background ${s.file("theirs")}`);
    fs.writeFileSync(s.file("theirs"), "");
    await s.says("finished theirs");
    await s.finished(3);
    await wait(300);
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.cmd_seq), [one]);
    // The same work of a message's turn, after theirs: only that one is told.
    const two = s.h.prompt(s.sid, `background ${s.file("ours")}`);
    await s.h.turnEnd(s.sid, 2);
    fs.writeFileSync(s.file("ours"), "");
    await s.h.turnEnd(s.sid, 3);
    assert.deepEqual(s.told().slice(-4), [`echo: background ${s.file("ours")}`, two, "finished ours", "own"]);
  });

  test("a message sent while such a turn runs: that turn's end, then the message's own, each once after its answer", async () => {
    const s = await setUp({ workMs: 2_000 });
    const one = s.h.prompt(s.sid, `background ${s.file("done")}`);
    await s.h.turnEnd(s.sid, 1);
    fs.writeFileSync(s.file("done"), "");
    await until("its turn running", () => fs.readFileSync(s.t.transcript, "utf8").includes('"kind":"task-notification"'));
    const two = s.h.prompt(s.sid, "two");
    await until("the message queued there", () => queuedIn(s.t.transcript).includes("two"));
    await s.h.turnEnd(s.sid, 3);
    await wait(300);
    assert.deepEqual(s.told(), [`echo: background ${s.file("done")}`, one, "finished done", "own", "echo: two", two]);
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.whole_reply), [undefined, undefined, undefined]);
  });

  test("a message taken into such a turn has that turn's one end, and all it wrote is the reply", async () => {
    const s = await setUp({ workMs: 2_500, env: { FAKE_QUEUE: "absorb-now" } });
    for (const [i, name] of ["done", "later"].entries()) { s.h.prompt(s.sid, `background ${s.file(name)}`); await s.h.turnEnd(s.sid, i + 1); }
    fs.writeFileSync(s.file("done"), "");
    await until("its turn running", () => fs.readFileSync(s.t.transcript, "utf8").includes('"kind":"task-notification"'));
    const two = s.h.prompt(s.sid, "two");
    const end = await s.h.turnEnd(s.sid, 3);
    assert.deepEqual([end.data.cmd_seq, end.data.whole_reply, end.data.folded], [two, true, undefined]);
    // The next such turn has an end of its own again.
    fs.writeFileSync(s.file("later"), "");
    await s.h.turnEnd(s.sid, 4);
    await wait(300);
    assert.deepEqual(s.told().slice(4), ["finished done", "echo: two", two, "finished later", "own"]);
  });

  test("work that finishes while a message's turn runs is answered in that turn: the message's end alone", async () => {
    const s = await setUp({ workMs: 1_500, env: { FAKE_QUEUE: "absorb-now" } });
    for (const [i, name] of ["done", "later"].entries()) { s.h.prompt(s.sid, `background ${s.file(name)}`); await s.h.turnEnd(s.sid, i + 1); }
    const two = s.h.prompt(s.sid, "two");
    await until("its turn running", () => typed(s.t.transcript).includes("two"));
    fs.writeFileSync(s.file("done"), "");
    await s.h.turnEnd(s.sid, 3);
    await wait(300);
    assert.deepEqual(s.told().slice(4), ["echo: two", "finished done", two]);
    fs.writeFileSync(s.file("later"), "");
    await s.h.turnEnd(s.sid, 4);
    assert.deepEqual(s.told().slice(4), ["echo: two", "finished done", two, "finished later", "own"]);
  });

  test("work of the person's that finishes while such a turn runs is taken into it: one end, after all that turn wrote", async () => {
    const s = await setUp({ workMs: 1_500, env: { FAKE_QUEUE: "absorb-now" } });
    s.person(`background ${s.file("theirs")}`);
    await s.finished(1);
    const one = s.h.prompt(s.sid, `background ${s.file("ours")}`);
    await s.h.turnEnd(s.sid, 1);
    fs.writeFileSync(s.file("ours"), "");
    await until("its turn running", () => fs.readFileSync(s.t.transcript, "utf8").includes('"kind":"task-notification"'));
    fs.writeFileSync(s.file("theirs"), "");
    await s.h.turnEnd(s.sid, 2);
    await wait(300);
    assert.deepEqual(s.told().slice(-4), [one, "finished ours", "finished theirs", "own"]);
  });

  test("such a turn that is stopped at the terminal, or fails and leaves no end in the transcript, ends once all the same", async () => {
    const s = await setUp({ workMs: 1_000, idleMs: 500 });
    s.h.prompt(s.sid, `background ${s.file("stopped")}`);
    await s.h.turnEnd(s.sid, 1);
    fs.writeFileSync(s.file("stopped"), "");
    await until("its turn running", () => fs.readFileSync(s.t.transcript, "utf8").includes('"kind":"task-notification"'));
    s.t.tmux("send-keys", "-t", "%0", "Escape");
    await s.h.turnEnd(s.sid, 2);
    s.h.prompt(s.sid, `background ${s.file("failed")}`);
    await s.h.turnEnd(s.sid, 3);
    fs.writeFileSync(s.file("failed"), "fail");
    await s.h.turnEnd(s.sid, 4);
    await wait(700);
    assert.deepEqual(s.own().map((e) => [e.data.stopReason, e.data.ended_by]), [["cancelled", "result"], ["end_turn", "quiet"]]);
    assert.deepEqual(s.told().slice(-2), ["API Error: 400", "own"]);
  });

  test("history is not ended again: such turns before the chat attached, or before a restart; work still running at the restart is still the message's", async () => {
    const s = await setUp({ before: async (t, work) => {
      t.tmux("send-keys", "-t", "%0", "-l", `background ${path.join(work, "earlier")}`);
      t.tmux("send-keys", "-t", "%0", "Enter");
      fs.writeFileSync(path.join(work, "earlier"), "");
      await until("its answer", () => fs.readFileSync(t.transcript, "utf8").includes("finished earlier"));
    } });
    await until("the history", () => s.h.claw.eventsOf(s.sid, "agent_message_chunk").some((e) => e.data.replay && e.data.update.content.text === "finished earlier"));
    for (const name of ["a", "b"]) { s.h.prompt(s.sid, `background ${s.file(name)}`); await s.h.turnEnd(s.sid, name === "a" ? 1 : 2); }
    fs.writeFileSync(s.file("a"), "");
    await s.h.turnEnd(s.sid, 3);
    await s.h.stop();
    s.h.connect({ timing: s.timing });
    s.h.start();
    const next = s.h.prompt(s.sid, "say");
    await s.h.turnEnd(s.sid, 4);
    assert.equal(s.own().length, 1);
    fs.writeFileSync(s.file("b"), "");
    await s.h.turnEnd(s.sid, 5);
    await wait(300);
    assert.deepEqual(s.told().slice(-6), ["finished a", "own", "echo: say", next, "finished b", "own"]);
  });

  test("what ends in the terminal while the connector restarts: the late answer of background work and its end, and a message's answer beside its end by name", async () => {
    const s = await setUp({ workMs: 1_000 });
    const one = s.h.prompt(s.sid, `background ${s.file("done")}`);
    await s.h.turnEnd(s.sid, 1);
    const restart = async (meanwhile: () => Promise<unknown>) => {
      await s.h.stop();
      await meanwhile();
      s.h.connect({ timing: s.timing });
      s.h.start();
    };
    await restart(() => { fs.writeFileSync(s.file("done"), ""); return s.finished(2); });
    await s.h.turnEnd(s.sid, 2);
    const two = s.h.prompt(s.sid, "two");
    await until("its turn running", () => typed(s.t.transcript).includes("two"));
    await restart(() => s.finished(3));
    await s.says("echo: two");
    await wait(300);
    assert.deepEqual(s.told().slice(0, 4), [`echo: background ${s.file("done")}`, one, "finished done", "own"]);
    // (its end is said by the start itself, its answer by the first look: which comes first is not promised)
    assert.deepEqual(s.told().slice(4).map(String).sort(), [String(two), "echo: two"].sort());
    assert.deepEqual(s.h.turnEnds(s.sid).map((e) => e.data.error), [undefined, undefined, "connector_restarted"]);
    assert.deepEqual(s.h.claw.eventsOf(s.sid).filter((e) => e.data.read_only).map((e) => e.type), [], "it is typed into, also while the pane is proven again");
  });

  test("a stop pressed right after a restart sends nothing of what the terminal wrote meanwhile, before the disk has it that the record was used", async () => {
    const s = await setUp();
    s.h.prompt(s.sid, "one");
    await s.h.turnEnd(s.sid, 1);
    await s.h.stop();
    s.person("two");
    await s.finished(2);
    const before = s.told();
    const records = path.join(s.h.dirs.state, "sessions.json");
    const real = fsp.rename;
    let release = (): void => undefined;
    const held = new Promise<void>((r) => { release = r; });
    (fsp as { rename: unknown }).rename = async (from: string, to: string) => { if (to === records) await held; return real(from, to); };
    try {
      s.h.connect({ timing: s.timing });
      s.h.start();
      await until("the connector to be up", () => s.h.audit().filter((a) => a.kind === "connector_online").length === 2);
      // (the pane is proven again a moment after the start: only then is it the terminal that is stopped)
      await wait(700);
      s.h.claw.issue("cancel", s.sid, {});
      await wait(500);
      assert.deepEqual(s.told().filter((x) => !before.includes(x) && x !== null), [], "a connector killed now would send it from the record again");
    } finally { release(); (fsp as { rename: unknown }).rename = real; }
    await s.says("echo: two");
  });
});

test("the background work Claude Code 2.1.358 records, by the id its notifications name: a command, an agent, a workflow, a monitor", () => {
  const result = (toolUseResult: Record<string, unknown>) => transcriptUpdates(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] }, toolUseResult }))
    .filter((u) => u.type === "task_started").map((u) => u.update.task);
  assert.deepEqual(result({ stdout: "", backgroundTaskId: "bcx640tt9", timedOutAfterMs: 3000 }), ["bcx640tt9"]);
  assert.deepEqual(result({ isAsync: true, status: "async_launched", agentId: "a74efbb00d9b18cd2" }), ["a74efbb00d9b18cd2"]);
  assert.deepEqual(result({ status: "async_launched", taskId: "w1r79snmh", taskType: "local_workflow" }), ["w1r79snmh"]);
  assert.deepEqual(result({ taskId: "bsqo7yurr", timeoutMs: 60000, persistent: false }), ["bsqo7yurr"]);
  assert.deepEqual(result({ stdout: "done" }), []);
  assert.deepEqual(result({ status: "completed", agentId: "a1" }), [], "an agent that ran in the foreground is over");
  const notice = (text: string) => transcriptUpdates(JSON.stringify({ type: "user", message: { role: "user", content: text }, promptSource: "system", origin: { kind: "task-notification", producer: "session-task" } }));
  assert.deepEqual(notice("<task-notification>\n<task-id>bsqo7yurr</task-id>\n<summary>Monitor event: \"ticks\"</summary>\n<event>tick-1</event>\n</task-notification>"),
    [{ type: "task_notified", update: { tasks: ["bsqo7yurr"] } }]);
  // Over while a turn runs: taken into that turn, and no turn starts.
  const taken = transcriptUpdates(JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt: "<task-notification>\n<task-id>bvm620z1s</task-id>\n</task-notification>", commandMode: "task-notification" } }));
  assert.deepEqual(taken.filter((u) => u.type === "task_notified"), []);
});
