// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A question left on a terminal's screen (screen-wait.ts): what a screen is read as, and when a pane is read and a question is told.
 * How attach.ts reports it is in attach.test.ts.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { LOOK_EVERY_MS, lookAtPane, MAX_PANES, readPane, ScreenWatch, SETTLE_MS, STALE_MS, type PaneLook } from "../src/screen-wait.js";
import type { PaneLookup, TmuxRunner } from "../src/terminal-input.js";

const RULE = "─".repeat(40);
const BOX = `${RULE}\n❯ \n${RULE}\n  ⏸ manual mode on (shift+tab to cycle)`;
// (as Claude Code draws one in place of the input box: a rule, the title, the command between two dashed rules, the question)
const DASHED = "╌".repeat(40);
const PERMISSION = [RULE, " Bash command · from the general-purpose agent", DASHED, "   npm test", DASHED, "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel · Tab to amend"].join("\n");
const PLAN = [" Ready to code?", " Would you like to proceed?", " ❯ 1. Yes, and auto-accept edits", "   2. No, keep planning", "", " Enter to confirm · Esc to cancel"].join("\n");

describe("what a screen shows", () => {
  test("no question: the box is there, or nothing of the kind is", () => {
    assert.deepEqual(readPane(`● Done.\n\n${BOX}`), { kind: "none" });
    assert.deepEqual(readPane("$ ls\nfile\n"), { kind: "none" });
  });

  test("a permission question, in place of the box, with its one-line summary", () => {
    const r = readPane(`● Running...\n\n${PERMISSION}`);
    assert.equal(r.kind, "dialog");
    if (r.kind !== "dialog") return;
    assert.equal(r.permission, true);
    assert.equal(r.summary, "Bash command · from the general-purpose agent: npm test");
  });

  test("another question (a plan to approve) is a question that needs input, not a permission; words far above it do not make it one", () => {
    const r = readPane(`● Working.\n\n${PLAN}`);
    assert.equal(r.kind, "dialog");
    assert.equal(r.kind === "dialog" && r.permission, false);
    // Far above the bottom of a long screen: not this question's words.
    const far = readPane(`${" Do you want to proceed?\n"}${"line\n".repeat(60)}${PLAN}`);
    assert.equal(far.kind === "dialog" && far.permission, false);
  });

  test("credentials in the question never leave: the summary is the one a queued message carries", () => {
    const r = readPane(` Bash command\n   curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789' https://x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel`);
    assert.equal(r.kind, "dialog");
    assert.doesNotMatch(JSON.stringify(r), /abcdefghijklmnopqrstuvwxyz0123456789/);
  });
});

describe("reading the pane of a process", () => {
  const found: PaneLookup = { ok: true, pane: { socket: "/tmp/s", pane: "%1", pid: 7, procStart: null } };
  const tmuxOf = (screen: string | Error, calls: string[][] = []): ((cli: string, socket: string) => TmuxRunner) => () => ({
    async run(args) { calls.push(args); if (screen instanceof Error) throw screen; return screen; },
  });

  test("only reads: one capture of the pane tmux proves the process runs in", async () => {
    const calls: string[][] = [];
    const look = await lookAtPane(7, "tmux", async () => found, tmuxOf(PERMISSION, calls));
    assert.equal(look.kind, "dialog");
    assert.deepEqual(calls, [["capture-pane", "-p", "-e", "-t", "%1"]]);
  });

  test("a pane that cannot be found, or read, is not 'no question': nothing is known of it", async () => {
    assert.deepEqual(await lookAtPane(7, "tmux", async () => ({ ok: false, why: "the terminal is not a tmux pane" }), tmuxOf(PERMISSION)), { kind: "unreadable" });
    assert.deepEqual(await lookAtPane(7, "tmux", async () => { throw new Error("boom"); }, tmuxOf(PERMISSION)), { kind: "unreadable" });
    assert.deepEqual(await lookAtPane(7, "tmux", async () => found, tmuxOf(new Error("no server"))), { kind: "unreadable" });
  });
});

describe("when a pane is read and a question is told", () => {
  const DIALOG: PaneLook = { kind: "dialog", summary: "Bash command: rm -rf build", permission: true };
  const OTHER: PaneLook = { kind: "dialog", summary: "Bash command: make deploy", permission: true };
  const NONE: PaneLook = { kind: "none" };
  const REF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  function rig() {
    const st = { now: 1_000_000, screens: new Map<number, PaneLook>(), card: false, reads: [] as number[] };
    const w = new ScreenWatch({
      now: () => st.now,
      look: async (pid) => { st.reads.push(pid); return st.screens.get(pid) ?? NONE; },
      cardOut: () => st.card,
    });
    return { st, w, pass: (ms: number) => { st.now += ms; } };
  }

  test("told once it has stood for SETTLE_MS, not before; gone as soon as a read shows none", async () => {
    const { st, w, pass } = rig();
    st.screens.set(1, DIALOG);
    await w.look(new Map([[1, REF]]));
    assert.equal(w.waiting(1), null, "just seen");
    pass(SETTLE_MS - 1);
    await w.look(new Map([[1, REF]]));
    assert.equal(w.waiting(1), null, "a moment short");
    pass(1);
    await w.look(new Map([[1, REF]]));
    assert.deepEqual(w.waiting(1), { summary: "Bash command: rm -rf build", permission: true });
    st.screens.set(1, NONE);
    pass(LOOK_EVERY_MS);
    await w.look(new Map([[1, REF]]));
    assert.equal(w.waiting(1), null);
  });

  test("another question starts the time again", async () => {
    const { st, w, pass } = rig();
    st.screens.set(1, DIALOG);
    await w.look(new Map([[1, REF]]));
    pass(SETTLE_MS);
    st.screens.set(1, OTHER);
    await w.look(new Map([[1, REF]]));
    assert.equal(w.waiting(1), null, "a new question, seen just now");
    pass(SETTLE_MS);
    await w.look(new Map([[1, REF]]));
    assert.equal(w.waiting(1)?.summary, "Bash command: make deploy");
  });

  test("not while a card of its conversation waits on the phone: the card is the news", async () => {
    const { st, w, pass } = rig();
    st.screens.set(1, DIALOG);
    st.card = true;
    await w.look(new Map([[1, REF]]));
    pass(SETTLE_MS * 10);
    await w.look(new Map([[1, REF]]));
    assert.equal(w.waiting(1), null);
    assert.equal(w.print(), "");
    st.card = false;
    assert.notEqual(w.print(), "", "the card ended: told, though the pane was not read again");
    assert.equal(w.waiting(1)?.permission, true);
  });

  test("a pane is read at most every LOOK_EVERY_MS, however many ask, and a read under way is shared", async () => {
    const { st, w, pass } = rig();
    st.screens.set(1, DIALOG);
    const panes = new Map([[1, REF]]);
    await Promise.all([w.look(panes), w.look(panes), w.again()]);
    assert.deepEqual(st.reads, [1]);
    await w.look(panes);
    await w.again();
    assert.deepEqual(st.reads, [1], "read a moment ago");
    pass(LOOK_EVERY_MS);
    await w.again();
    assert.deepEqual(st.reads, [1, 1]);
  });

  test("with more panes than MAX_PANES the ones read longest ago go first: none waits for ever behind the others", async () => {
    const { st, w, pass } = rig();
    const pids = Array.from({ length: MAX_PANES + 5 }, (_, i) => 100 + i);
    const panes = new Map(pids.map((pid) => [pid, REF] as [number, string]));
    await w.look(panes);
    assert.deepEqual(st.reads, pids.slice(0, MAX_PANES));
    pass(LOOK_EVERY_MS);
    st.reads.length = 0;
    await w.look(panes);
    assert.equal(st.reads.length, MAX_PANES);
    assert.deepEqual(st.reads.slice(0, pids.length - MAX_PANES), pids.slice(MAX_PANES), "the ones never read go first");
  });

  test("the same question on the same pid of another conversation is a new one", async () => {
    const { st, w, pass } = rig();
    st.screens.set(1, DIALOG);
    await w.look(new Map([[1, REF]]));
    pass(SETTLE_MS);
    await w.look(new Map([[1, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]]));
    assert.equal(w.waiting(1), null, "not the earlier conversation's time");
  });

  test("a process that is not named any more is forgotten, and at most MAX_PANES panes are read in one go", async () => {
    const { st, w } = rig();
    st.screens.set(1, DIALOG);
    await w.look(new Map([[1, REF]]));
    await w.look(new Map());
    assert.equal(w.print(), "");
    st.reads.length = 0;
    await w.look(new Map(Array.from({ length: MAX_PANES + 5 }, (_, i) => [100 + i, REF] as [number, string])));
    assert.equal(st.reads.length, MAX_PANES);
  });

  test("a pane that cannot be read keeps what was seen for STALE_MS, and is then no wait; a read that throws is the same", async () => {
    const { st, w, pass } = rig();
    st.screens.set(1, DIALOG);
    await w.look(new Map([[1, REF]]));
    pass(SETTLE_MS);
    await w.look(new Map([[1, REF]]));
    assert.ok(w.waiting(1));
    st.screens.set(1, { kind: "unreadable" });
    pass(STALE_MS - SETTLE_MS - 1_000);
    await w.look(new Map([[1, REF]]));
    assert.ok(w.waiting(1), "not known to be gone");
    pass(SETTLE_MS + 2_000);
    await w.look(new Map([[1, REF]]));
    assert.equal(w.waiting(1), null, "nothing known of it for a minute");
    const bad = new ScreenWatch({ now: () => st.now, look: async () => { throw new Error("boom"); }, cardOut: () => false });
    await bad.look(new Map([[2, REF]]));
    assert.equal(bad.waiting(2), null);
  });
});
