// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A question in the terminal and on the card at once, the first answer counting (approvals.ts, terminal-answer.ts, terminal-input.ts):
 *
 *   R1  what Claude Code 2.1.354 draws is read: the lower-case footer, a notice under the reason, the hint and queue count at the right
 *       of the title, a command of several rows behind box characters, and the dialog above an input box that holds unsent text, where
 *       no key answers
 *   R2  a subagent's Bash request with a proven pane is released: the card (Yes and No) goes out, the hook is answered with no decision
 *       and its going says nothing; where it cannot be released the hook is held and the request says the terminal asks only afterwards
 *   R3  a released request answered on the card: one key once its prompt is the one shown and the box is empty; two queued requests
 *       answered in either order; the person told once when it waits, and when it never could be pressed
 *   R4  a card is withdrawn once its prompt, seen on the screen, has given way to the normal screen
 *   R5  a card is on disk before it is sent and while it is out, for the next run to close
 *   R6  a dialog its pane could not show whole is not released
 *   R7  what keeps the key from being taken is waited out, never pressed into and never given up on: copy mode, a box in shell mode
 *       or with a long draft, words being added to the dialog, a window too small for a while
 *   R8  a card answered at the terminal while another dialog waits behind it is withdrawn when the queue moves to the next place
 *   R9  a subagent that was stopped takes its cards with it, answered or not: at once when the conversation stopped it, and once the
 *       normal screen has shown for a while when it was stopped by a key while its prompt waited behind another
 *
 * The screens are those of Claude Code 2.1.354 in a tmux pane, folders renamed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { ApprovalBroker, approvalSocketFile, serveApprovals, type BrokerDeps, type ConnectorReply } from "../src/approvals.js";
import { readPane } from "../src/screen-wait.js";
import { SessionStore } from "../src/session-store.js";
import { TRANSCRIPT_READ_MAX, TranscriptCalls } from "../src/transcript-calls.js";
import { parsePrompt, readScreen, ScreenAnswerer, type AnswerJob, type PromptRequest, type WaitTiming } from "../src/terminal-answer.js";
import { dialogOnScreen, dialogSummary, enterGuard, idleScreen, inputBox, normalScreen, TerminalInput, type PaneRef, type TmuxRunner } from "../src/terminal-input.js";
import { tmpdir } from "./support/tmp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, "..", "src", "approval-hook.ts");
const REF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SID = "11111111-1111-4111-8111-111111111111";
const RULE = "─".repeat(120);
const DASH = "╌".repeat(120);
const RM = 'rm -rf "$(cat target.txt)"';
const RM2 = 'rm -rf "$(cat target2.txt)"';
const REASON = " │ Dangerous rm operation on statically-unresolvable target: command substitution output";
const SUB_FOOTER = " tab to amend · ctrl+x ctrl+k twice to stop background agents · esc to cancel";

// (a command of several rows has each of them behind a box character; one row stands alone)
const rows = (command: string) => (command.includes("\n") ? command.split("\n").map((l) => ` │ ${l}`) : [` ${command}`]);
const head = (command: string, from = true, extra: string[] = [], tail = "") => [
  RULE, ` Bash command${from ? " · from the general-purpose agent" : ""}${tail}`, " Run shell command", "", DASH, ...rows(command), DASH, "", REASON, ...extra, "", " Do you want to proceed?",
];
/** What stands at the right of the title's row while another request waits behind this one (the second cut short, 80 columns wide). */
const HINT = `${" ".repeat(60)}ctrl+x r to report unwanted prompt`;
const QUEUED = `${HINT} · 1 of 2`;
/** A subagent's dialog, in place of the input box. */
const subDialog = (command: string, tail = "") => ["● launched", "", ...head(command, true, [], tail), " ❯ 1. Yes", "   2. No", "", SUB_FOOTER, ""].join("\n");
/** The main conversation's, with the countdown an unattended session is shown. */
const mainDialog = (command: string) => [
  ...head(command, false, [" ⚠ Claude Code will automatically block this request in 1:59, to avoid holding up an unattended session", ""]),
  " ❯ 1. Yes", "   2. No", "", " tab to amend · esc to cancel", "",
].join("\n");
/** The same dialog above an input box that holds unsent text. */
const aboveBox = (command: string, text = "half words1") => [
  ...head(command), "   1. Yes", "   2. No", "", "  Send or clear your message to answer · ctrl+s to stash · esc to decline",
  "                                      tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking",
  RULE, `❯ ${text}`, RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)", "", "  ● main", "  ◯ general-purpose  Run specified rm command once        13s · ↓ 11.4k tokens",
].join("\n");
const BOX = ["● Done.", "", "✻ Waiting for 1 background agent to finish", "", RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)", ""].join("\n");
/** Another view: no input box, no dialog. */
const TRANSCRIPT = ["● Bash(ls)", "  ⎿  a.txt", "", "  Showing detailed transcript · ctrl+o to toggle", ""].join("\n");

/** `please look at @` typed under a waiting question: the file menu takes the question's place above the box. */
const atMenu = () => ["● launched", "", "  + target.txt", "  + victim/", "  * claude (agent)              Catch-all for any task", RULE, "❯ please look at @", RULE,
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)", "", "  ● main", "  ◯ general-purpose  Run sleep then delete command        19s · ↓ 11.5k tokens"].join("\n");

const sub = (command: string): PromptRequest => ({ tool: "Bash", input: { command }, agentType: "general-purpose", sub: true });

describe("R1 the screens of 2.1.354", () => {
  test("a subagent's prompt, its footer in lower case: Yes and No are found", () => {
    assert.deepEqual(readScreen(subDialog(RM), sub(RM), "allow"), { kind: "match", n: 1, label: "Yes" });
    assert.deepEqual(readScreen(subDialog(RM), sub(RM), "deny"), { kind: "match", n: 2, label: "No" });
  });

  test("what stands at the right of the title's row is not the title: the hint, the queue count, both, cut short", () => {
    for (const tail of [HINT, QUEUED, `${" ".repeat(12)}1 of 2`, "  ctrl+x r to report", " ".repeat(8) + "ctrl+x r to report unwanted prompt · 2 of 2"]) {
      assert.deepEqual(readScreen(subDialog(RM, tail), sub(RM), "allow"), { kind: "match", n: 1, label: "Yes" }, tail);
      assert.equal(dialogSummary(subDialog(RM, tail))?.startsWith("Bash command · from the general-purpose agent: "), true, tail);
    }
  });

  test("a command of several rows, each behind a box character, is read whole; the reason under it is still left out", () => {
    // Two lines of a command, as typed.
    const two = "mkdir -p out && echo hi > out/a.txt &&\necho bye >> out/a.txt";
    assert.deepEqual(readScreen(subDialog(two, HINT), sub(two), "allow"), { kind: "match", n: 1, label: "Yes" });
    // One line the pane is too narrow for (80 columns).
    const long = 'rm -rf "$(cat target.txt)" "$(cat target2.txt)" ; echo finished removing the two listed directories from the working folder';
    const wrapped = subDialog(long).replace(` ${long}`, ' │ rm -rf "$(cat target.txt)" "$(cat target2.txt)" ; echo finished removing the\n │  two listed directories from the working folder');
    assert.deepEqual(readScreen(wrapped, sub(long), "allow"), { kind: "match", n: 1, label: "Yes" });
    assert.equal(parsePrompt(wrapped)!.body.join(" ").includes("Dangerous"), false);
    // Not the same command: one row short.
    assert.notEqual(readScreen(subDialog(two), sub(`${two}\nrm -rf /tmp/x`), "allow").kind, "match");
  });

  test("a reason with no mark of its own (2.1.355) is not part of the request; above the command, other words are", () => {
    const bare = " This shell -c script runs rm and could not be checked";
    const command = "sh -c '\nx=$(cat a.txt)\ndocker rm -f \"$x\"'; echo done";
    const drawn = subDialog(command).replace(REASON, bare);
    assert.deepEqual(readScreen(drawn, sub(command), "allow"), { kind: "match", n: 1, label: "Yes" });
    assert.deepEqual(parsePrompt(drawn)!.body.at(-1), "docker rm -f \"$x\"'; echo done");
    // (one that the pane is too narrow for)
    assert.equal(readScreen(subDialog(command).replace(REASON, " This shell -c script runs rm\n and could not be checked"), sub(command), "allow").kind, "match");
    assert.deepEqual(readScreen(drawn.replace(" Run shell command", " Remove the container"), sub(command), "allow"), { kind: "unsure", why: "other_text" });
    assert.deepEqual(readScreen(drawn.replace("docker rm -f", "docker rm -v"), sub(command), "allow").kind, "unsure");
  });

  test("a subagent that was given a name has it in the title, not its type (2.1.355): two requests for one command are never told apart", () => {
    const named = subDialog(RM).replace("from the general-purpose agent", "from the alpha agent");
    const explore: PromptRequest = { ...sub(RM), agentType: "Explore" };
    assert.deepEqual(readScreen(named, sub(RM), "deny"), { kind: "match", n: 2, label: "No" });
    assert.deepEqual(readScreen(named, sub(RM2), "allow").kind, "unrelated");
    assert.deepEqual(readScreen(named, sub(RM), "allow", [explore]), { kind: "unsure", why: "ambiguous" });
    assert.deepEqual(readScreen(named, { ...sub(RM), agentType: null, sub: false }, "allow").kind, "unsure", "the main conversation's is not a subagent's");
    // Nor where the title is the type of one of them: it may be the name the other was given.
    for (const [mine, other] of [[sub(RM), explore], [explore, sub(RM)]] as const) {
      assert.deepEqual(readScreen(subDialog(RM), mine, "allow", [other]), { kind: "unsure", why: "ambiguous" });
    }
  });

  test("a line of dashes in a command is not the rule Claude Code draws: what is under it is still the command", () => {
    const own = "╌".repeat(8);
    const crafted = `echo hi\n${own}\n│ second\n⚠ third\n${own}\nrm -rf ~/work`;
    const ruled = subDialog(crafted);
    assert.deepEqual(readScreen(ruled, sub(crafted), "allow"), { kind: "match", n: 1, label: "Yes" });
    assert.deepEqual(readScreen(ruled, sub("echo hi"), "allow", [sub(crafted)]), { kind: "other" });
    assert.deepEqual(readScreen(ruled, sub("echo hi"), "allow"), { kind: "unsure", why: "other_text" });
    // The layout with no rules, the command and then its description.
    const plain = ["● launched", "", RULE, " Bash command · from the general-purpose agent", "", ...crafted.split("\n").map((l) => `   ${l}`), "   Print a greeting", "",
      " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", SUB_FOOTER, ""].join("\n");
    const greeting = (command: string): PromptRequest => ({ ...sub(command), input: { command, description: "Print a greeting" } });
    assert.deepEqual(readScreen(plain, greeting(crafted), "allow"), { kind: "match", n: 1, label: "Yes" });
    assert.deepEqual(readScreen(plain, greeting("echo hi"), "allow", [greeting(crafted)]), { kind: "other" });
    assert.deepEqual(readScreen(plain, greeting("echo hi"), "allow"), { kind: "unsure", why: "other_text" });
  });

  test("a tip or a notice above the description is not part of the request", () => {
    for (const row of [' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below', " ⚠ A notice of its own", " │ A reason"]) {
      const screen = subDialog(RM).replace(" Run shell command", `${row}\n Run shell command`);
      assert.notEqual(screen, subDialog(RM));
      assert.deepEqual(readScreen(screen, sub(RM), "allow"), { kind: "match", n: 1, label: "Yes" }, row);
    }
  });

  test("the countdown under the reason is not part of the request", () => {
    assert.deepEqual(readScreen(mainDialog(RM), { tool: "Bash", input: { command: RM }, agentType: null, sub: false }, "allow"), { kind: "match", n: 1, label: "Yes" });
  });

  test("above an input box that holds text: this request's prompt, which no key answers; another's stays another's", () => {
    assert.equal(parsePrompt(aboveBox(RM))!.blocked, true);
    assert.deepEqual(readScreen(aboveBox(RM), sub(RM), "allow"), { kind: "blocked" });
    assert.deepEqual(readScreen(aboveBox(RM), sub("npm test"), "allow"), { kind: "unrelated" });
    assert.deepEqual(readScreen(aboveBox(RM), sub("npm test"), "allow", [sub(RM)]), { kind: "other" });
    assert.equal(dialogOnScreen(aboveBox(RM)), true);
    assert.equal(normalScreen(aboveBox(RM)), false);
    assert.equal(dialogSummary(aboveBox(RM)), `Bash command · from the general-purpose agent: ${RM}`);
    assert.equal(readPane(aboveBox(RM)).kind, "dialog");
  });

  test("the normal screen is the input box with no dialog; another view is neither", () => {
    assert.equal(normalScreen(BOX), true);
    assert.equal(normalScreen(TRANSCRIPT), false);
    assert.equal(normalScreen(subDialog(RM)), false);
    // The footer's words printed in the conversation far above the box are not a dialog.
    const quoted = `Send or clear your message to answer\n${"  ...\n".repeat(8)}${BOX}`;
    assert.equal(dialogOnScreen(quoted), false);
  });
});

/**
 * A terminal as Claude Code runs one: the first of `queue` is the dialog shown (the rest wait behind it), a digit answers it, and a box
 * that holds `text` takes the digit instead.
 */
function terminal(...queue: string[]) {
  const state = { queue, text: "", view: null as string | null, mode: "0", entersMode: 0, unreadable: false, reads: 0, pressed: [] as Array<[string, string]>, size: "200 50" };
  const screen = () => state.view ?? (state.queue.length === 0 ? BOX : state.text ? aboveBox(state.queue[0]!, state.text) : subDialog(state.queue[0]!, state.queue.length > 1 ? QUEUED : HINT));
  const tmux: TmuxRunner = {
    async run(args) {
      if (args[0] === "capture-pane") {
        state.reads++;
        if (state.unreadable) throw new Error("no server");
        return screen();
      }
      // (the last look before a key: the pane's mode and the screen, in one command)
      if (args.includes("capture-pane")) return `${state.mode}\n${screen()}`;
      // (the key, sent only if the pane is then in no tmux mode, in one command)
      if (args[0] === "if-shell") {
        if (state.mode !== "0" || state.entersMode-- > 0) return `${/display-message -p (\S+)/.exec(args.at(-2)!)![1]}\n`;
        return tmux.run(args.at(-1)!.split(" "));
      }
      if (args[0] === "display-message") return `${state.size}\n`;
      if (args[0] === "send-keys") {
        const key = String.fromCharCode(parseInt(args.at(-1)!, 16));
        if (state.text) state.text += key;
        else state.pressed.push([state.queue.shift()!, key]);
      }
      return "";
    },
  };
  return { state, tmux };
}

const PANE: PaneRef = { socket: "/tmp/tmux-1000/default", pane: "%7", pid: 4242, procStart: null };
const FAST: WaitTiming = { pollMs: 3, slowPollMs: 3, slowAfterMs: 1e9, sayAfterMs: 30, goneMs: 15, neverMs: 60 };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await sleep(3); }
};

interface RigOptions {
  term?: ReturnType<typeof terminal>; pane?: "none" | "fails"; refuse?: string; ttlMs?: number; wait?: WaitTiming; now?: () => number;
  remember?: BrokerDeps["remember"]; watch?: { ms: number; fastMs: number };
}
function rig(o: RigOptions = {}) {
  const term = o.term ?? terminal();
  const emitted: Array<{ type: string; data: Record<string, unknown>; after?: Promise<unknown> }> = [];
  const audited: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const answerer = new ScreenAnswerer({ audit: (event, detail) => audited.push({ event, detail }), timing: { settleMs: 0, stableMs: 1, afterMs: 1 }, waitTiming: o.wait ?? FAST });
  const deps: BrokerDeps = {
    async openSession() { return o.refuse ? { refused: o.refuse } : { sessionId: SID }; },
    emit: (_sid, type, data, after) => emitted.push({ type, data, ...(after ? { after } : {}) }),
    audit: (event, detail) => audited.push({ event, detail }),
    ttlMs: o.ttlMs ?? 60_000,
    // (the panes are looked at by the tests themselves, never by the timer)
    watchMs: 1e9,
    watchFastMs: 1e9,
    ...(o.now ? { now: o.now } : {}),
    ...(o.remember ? { remember: o.remember } : {}),
    ...(o.watch ? { watchMs: o.watch.ms, watchFastMs: o.watch.fastMs } : {}),
    ...(o.pane === "none" ? {} : {
      screenAnswer: {
        pane: async () => (o.pane === "fails" ? { ok: false as const, why: "the terminal is not a tmux pane" } : { ok: true as const, pane: PANE, tmux: term.tmux }),
        answer: (job: AnswerJob) => answerer.answer(job),
      },
    }),
  };
  const broker = new ApprovalBroker(deps);
  const replies: ConnectorReply[] = [];
  const ask = (raw: Record<string, unknown>, pid: number | null = 4242) => broker.ask(raw, "/cfg", (r) => replies.push(r), "claude", pid ?? undefined);
  const cards = () => emitted.filter((e) => e.type === "permissionRequest");
  const answer = (option: string, i = 0) => broker.decide(String(cards()[i]!.data.actionId), option, null);
  const prompts = () => emitted.filter((e) => e.type === "terminal_prompt").map((e) => [e.data.result, e.data.why].filter(Boolean).join(" "));
  const ends = () => emitted.filter((e) => e.type === "permission_resolved").map((e) => [e.data.optionId, e.data.by]);
  return { term, broker, deps, emitted, audited, replies, ask, cards, answer, prompts, ends };
}

/** The transcript of a conversation whose Agent tool subagents these are: each has its record directly under \`subagents\`. */
const TRANSCRIPT_PATH = (() => {
  const dir = tmpdir("cc-conv-");
  fs.mkdirSync(path.join(dir, REF, "subagents"), { recursive: true });
  for (const id of ["a32a496646d794afb", "b11111111111111aa", "a1", "a4a76dd0b35d5ffea", "a4a76dd0b35d50000"]) fs.writeFileSync(path.join(dir, REF, "subagents", `agent-${id}.meta.json`), "{}");
  return path.join(dir, `${REF}.jsonl`);
})();
const AGENT = { agent_id: "a32a496646d794afb", agent_type: "general-purpose" };
const AGENT_B = { agent_id: "b11111111111111aa", agent_type: "general-purpose" };
/** A workflow agent: no record of it directly under \`subagents\`, and its dialog is up while its hook waits. */
const SHOWN = { agent_id: "c22222222222222bb", agent_type: "workflow-subagent" };
const req = (command: string, extra: Record<string, unknown> = AGENT, tool = "Bash"): Record<string, unknown> => ({
  session_id: REF, transcript_path: TRANSCRIPT_PATH, cwd: "/work/proj", permission_mode: "default", hook_event_name: "PermissionRequest", tool_name: tool,
  tool_input: tool === "Bash" ? { command } : { file_path: command, content: "hi" }, ...extra,
});
const result = (command: string, extra: Record<string, unknown> = AGENT) => ({ session_id: REF, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, ...extra });
const stopOf = (agent: Record<string, unknown> = AGENT) => ({ session_id: REF, hook_event_name: "SubagentStop", ...agent });

describe("R2 a subagent's request is released to the terminal, or says the terminal asks afterwards", () => {
  test("released: Yes and No only, the hook answered at once with no decision, and its going leaves the card", async () => {
    const sugg = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" }];
    const r = rig();
    const cancel = await r.ask(req("npm test", { ...AGENT, permission_suggestions: sugg }));
    assert.deepEqual((r.cards()[0]!.data.options as Array<{ optionId: string; name: string }>).map((o) => [o.optionId, o.name]), [["allow", "Yes"], ["deny", "No"]]);
    assert.equal("terminal_asks" in r.cards()[0]!.data, false);
    assert.equal(r.cards()[0]!.data.asked_by, "general-purpose");
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "released" }]);
    cancel();
    assert.equal(r.broker.size, 1, "the hook's going says nothing");
    assert.deepEqual(r.ends(), []);
    assert.equal(r.answer("allow-session"), false, "an option the card did not offer");
  });

  test("not released without a pane, with terminal_answer off, or for another tool: the hook is held and the request says so", async () => {
    for (const [what, o, raw, pid] of [
      ["no process named", {}, req("npm test"), null],
      ["no tmux pane", { pane: "fails" }, req("npm test"), 4242],
      ["terminal_answer = false", { pane: "none" }, req("npm test"), 4242],
      ["another tool", {}, req("/work/proj/a.txt", AGENT, "Write"), 4242],
    ] as Array<[string, RigOptions, Record<string, unknown>, number | null]>) {
      const r = rig(o);
      await r.ask(raw, pid);
      assert.equal(r.cards()[0]!.data.terminal_asks, "after_answer", what);
      assert.deepEqual((r.cards()[0]!.data.options as Array<{ optionId: string }>).map((x) => x.optionId), ["allow", "deny", "deny-stop"], what);
      assert.equal(r.replies.length, 0, what);
      r.answer("allow");
      assert.deepEqual(r.replies[0]!.decision, { behavior: "allow" }, what);
    }
  });

  test("the main conversation's request is as before: held, no terminal_asks, no asked_by", async () => {
    const r = rig();
    await r.ask(req("npm test", {}));
    assert.equal("terminal_asks" in r.cards()[0]!.data, false);
    assert.equal("asked_by" in r.cards()[0]!.data, false);
    assert.equal(r.replies.length, 0);
  });

  test("a dialog its pane could not show whole is not released: the hook is held and the request says so (R6)", async () => {
    const heredoc = `cat > notes.py <<'EOF'\n${Array.from({ length: 48 }, (_, i) => `value_${i} = ${i}`).join("\n")}\nEOF\nrm -rf "$(cat target.txt)"`;
    for (const [what, size, command, released] of [
      ["a command taller than the pane", "140 50", heredoc, false],
      ["a short pane", "80 18", "npm test", false],
      ["a narrow pane that breaks the title", "45 50", "npm test", false],
      ["a long line that wraps past the pane", "80 30", `echo ${"x".repeat(900)}`, false],
      ["a size that cannot be read", "", "npm test", false],
      ["a short command", "80 24", "npm test", true],
      ["the narrowest pane measured to keep the title whole", "55 40", "npm test", true],
    ] as Array<[string, string, string, boolean]>) {
      const r = rig();
      r.term.state.size = size;
      await r.ask(req(command));
      assert.equal(r.replies.length, released ? 1 : 0, what);
      assert.equal(r.cards()[0]!.data.terminal_asks, released ? undefined : "after_answer", what);
      if (!released) { r.answer("allow"); assert.deepEqual(r.replies[0]!.decision, { behavior: "allow" }, what); }
    }
  });

  test("a card that could not be put out leaves the hook answered as before", async () => {
    const r = rig({ refuse: "approvals_off" });
    await r.ask(req("npm test"));
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "approvals_off" }]);
    assert.equal(r.broker.size, 0);
  });

  test("a hook that was already gone when it would be released: withdrawn as any whose hook went", async () => {
    const r = rig();
    await r.broker.ask(req("npm test"), "/cfg", () => false, "claude", 4242);
    assert.equal(r.broker.size, 0);
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
  });

  test("a subagent's type is one bounded line with credentials masked", async () => {
    const r = rig();
    await r.ask(req("ls", { agent_id: "a1", agent_type: `ev\nil <at>all</at> Bearer EXAMPLEabcdefghijklmnopqrstuvwxyz0123456789 ${"x".repeat(200)}` }));
    const by = r.cards()[0]!.data.asked_by as string;
    assert.ok(!by.includes("\n") && [...by].length <= 80, by);
    assert.doesNotMatch(by, /EXAMPLEabcdefghijklmnopqrstuvwxyz/);
  });

  test("through the real hook program: released, it exits printing nothing and the card stays until the request ends", async () => {
    const state = tmpdir("cc-rel-");
    const r = rig();
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      const child = spawn(process.execPath, ["--import", "tsx", HOOK, "ask", "--dir", "/cfg", "--socket", approvalSocketFile(state), "--managed-by", "claw-connector"], {
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1", CLAW_APPROVAL_HOOKS: "" }, stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (c) => { out += c; });
      child.stdin.end(JSON.stringify(req(RM)));
      assert.equal(await new Promise((res) => child.on("exit", res)), 0);
      assert.equal(out, "");
      await sleep(50);
      assert.equal(r.broker.size, 1);
      assert.deepEqual(r.ends(), []);
      r.broker.settled(stopOf());
      assert.deepEqual(r.ends(), [[null, "moved_on"]]);
    } finally { await close(); }
  });
});

describe("R3 a released request's answer is one key, when its turn comes", () => {
  test("copy mode begun between the last look and the key: tmux sends nothing, and the key goes once the pane is out of it", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.entersMode = 2;
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().includes("answered"));
    assert.deepEqual(r.term.state.pressed, [[RM, "1"]]);
    assert.equal(r.audited.filter((a) => a.event === "terminal_answer_not_sent").length, 2);
    assert.equal(r.audited.filter((a) => a.event === "terminal_answer").length, 1);
  });

  test("a wait that was said and then ends with no key (Esc or an answer at the terminal, the request over) says it was not applied, once", async () => {
    const ends: Array<[string, (r: ReturnType<typeof rig>) => void]> = [
      ["its dialog went", (r) => { r.term.state.queue.shift(); r.term.state.text = ""; }],
      ["its call ran", (r) => r.broker.settled(result(RM))],
      ["its subagent stopped", (r) => r.broker.settled(stopOf())],
    ];
    for (const [what, end] of ends) {
      const r = rig({ term: terminal(RM) });
      r.term.state.text = "half words";
      await r.ask(req(RM));
      r.answer("deny");
      await until(() => r.prompts().length === 1);
      end(r);
      await until(() => r.prompts().length === 2);
      await sleep(30);
      assert.deepEqual([r.prompts(), r.term.state.pressed], [["waiting input_not_empty", "not_applied"], []], what);
    }
  });

  test("a wait ended by the session's close says nothing more on it", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.text = "half words";
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    r.broker.close(SID);
    await until(() => r.audited.some((a) => a.event === "terminal_answer"));
    await sleep(10);
    assert.deepEqual(r.prompts(), ["waiting input_not_empty"]);
  });

  test("shown now: Yes is pressed once; the card's choice is said once", async () => {
    const r = rig({ term: terminal(RM) });
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    assert.deepEqual(r.prompts(), ["answered"]);
    assert.deepEqual(r.term.state.pressed, [[RM, "1"]]);
    assert.deepEqual(r.ends(), [["allow", "phone"]]);
    assert.equal(r.broker.size, 0);
  });

  test("two queued requests answered in the opposite order: each gets its own key when it is shown", async () => {
    const r = rig({ term: terminal(RM, RM2) });
    await r.ask(req(RM, AGENT));
    await r.ask(req(RM2, AGENT_B));
    r.answer("deny", 1);
    await until(() => r.prompts().includes("waiting not_on_screen"));
    assert.deepEqual(r.term.state.pressed, [], "the second never takes the first one's prompt");
    r.answer("allow", 0);
    await until(() => r.term.state.pressed.length === 2);
    assert.deepEqual(r.term.state.pressed, [[RM, "1"], [RM2, "2"]]);
    await until(() => r.prompts().length === 3);
    assert.deepEqual(r.prompts(), ["waiting not_on_screen", "answered", "answered"]);
  });

  test("text in the input box: nothing is pressed, said once, and pressed once the box is cleared", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.text = "half words";
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    await sleep(60);
    assert.deepEqual(r.prompts(), ["waiting input_not_empty"]);
    assert.equal(r.term.state.text, "half words", "no digit went into the box");
    r.term.state.text = "";
    await until(() => r.prompts().length === 2);
    assert.deepEqual(r.term.state.pressed, [[RM, "1"]]);
    assert.deepEqual(r.prompts(), ["waiting input_not_empty", "answered"]);
  });

  test("a menu over the question, opened by what is typed, is waited out: the answer is not dropped", async () => {
    const r = rig({ term: terminal(RM) });
    await r.ask(req(RM));
    await r.broker.lookAtPanes();
    r.term.state.view = atMenu();
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    await sleep(40);
    assert.deepEqual(r.prompts(), ["waiting input_not_empty"]);
    assert.deepEqual(r.term.state.pressed, []);
    r.term.state.view = null;
    await until(() => r.prompts().length === 2);
    assert.deepEqual(r.term.state.pressed, [[RM, "1"]]);
  });

  test("another view or a pane that cannot be read is waited out", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.view = TRANSCRIPT;
    await r.ask(req(RM));
    r.answer("allow");
    await sleep(20);
    r.term.state.unreadable = true;
    await sleep(20);
    assert.deepEqual(r.term.state.pressed, []);
    r.term.state.unreadable = false;
    r.term.state.view = null;
    await until(() => r.term.state.pressed.length === 1);
  });

  test("the card's time is up first: nothing is pressed, and that the answer was not applied is said", async () => {
    const r = rig({ term: terminal("something else"), ttlMs: 150 });
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().includes("not_applied"));
    assert.deepEqual(r.term.state.pressed, []);
  });

  test("the request ends meanwhile (its subagent stopped, its call ran): no key, nothing more said", async () => {
    for (const end of [stopOf(), result(RM)]) {
      const r = rig({ term: terminal("something else", RM) });
      await r.ask(req(RM));
      r.answer("allow");
      await sleep(10);
      r.broker.settled(end);
      await until(() => r.audited.some((a) => a.event === "terminal_answer"));
      assert.equal(r.audited.at(-1)!.detail.result, "ended");
      assert.deepEqual([r.prompts(), r.term.state.pressed], [[], []]);
      assert.equal(r.broker.size, 0);
    }
  });

  test("seen on the screen, then answered at the terminal: the waiting answer is dropped silently", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.text = "x";
    await r.ask(req(RM));
    r.answer("allow");
    await sleep(15);
    r.term.state.queue.shift();
    r.term.state.text = "";
    await until(() => r.audited.some((a) => a.event === "terminal_answer"));
    assert.equal(r.audited.at(-1)!.detail.result, "cleared");
    assert.deepEqual(r.term.state.pressed, []);
  });

  test("a newer ask that can be told apart does not hold the answer back; one that cannot means no key", async () => {
    const apart = rig({ term: terminal(RM) });
    await apart.ask(req(RM, AGENT));
    await apart.ask(req(RM2, AGENT_B));
    apart.answer("allow", 0);
    await until(() => apart.prompts().includes("answered"));
    const same = rig({ term: terminal(RM) });
    await same.ask(req(RM, AGENT));
    await same.ask(req(RM, SHOWN));
    same.answer("allow", 0);
    await until(() => same.prompts().length === 1);
    assert.deepEqual(same.prompts(), ["unsure ambiguous"]);
    assert.deepEqual(same.term.state.pressed, []);
  });

  test("the connector stopping while an answer waits says it was not applied", async () => {
    const r = rig({ term: terminal("something else", RM) });
    await r.ask(req(RM));
    r.answer("allow");
    assert.equal(r.broker.size, 1, "a waiting answer keeps the connector from upgrading itself");
    assert.equal(r.broker.cardOut(REF), true);
    r.broker.stopAll();
    assert.deepEqual(r.prompts(), ["not_applied"]);
    await sleep(20);
    assert.deepEqual(r.prompts(), ["not_applied"]);
    assert.deepEqual(r.term.state.pressed, []);
  });
});

describe("R4 a card answered at the terminal is withdrawn from its screen", () => {
  const clock = () => { const c = { t: 0, now: () => c.t }; return c; };

  test("the main conversation's: seen, then two reads of the normal screen a second apart; its hook is let go and nothing ends twice", async () => {
    const c = clock();
    const r = rig({ term: terminal(RM), now: c.now });
    r.term.state.view = mainDialog(RM);
    await r.ask(req(RM, {}));
    await sleep(5);
    await r.broker.lookAtPanes();
    r.term.state.view = BOX;
    await r.broker.lookAtPanes();
    c.t = 500;
    await r.broker.lookAtPanes();
    assert.equal(r.broker.size, 1, "not yet a second");
    c.t = 1_100;
    await r.broker.lookAtPanes();
    assert.equal(r.broker.size, 0);
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "moved_on" }]);
    // The call finishes later: no second end.
    r.broker.settled(result(RM, {}));
    assert.equal(r.ends().length, 1);
  });

  test("a released one, answered at the terminal while its long command still runs", async () => {
    const c = clock();
    const r = rig({ term: terminal(RM), now: c.now });
    await r.ask(req(RM));
    await r.broker.lookAtPanes();
    r.term.state.queue.shift();
    await r.broker.lookAtPanes();
    c.t = 1_000;
    await r.broker.lookAtPanes();
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
    r.broker.settled(result(RM));
    r.broker.settled(stopOf());
    assert.equal(r.ends().length, 1);
  });

  test("a command of several rows, answered at the terminal while it still runs: its prompt was seen, so the card goes", async () => {
    const c = clock();
    const two = `sleep 20 &&\n${RM}`;
    const r = rig({ term: terminal(two), now: c.now });
    await r.ask(req(two));
    await r.broker.lookAtPanes();
    r.term.state.queue.shift();
    await r.broker.lookAtPanes();
    c.t = 1_000;
    await r.broker.lookAtPanes();
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
  });

  test("a menu opened by what is typed covers the question, which still waits: nothing is withdrawn until the box is empty", async () => {
    const c = clock();
    const r = rig({ term: terminal(RM), now: c.now });
    await r.ask(req(RM));
    const look = async () => { for (let i = 0; i < 3; i++) { await r.broker.lookAtPanes(); c.t += 2_000; } };
    await look();
    r.term.state.view = atMenu();
    await look();
    assert.equal(r.broker.size, 1);
    assert.deepEqual(r.ends(), []);
    // A dimmed suggestion is no text: that box is empty.
    r.term.state.view = BOX.replace("❯ ", '❯ \x1b[2mTry "fix lint errors"\x1b[0m');
    await look();
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
  });

  test("answered at the terminal within a second of the card: the pane is read soon enough to have seen the prompt", async () => {
    const r = rig({ term: terminal(RM), watch: { ms: 60_000, fastMs: 5 } });
    await r.ask(req(RM));
    await until(() => r.term.state.reads >= 1, 2_000);
    await sleep(10);
    r.term.state.queue.shift();
    // (two reads of the normal screen a second apart, at the slow pace once it was seen)
    await sleep(20);
    const reads = r.term.state.reads;
    await sleep(40);
    assert.equal(r.term.state.reads, reads, "seen: no longer read often");
    await r.broker.lookAtPanes();
    await sleep(1_100);
    await r.broker.lookAtPanes();
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
  });

  test("never seen, another view, a pane that cannot be read, another request's dialog, a box with text under the dialog: nothing is withdrawn", async () => {
    const c = clock();
    const r = rig({ term: terminal(RM), now: c.now });
    await r.ask(req(RM));
    const look = async () => { for (let i = 0; i < 3; i++) { await r.broker.lookAtPanes(); c.t += 2_000; } };
    r.term.state.view = BOX;
    await look();
    assert.equal(r.broker.size, 1, "its prompt was never there");
    r.term.state.view = null;
    await look();
    for (const view of [TRANSCRIPT, subDialog("npm test"), aboveBox(RM)]) {
      r.term.state.view = view;
      await look();
    }
    r.term.state.unreadable = true;
    await look();
    assert.equal(r.broker.size, 1);
    assert.deepEqual(r.ends(), []);
  });

  test("one read of a pane per look, however many requests it has", async () => {
    const r = rig({ term: terminal(RM, RM2) });
    await r.ask(req(RM, AGENT));
    await r.ask(req(RM2, AGENT_B));
    const before = r.term.state.reads;
    await r.broker.lookAtPanes();
    assert.equal(r.term.state.reads - before, 1);
  });
});

describe("R5 a card is on disk while it is out", () => {
  test("recorded before it is sent: the card waits for the record to be written", async () => {
    const order: string[] = [];
    const written = Promise.resolve("written");
    const r = rig({ remember: { add: () => { order.push(`add, ${r.cards().length} cards sent`); return written; }, remove: () => {} } });
    await r.ask(req(RM));
    assert.deepEqual(order, ["add, 0 cards sent"]);
    assert.equal(r.emitted.find((e) => e.type === "permissionRequest")!.after, written);
    await r.ask(req("ls", {}));
    assert.equal(r.emitted.filter((e) => e.type === "permissionRequest")[1]!.after, written, "a held request's too");
  });

  test("kept until it is answered or withdrawn; a run that ends without either leaves it to the next one to close", async () => {
    const file = path.join(tmpdir("cc-rel-"), "sessions.json");
    const store = new SessionStore(file);
    const remember = { add: (sid: string, id: string) => store.addPending(sid, id), remove: (sid: string, id: string) => store.removePending(sid, id) };
    const r = rig({ remember });
    await r.ask(req("npm test", AGENT));
    await r.ask(req("git status", AGENT_B));
    await r.ask(req("ls", {}));
    const [, second, held] = r.cards().map((e) => String(e.data.actionId));
    r.broker.settled(stopOf(AGENT));
    await store.flushed();
    // (the main conversation's card has a hook waiting for it: kept too, and only the ids are)
    assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.pending`, "utf8")), [{ session_id: SID, action_id: second }, { session_id: SID, action_id: held }]);
    r.answer("deny", 1);
    r.answer("allow", 2);
    await store.flushed();
    assert.deepEqual(new SessionStore(file).takePending(), []);
  });

  test("a question of several cards: one answered is not left to be withdrawn", async () => {
    const out = new Set<string>();
    const r = rig({ remember: { add: (_s, id) => { out.add(id); }, remove: (_s, id) => { out.delete(id); } } });
    const q = (question: string) => ({ question, header: "h", options: [{ label: "a" }, { label: "b" }] });
    await r.ask({ ...req("x", {}), tool_name: "AskUserQuestion", tool_input: { questions: [q("one?"), q("two?")] } });
    assert.equal(out.size, 2);
    r.answer("a0", 0);
    assert.deepEqual([...out], [String(r.cards()[1]!.data.actionId)]);
    r.broker.stopAll();
    assert.equal(out.size, 0);
  });
});

/** The box as it is in shell mode (`!` and a no-break space) under a waiting question. */
const shellBox = (command: string, typed = "ls -la") => aboveBox(command).replace("❯ half words1", `!\u00a0${typed}`);
/** A draft too long for the pane: its first rows, the prompt's among them, are scrolled off. */
const longDraft = (command: string) => aboveBox(command).replace(`${RULE}\n❯ half words1`, `─── ↑ 25 more ${"─".repeat(105)}\n  draft line 25\n  draft line 26`);
/** For under a second after the box is emptied. */
const inAMoment = (command: string) => aboveBox(command, "").replace("Send or clear your message to answer · ctrl+s to stash · esc to decline", "You can answer in a moment");
/** Tab on an option: the words are written on the option's own row. */
const amended = (command: string, yes: string, no: string, writing: boolean) => subDialog(command)
  .replace(" ❯ 1. Yes", ` ❯ 1. ${yes}`).replace("   2. No", `   2. ${no}`).replace(writing ? "tab to amend · " : "", "");
/** A window made small: the title is scrolled off. */
const SMALL = [DASH.slice(0, 45), ` ${RM}`, DASH.slice(0, 45), " │ Dangerous rm operation on", " │ statically-unresolvable target: command", " │ substitution output",
  " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " ↑ 4 more lines", " tab to amend · ctrl+x ctrl… · esc to cancel", ""].join("\n");

describe("R7 what keeps the key from being taken is waited out", () => {
  const waited = async (view: string, why: string, option = "allow", keys = "1") => {
    const r = rig({ term: terminal(RM) });
    r.term.state.view = view;
    await r.ask(req(RM));
    r.answer(option);
    await until(() => r.prompts().length === 1);
    await sleep(40);
    assert.deepEqual([r.prompts(), r.term.state.pressed], [[`waiting ${why}`], []]);
    r.term.state.view = null;
    await until(() => r.prompts().length === 2);
    assert.deepEqual([r.prompts()[1], r.term.state.pressed], ["answered", [[RM, keys]]]);
  };

  test("tmux copy mode, where the key would be swallowed: no key until the pane is out of it", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.mode = "1";
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    await sleep(30);
    assert.deepEqual([r.prompts(), r.term.state.pressed], [["waiting not_on_screen"], []]);
    r.term.state.mode = "0";
    await until(() => r.prompts().length === 2);
    assert.deepEqual(r.term.state.pressed, [[RM, "1"]]);
  });

  test("a box in shell mode, with a command or emptied, and a long draft: the box holds text", async () => {
    for (const view of [shellBox(RM), longDraft(RM)]) {
      assert.equal(inputBox(view), "typed");
      assert.deepEqual(readScreen(view, sub(RM), "allow"), { kind: "blocked" });
      assert.equal(enterGuard(view, "ls -la"), "the box does not hold exactly what was typed");
      await waited(view, "input_not_empty");
    }
    // Emptied, still in shell mode: the trailing no-break space is cut like any blank.
    const empty = BOX.replace("❯ ", "!\u00a0");
    assert.equal(inputBox(empty), "typed");
    const tmux: TmuxRunner = { run: async (args) => (args[0] === "capture-pane" ? empty : `0 0 ${process.pid}\n`) };
    assert.deepEqual(await new TerminalInput({ ...PANE, pid: process.pid }, tmux).readiness(), { ready: false, why: "typing" });
  });

  test("the dialog still above the box it says can be answered in a moment: not the normal screen, so nothing is taken as answered", () => {
    assert.equal(dialogOnScreen(inAMoment(RM)), true);
    assert.equal(normalScreen(inAMoment(RM)), false);
    assert.deepEqual(readScreen(inAMoment(RM), sub(RM), "allow"), { kind: "blocked" });
  });

  test("words being added to an answer on the dialog: a digit would go into them, so none is pressed", async () => {
    for (const [what, view] of [
      ["Tab on Yes", amended(RM, "Yes, and tell Claude what to do next", "No", true)],
      ["Tab on No, words written", amended(RM, "Yes", "No, please", true)],
      ["back on Yes, the words of No left there", amended(RM, "Yes", "No, please", false)],
      ["the words of Yes left there", amended(RM, "Yes, and then", "No", false)],
      ["long words, wrapped", amended(RM, "Yes, and then list every file that is in that directory and\n      count them", "No", true)],
      ["no plain No to tell by, and a footer that does not offer it", amended(RM, "Yes", "No, and tell Claude what to do differently (esc)", true)],
    ] as const) {
      for (const answer of ["allow", "deny"] as const) assert.deepEqual(readScreen(view, sub(RM), answer), { kind: "unsure", why: "amending" }, what);
    }
    await waited(amended(RM, "Yes", "No, please", true), "input_not_empty", "deny", "2");
    // The rule for a session that Claude Code offers beside a plain Yes is not someone's words.
    const rule = subDialog(RM).replace("   2. No", "   2. Yes, and don't ask again for rm commands\n   3. No");
    assert.deepEqual(readScreen(rule, sub(RM), "deny"), { kind: "match", n: 3, label: "No" });
  });

  test("a window made small for a while, or other text in the prompt: waited out, not given up after two reads", async () => {
    assert.deepEqual(readScreen(SMALL, sub(RM), "allow"), { kind: "unsure", why: "unrecognised_prompt" });
    await waited(SMALL, "not_on_screen");
    await waited(subDialog(RM).replace(" Run shell command", " Something else"), "not_on_screen");
  });
});

/** The four options of default permission mode (2.1.354), as panes of several widths draw them. */
const fourOptions = (command: string, at: 1 | 2 | 3 | 4, third: string[], fourth = "No", second = ["Yes, and don’t ask again for: python3 *"]) => {
  const rows = [second, third, [fourth]].flatMap((o, k) => [`${at === k + 2 ? " ❯ " : "   "}${k + 2}. ${o[0]}`, ...o.slice(1).map((l) => `      ${l}`)]);
  const footer = at === 1 ? " tab to amend · ctrl+x ctrl+k twice to sto… · esc to cancel" : " ctrl+x ctrl+k twice to stop background agents · esc to cancel";
  return [...head(command), `${at === 1 ? " ❯ " : "   "}1. Yes`, ...rows, "", footer, ""].join("\n");
};
const AUTO_60 = ["Yes, and switch to auto mode · auto mode handles", "these prompts for you"];
const AUTO_72 = ["Yes, and switch to auto mode · auto mode handles these prompts", "for you"];
const AUTO = ["Yes, and switch to auto mode · auto mode handles these prompts for you"];

describe("R9 an option that wraps, and a highlight on another option", () => {
  test("a pane too narrow for an option: its rows are one option, and Yes and No are found", () => {
    for (const third of [AUTO_60, AUTO_72]) {
      const view = fourOptions(RM, 1, third);
      assert.deepEqual(parsePrompt(view)!.options.map((o) => o.label), ["Yes", "Yes, and don’t ask again for: python3 *", AUTO[0], "No"]);
      assert.deepEqual(readScreen(view, sub(RM), "allow"), { kind: "match", n: 1, label: "Yes" });
      assert.deepEqual(readScreen(view, sub(RM), "deny"), { kind: "match", n: 4, label: "No" });
    }
  });

  test("a continuation that reads like an option is not one, and neither are the command's own lines", () => {
    const view = fourOptions(RM, 1, AUTO_60, "No", ["Yes, and don’t ask again for: grep -c", "2. No", "3. Yes", "Do you want to proceed?"]);
    assert.deepEqual(parsePrompt(view)!.options.map((o) => o.n), [1, 2, 3, 4]);
    assert.deepEqual(readScreen(view, sub(RM), "deny"), { kind: "match", n: 4, label: "No" });
    const command = "cat <<'EOF'\n 1. Yes\n 2. No\n 3. No\nEOF";
    assert.deepEqual(readScreen(subDialog(command), sub(command), "deny"), { kind: "match", n: 2, label: "No" });
  });

  test("a row that is neither an option nor the rest of one, or a gap in the numbers: no prompt is read", () => {
    for (const view of [
      subDialog(RM).replace("   2. No", "  stray words\n   2. No"),
      subDialog(RM).replace("   2. No", "\n      after a blank row\n   2. No"),
      subDialog(RM).replace("   2. No", "   3. No"),
      subDialog(RM).replace("   2. No", "      2. No"),
    ]) assert.equal(parsePrompt(view), null, view);
  });

  test("the highlight on an option that is no text field, whose footer no longer offers to amend: the key answers", async () => {
    for (const [answer, key, at] of [["allow", "1", 3], ["deny", "4", 3], ["allow", "1", 4]] as const) {
      const r = rig({ term: terminal(RM) });
      r.term.state.view = fourOptions(RM, at, AUTO);
      await r.ask(req(RM));
      r.answer(answer);
      await until(() => r.term.state.pressed.length === 1);
      assert.deepEqual(r.term.state.pressed, [[RM, key]]);
      assert.equal(r.prompts().some((p) => p.startsWith("waiting")), false);
    }
  });

  test("the highlight on the rule that can be edited: the digit would go into it, so it is pressed only once the highlight has left", async () => {
    for (const third of [AUTO, AUTO_60]) {
      const view = fourOptions(RM, 2, third);
      for (const answer of ["allow", "deny"] as const) assert.deepEqual(readScreen(view, sub(RM), answer), { kind: "unsure", why: "amending" });
      const r = rig({ term: terminal(RM) });
      r.term.state.view = view;
      await r.ask(req(RM));
      r.answer("allow");
      await until(() => r.prompts().length === 1);
      await sleep(40);
      assert.deepEqual([r.prompts(), r.term.state.pressed], [["waiting input_not_empty"], []]);
      r.term.state.view = fourOptions(RM, 1, third);
      await until(() => r.prompts().length === 2);
      assert.deepEqual(r.term.state.pressed, [[RM, "1"]]);
    }
  });
});

describe("R8 a card answered at the terminal while another dialog waits behind it", () => {
  const place = (command: string, at: string, from = true) => (from ? subDialog(command, `${HINT} · ${at}`) : mainDialog(command).replace(" Bash command", ` Bash command${HINT} · ${at}`));
  const seenThen = async (views: string[]) => {
    const c = { t: 0 };
    const r = rig({ term: terminal(RM, RM2), now: () => c.t });
    await r.ask(req(RM, AGENT));
    await r.ask(req(RM2, AGENT_B));
    for (const view of views) { r.term.state.view = view; await r.broker.lookAtPanes(); c.t += 1_000; }
    return r;
  };

  test("seen at 1 of 2, then another's at 2 of 2 on two reads: withdrawn; the one shown stays", async () => {
    const r = await seenThen([place(RM, "1 of 2"), place(RM2, "2 of 2")]);
    assert.equal(r.broker.size, 2, "one read is not enough");
    await r.broker.lookAtPanes();
    assert.equal(r.broker.size, 1);
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
    assert.equal(r.emitted.find((e) => e.type === "permission_resolved")!.data.actionId, r.cards()[0]!.data.actionId);
  });

  test("a dialog on top of it takes its place number and raises the total: nothing is withdrawn", async () => {
    for (const views of [
      [subDialog(RM), place("rm -rf build", "1 of 2", false), place("rm -rf build", "1 of 2", false)],
      [place(RM, "1 of 2"), place("rm -rf build", "1 of 3", false), place("rm -rf build", "1 of 3", false)],
      [place(RM, "1 of 2"), place("rm -rf build", "2 of 3", false), place("rm -rf build", "2 of 3", false)],
      // Its count was never read.
      [subDialog(RM), place(RM2, "2 of 2"), place(RM2, "2 of 2")],
    ]) {
      const r = await seenThen(views);
      assert.deepEqual(r.ends(), [], views[1]);
      assert.equal(r.broker.size, 2);
    }
  });
});

describe("R9 a subagent that was stopped takes its cards with it", () => {
  const taskStop = (id: unknown, event = "PostToolUse") => ({ session_id: REF, hook_event_name: event, tool_name: "TaskStop", tool_input: { task_id: id } });

  test("stopped by the conversation: its cards are withdrawn at once, another subagent's and the main conversation's stay", async () => {
    const r = rig({ term: terminal(RM, RM2) });
    await r.ask(req(RM));
    await r.ask(req(RM2, AGENT_B));
    await r.ask(req("npm test", {}));
    r.broker.settled(taskStop(AGENT.agent_id, "PostToolUseFailure"));
    r.broker.settled(taskStop("some-shell"));
    r.broker.settled(taskStop(undefined));
    r.broker.settled({ ...taskStop(AGENT.agent_id), session_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
    assert.equal(r.broker.size, 3, "a stop that failed, of something else, or of another conversation says nothing");
    r.broker.settled(taskStop(AGENT.agent_id));
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
    assert.equal(r.audited.find((a) => a.event === "approval_withdrawn")!.detail.cause, "agent_stopped");
    // (stopped by its name: the result says which one it was)
    r.broker.settled({ ...taskStop("bravo"), tool_response: { message: "Successfully stopped task", task_id: AGENT_B.agent_id, task_type: "local_agent" } });
    assert.equal(r.broker.size, 1);
  });

  test("stopped after its card was answered and before the key: nothing is pressed, and the person is told when the wait was said", async () => {
    const r = rig({ term: terminal("npm test", RM) });
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    r.broker.settled(taskStop(AGENT.agent_id));
    await until(() => r.prompts().length === 2);
    assert.deepEqual(r.prompts(), ["waiting not_on_screen", "not_applied"]);
    assert.deepEqual(r.term.state.pressed, []);
  });

  test("a prompt that never came is over once the normal screen has shown for a while, not while a dialog or another view shows", async () => {
    let now = 0;
    const r = rig({ term: terminal("npm test", RM), now: () => now });
    await r.ask(req(RM));
    const look = async (ms: number) => { now += ms; await r.broker.lookAtPanes(); };
    for (let i = 0; i < 5; i++) await look(5_000);
    assert.equal(r.broker.size, 1, "another's dialog is up");
    r.term.state.queue = [];
    r.term.state.view = TRANSCRIPT;
    for (let i = 0; i < 5; i++) await look(5_000);
    assert.equal(r.broker.size, 1, "another view is up");
    r.term.state.view = null;
    await look(1);
    await look(7_000);
    assert.equal(r.broker.size, 1, "it may still be drawn");
    r.term.state.view = TRANSCRIPT;
    await look(1);
    r.term.state.view = null;
    await look(1);
    await look(7_000);
    assert.equal(r.broker.size, 1, "counted from the last time the normal screen came up");
    await look(1_000);
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
    assert.equal(r.audited.find((a) => a.event === "approval_withdrawn")!.detail.cause, "never_shown");
  });

  test("a `!` command in the foreground keeps every dialog back: nothing seen or awaited is over meanwhile (2.1.355)", async () => {
    const notice = `${" ".repeat(38)}tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking`;
    const under = (...rows: string[]) => ["● ready", "✻ Churned for 0s · done 1:53 PM", "", ...rows, "", RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt"].join("\n");
    const running = [
      under("! sleep 20", "  ⎿  Running… (1s)"),
      under("! sleep 20", "  ⎿  Running… (7s)", "     (ctrl+b to run in background)", notice),
      under("! for i in 1 2; do echo $i; done", "  ⎿  line 13", "     line 14", "     … +12 lines (1m 13s)", "     (ctrl+b to run in background)", notice),
      under("! make", "  ⎿  oops 1", "     (1s)"),
      // (a screen not yet full has blank rows above the box)
      under("! sleep 20", "  ⎿  Running… (13s)", "     (ctrl+b to run in background)", ...Array<string>(20).fill(""), notice),
    ];
    for (const s of running) assert.equal(idleScreen(s), false, s);
    // Done, and a command that Claude runs, whose turn has its own row below: neither keeps a dialog back.
    for (const s of [
      under("! sleep 20", "  ⎿  (Bash completed with no output)", "", "● The command finished.", "", "✻ Churned for 20s · done 1:54 PM"),
      under("● Bash(go test ./...)", "  ⎿  ok (3s)", "     (ctrl+b to run in background)", "", "✽ Unraveling… (34s · ↓ 2.6k tokens)", notice),
      BOX,
    ]) assert.equal(idleScreen(s), true, s);
    let now = 0;
    const r = rig({ term: terminal(RM, RM2), now: () => now });
    await r.ask(req(RM));
    await r.ask(req(RM2, AGENT_B));
    const look = async (ms: number) => { now += ms; await r.broker.lookAtPanes(); };
    await look(1);
    r.term.state.view = running[1]!;
    for (let i = 0; i < 6; i++) await look(5_000);
    assert.equal(r.broker.size, 2, "both still wait");
    r.term.state.view = null;
    r.term.state.queue = [];
    await look(1);
    await look(1_000);
    await look(7_000);
    assert.equal(r.broker.size, 0);
  });

  test("a held request that was never seen is left to its hook", async () => {
    let now = 0;
    const r = rig({ now: () => now });
    await r.ask(req("npm test", {}));
    for (let i = 0; i < 6; i++) { now += 5_000; await r.broker.lookAtPanes(); }
    assert.equal(r.broker.size, 1);
  });

  test("an answer whose prompt waited behind another and never came ends once the normal screen has shown for a while, and is said when the wait was", async () => {
    const r = rig({ term: terminal("npm test", RM) });
    await r.ask(req(RM));
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    r.term.state.queue = [];
    await until(() => r.audited.some((a) => a.event === "terminal_answer"));
    assert.equal(r.audited.find((a) => a.event === "terminal_answer")!.detail.result, "cleared");
    assert.deepEqual(r.prompts(), ["waiting not_on_screen", "not_applied"]);
    assert.deepEqual(r.term.state.pressed, []);
  });

  test("with no dialog before it nothing is concluded: Claude Code may keep it back (a `!` command in the foreground); it is answered once drawn", async () => {
    let now = 0;
    const r = rig({ now: () => now });
    await r.ask(req(RM));
    for (let i = 0; i < 6; i++) { now += 5_000; await r.broker.lookAtPanes(); }
    assert.equal(r.broker.size, 1, "the card stays");
    now = 1;
    r.term.state.view = ["! sleep 20", "  ⎿  Running… (13s)", "     (ctrl+b to run in background)", "", RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on"].join("\n");
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    await sleep(FAST.neverMs * 2);
    assert.deepEqual(r.prompts(), ["waiting not_on_screen"], "the answer still waits");
    r.term.state.view = null;
    r.term.state.queue.push(RM);
    await until(() => r.term.state.pressed.length === 1);
    assert.deepEqual(r.term.state.pressed, [[RM, "1"]]);
  });

});

describe("R7 a workflow agent's dialog, and a call Claude Code denies by itself when nobody answers it", () => {
  // As 2.1.355 titles the dialog of a workflow's agent, with the countdown of a safety check.
  const WF = { agent_id: "a4a76dd0b35d5ffea", agent_type: "workflow-subagent" };
  const wfDialog = (command: string, tail = "") => [
    RULE, ` Bash command · from the "release" workflow${tail}`, " Run shell command", "", DASH, ` │ ${command}`, DASH, "", REASON,
    " ⚠ Claude Code will automatically block this request in 1:57, to avoid holding up an unattended session", "",
    " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " tab to amend · esc to cancel", "",
  ].join("\n");
  const DENIED = "Permission for this command was denied by a built-in Claude Code safety check, not by the user. The check stops removals.";
  const batch = (command: string, response: string = DENIED, extra: Record<string, unknown> = WF) => ({
    session_id: REF, hook_event_name: "PostToolBatch", ...extra,
    tool_calls: [{ tool_name: "Bash", tool_input: { command }, tool_response: response }],
  });

  test("its title is read: a card's answer is the key on it, and the main conversation's request does not match it", () => {
    const wf: PromptRequest = { tool: "Bash", input: { command: RM }, agentType: "workflow-subagent", sub: true };
    assert.deepEqual(readScreen(wfDialog(RM), wf, "allow"), { kind: "match", n: 1, label: "Yes" });
    assert.deepEqual(readScreen(wfDialog(RM, `${" ".repeat(60)}1 of 2`), wf, "deny"), { kind: "match", n: 2, label: "No" });
    assert.deepEqual(readScreen(wfDialog(RM), { ...wf, sub: false }, "allow"), { kind: "unsure", why: "agent" });
  });

  test("answered at the terminal: seen on the screen, then gone, and the card is withdrawn", async () => {
    let t = 0;
    const r = rig({ term: terminal(RM), now: () => t });
    r.term.state.view = wfDialog(RM);
    await r.ask(req(RM, WF));
    await sleep(5);
    await r.broker.lookAtPanes();
    r.term.state.view = BOX;
    await r.broker.lookAtPanes();
    t = 1_100;
    await r.broker.lookAtPanes();
    assert.deepEqual(r.ends(), [[null, "moved_on"]]);
  });

  test("denied by Claude Code: the card ends at once as timed out, not as answered in the terminal", async () => {
    for (const pane of [undefined, "none"] as const) {
      const r = rig(pane ? { pane } : {});
      await r.ask(req(RM, WF));
      r.broker.settled(batch(RM));
      assert.deepEqual(r.ends(), [[null, "timeout"]], String(pane));
      assert.equal(r.broker.size, 0);
      // (a held hook is let go; a released one was before)
      assert.deepEqual(r.replies, [{ v: 1, decision: null, why: pane ? "timeout" : "released" }]);
      assert.equal(r.audited.find((a) => a.event === "approval_withdrawn")!.detail.cause, "auto_denied");
      r.broker.settled(stopOf(WF));
      assert.equal(r.ends().length, 1);
    }
  });

  test("any other batch leaves the request out: a call that ran, a denial by someone, another call, another agent", async () => {
    const r = rig();
    await r.ask(req(RM, WF));
    r.broker.settled(batch(RM, "removed"));
    r.broker.settled(batch(RM, "Permission for this tool use was denied. The user declined it."));
    r.broker.settled(batch(RM, `$ cat log\n${DENIED}`));
    r.broker.settled(batch(RM2));
    r.broker.settled(batch(RM, DENIED, AGENT_B));
    r.broker.settled(batch(RM, DENIED, {}));
    assert.equal(r.broker.size, 1);
    assert.deepEqual(r.ends(), []);
  });

  test("denied while a card's answer waits for its prompt: no key is pressed", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.view = TRANSCRIPT;
    await r.ask(req(RM, WF));
    r.answer("allow");
    await until(() => r.prompts().some((p) => p.startsWith("waiting")));
    r.broker.settled(batch(RM));
    await until(() => r.prompts().includes("not_applied auto_denied"));
    r.term.state.view = null;
    await sleep(20);
    assert.deepEqual(r.term.state.pressed, []);
  });

  test("allowed on the card just before Claude Code denied it: the answer is said not to have taken effect, though no wait was told", async () => {
    for (const [answer, told] of [["allow", ["not_applied auto_denied"]], ["deny", []]] as const) {
      const r = rig({ term: terminal(RM) });
      r.term.state.view = wfDialog(RM);
      await r.ask(req(RM, WF));
      r.answer(answer);
      r.term.state.view = BOX;
      r.broker.settled(batch(RM));
      await until(() => r.audited.some((a) => a.event === "terminal_answer"));
      await sleep(20);
      assert.deepEqual([r.prompts(), r.term.state.pressed], [told, []], answer);
    }
  });

  test("a denial ends no other answer that waits, and its own dialog no longer stands in the way of the same command asked again", async () => {
    const other = rig({ term: terminal(RM) });
    other.term.state.view = TRANSCRIPT;
    await other.ask(req(RM, WF));
    other.answer("allow");
    await until(() => other.prompts().some((p) => p.startsWith("waiting")));
    other.broker.settled(batch(RM2));
    await sleep(20);
    assert.equal(other.prompts().length, 1);
    other.term.state.view = wfDialog(RM);
    await until(() => other.term.state.pressed.length === 1);

    // An answer that could not be told from another's leaves its dialog on the screen, until the denial says that it went.
    const again = rig({ term: terminal(RM) });
    again.term.state.view = wfDialog(RM);
    await again.ask(req(RM, WF));
    await again.ask(req(RM, SHOWN));
    again.answer("allow", 0);
    await until(() => again.prompts().includes("unsure ambiguous"));
    again.broker.settled(result(RM, SHOWN));
    again.broker.settled(batch(RM));
    await again.ask(req(RM, { ...WF, agent_id: "a4a76dd0b35d50000" }));
    again.answer("allow", 2);
    await until(() => again.term.state.pressed.length === 1);
  });

  test("the key went in as Claude Code denied it: the dialog is gone, but the answer is not said to have been pressed for it", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.view = wfDialog(RM);
    await r.ask(req(RM, WF));
    // (the denial comes as the key is sent)
    const { pressed } = r.term.state;
    pressed.push = (key) => { r.term.state.view = BOX; r.broker.settled(batch(RM)); return Array.prototype.push.call(pressed, key); };
    r.answer("allow");
    await until(() => r.prompts().length > 0);
    assert.equal(pressed.length, 1);
    assert.deepEqual(r.prompts(), ["not_applied auto_denied"]);
  });

  test("a request whose hook was held, allowed after Claude Code had denied it: the denial that comes with the end of the batch says so", async () => {
    // (the main conversation's; and one of an agent whose terminal is not known)
    for (const [who, pane] of [[{}, undefined], [{}, "none"], [WF, "none"]] as const) {
      const r = rig(pane ? { pane } : {});
      const told = async (answer: string, ...events: Array<Record<string, unknown>>) => {
        const i = r.cards().length;
        const before = r.prompts().length;
        await r.ask(req(RM, who));
        assert.equal(r.answer(answer, i), true);
        for (const e of events) r.broker.settled(e);
        await sleep(10);
        return r.emitted.filter((e) => e.type === "terminal_prompt").slice(before).map((e) => {
          assert.equal(e.data.actionId, r.cards()[i]!.data.actionId);
          return `${e.data.answer} ${e.data.result} ${e.data.why}`;
        });
      };
      const denied = batch(RM, DENIED, who);
      assert.deepEqual(await told("allow", denied), ["allow not_applied auto_denied"]);
      assert.deepEqual(await told("allow", denied, denied), ["allow not_applied auto_denied"], "said once");
      assert.deepEqual(await told("allow", batch(RM2, DENIED, who), batch(RM, DENIED, AGENT_B)), [], "another call's, another agent's");
      r.broker.settled(denied);
      assert.deepEqual(await told("deny", denied), [], "denied either way");
      assert.deepEqual(await told("allow", result(RM, who), denied), [], "it ran");
      assert.deepEqual(await told("allow", { ...result(RM, who), hook_event_name: "PostToolUseFailure" }, denied), [], "it ran and failed");
      const over = "agent_id" in who ? stopOf(who) : { session_id: REF, hook_event_name: "Stop" };
      assert.deepEqual(await told("allow", over, denied), [], "its agent's turn is over");
      assert.deepEqual(await told("allow", { session_id: REF, hook_event_name: "SessionEnd" }, denied), [], "the conversation is over");
    }
  });

  test("allowed on a card whose dialog had gone with nothing said: the denial that comes later says that the answer did nothing", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.view = wfDialog(RM);
    await r.ask(req(RM, WF));
    await sleep(5);
    await r.broker.lookAtPanes();
    r.term.state.view = BOX;
    r.answer("allow");
    await until(() => r.audited.some((a) => a.event === "terminal_answer"));
    await sleep(20);
    assert.deepEqual([r.prompts(), r.term.state.pressed], [[], []]);
    r.broker.settled(batch(RM));
    assert.deepEqual(r.prompts(), ["not_applied auto_denied"]);
  });

  test("one denial ends one request: the same command asked twice by the same agent keeps its other card", async () => {
    const r = rig();
    await r.ask(req(RM, WF));
    await r.ask(req(RM, WF));
    r.broker.settled(batch(RM));
    assert.equal(r.broker.size, 1);
    assert.deepEqual(r.emitted.filter((e) => e.type === "permission_resolved").map((e) => e.data.actionId), [r.cards()[0]!.data.actionId]);
    r.broker.settled(batch(RM));
    assert.equal(r.broker.size, 0);
    // Both in one batch: both end.
    await r.ask(req(RM, WF));
    await r.ask(req(RM, WF));
    const both = batch(RM);
    both.tool_calls.push({ ...both.tool_calls[0]! });
    r.broker.settled(both);
    assert.equal(r.broker.size, 0);
  });

  test("the same command asked twice, the first allowed: the denial is the first one's, whether its key still waits or its hook was held", async () => {
    let t = 0;
    for (const [who, waits] of [[WF, true], [{}, false]] as const) {
      const r = rig({ term: terminal(RM), now: () => ++t });
      r.term.state.view = TRANSCRIPT;
      await r.ask(req(RM, who));
      await r.ask(req(RM, who));
      r.answer("allow", 0);
      if (waits) await until(() => r.prompts().some((p) => p.startsWith("waiting")));
      r.broker.settled(batch(RM, DENIED, who));
      await until(() => r.prompts().includes("not_applied auto_denied"));
      assert.equal(r.emitted.filter((e) => e.type === "terminal_prompt").at(-1)!.data.actionId, r.cards()[0]!.data.actionId);
      assert.equal(r.broker.size, 1, "the second card stays");
      // Its dialog comes up: the first answer is not pressed on it.
      r.term.state.view = null;
      r.term.state.queue.push(RM);
      await sleep(20);
      assert.deepEqual(r.term.state.pressed, []);
      r.broker.settled(batch(RM, DENIED, who));
      assert.equal(r.broker.size, 0);
    }
  });

  test("the same command asked twice, the first allowed on its card and run: its result is the first one's, and the denial after it the second one's", async () => {
    let t = 0;
    for (const who of [WF, {}]) {
      const r = rig({ now: () => ++t });
      await r.ask(req(RM, who));
      r.answer("allow", 0);
      await r.ask(req(RM, who));
      await sleep(10);
      r.broker.settled(result(RM, who));
      assert.equal(r.broker.size, 1, "the second card stays");
      const before = r.prompts().length;
      r.broker.settled(batch(RM, DENIED, who));
      await sleep(10);
      assert.deepEqual([r.broker.size, r.ends().at(-1)], [0, [null, "timeout"]]);
      assert.equal(r.prompts().slice(before).filter((p) => p.includes("auto_denied")).length, 0, "the first ran");
    }
  });

  test("through the real hook program: a batch with such a denial ends the card, one without sends nothing", async () => {
    const state = tmpdir("cc-batch-");
    const r = rig();
    const seen: Array<Record<string, unknown>> = [];
    const settled = r.broker.settled.bind(r.broker);
    r.broker.settled = (raw, from) => { seen.push(raw); settled(raw, from); };
    const close = await serveApprovals(state, r.broker, () => "/cfg", () => {});
    const run = async (event: Record<string, unknown>) => {
      const child = spawn(process.execPath, ["--import", "tsx", HOOK, "settled", "--dir", "/cfg", "--socket", approvalSocketFile(state), "--managed-by", "claw-connector"], {
        env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1", CLAW_APPROVAL_HOOKS: "" }, stdio: ["pipe", "ignore", "pipe"],
      });
      child.stdin.end(JSON.stringify(event));
      assert.equal(await new Promise((res) => child.on("exit", res)), 0);
      await sleep(50);
    };
    try {
      await r.ask(req(RM, WF));
      await run(batch(RM, "removed"));
      assert.deepEqual(seen, []);
      const both = batch(RM);
      both.tool_calls.unshift({ tool_name: "Bash", tool_input: { command: "cat big.log" }, tool_response: "x".repeat(3000) });
      await run(both);
      assert.deepEqual((seen.at(0)!["tool_calls"] as Array<{ tool_input: unknown }>).map((c) => c.tool_input), [{ command: RM }]);
      assert.deepEqual(r.ends(), [[null, "timeout"]]);
    } finally { await close(); }
  });
});

describe("R10 which subagent's request is released", () => {
  const sugg = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" }];
  const options = (r: ReturnType<typeof rig>, i = 0) => (r.cards()[i]!.data.options as Array<{ optionId: string }>).map((o) => o.optionId);
  const held = (r: ReturnType<typeof rig>) => r.audited.filter((a) => a.event === "approval_held").map((a) => a.detail.why);

  test("one not known to be the Agent tool's is held like the main conversation's: every option, no terminal_asks, answered by its hook", async () => {
    for (const [what, extra] of [
      ["a workflow agent", SHOWN],
      ["no transcript named", { ...AGENT, transcript_path: undefined }],
      ["an id that is no file name", { agent_id: "../x", agent_type: "general-purpose" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = rig();
      await r.ask(req("npm test", { ...extra, permission_suggestions: sugg }));
      assert.deepEqual(options(r), ["allow", "allow-session", "deny", "deny-stop"], what);
      assert.equal("terminal_asks" in r.cards()[0]!.data, false, what);
      assert.equal(r.replies.length, 0, what);
      assert.deepEqual(held(r), [], what);
      r.answer("allow");
      assert.deepEqual(r.replies[0]!.decision, { behavior: "allow" }, what);
    }
  });

  test("an Agent tool subagent's that is held says why in the audit log", async () => {
    for (const [why, o, raw, size] of [
      ["tool", {}, req("/work/proj/a.txt", AGENT, "Write"), "200 50"],
      ["setting", { pane: "none" }, req("npm test"), "200 50"],
      ["no_pane", { pane: "fails" }, req("npm test"), "200 50"],
      ["pane_too_small", {}, req("npm test"), "80 18"],
    ] as Array<[string, RigOptions, Record<string, unknown>, string]>) {
      const r = rig(o);
      r.term.state.size = size;
      await r.ask(raw);
      assert.deepEqual(held(r), [why]);
      assert.equal(r.cards()[0]!.data.terminal_asks, "after_answer", why);
    }
  });

  test("a workflow agent's is not released though its pane could show the dialog", async () => {
    const r = rig();
    await r.ask(req("npm test", SHOWN));
    assert.deepEqual(r.replies, []);
    assert.equal(r.audited.some((a) => a.event === "approval_released"), false);
  });

  test("the same command of a second one is held: it has no dialog, so it stands in the way of nothing and no key answers it", async () => {
    const r = rig({ term: terminal(RM) });
    await r.ask(req(RM, AGENT));
    await r.ask(req(RM, AGENT_B));
    assert.deepEqual(held(r), ["same_command"]);
    assert.equal(r.cards()[1]!.data.terminal_asks, "after_answer");
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "released" }]);
    // The first's card is answered with a key on its dialog: the held one's does not read as a twin of it.
    r.answer("deny", 0);
    await until(() => r.prompts().includes("answered"));
    assert.deepEqual(r.term.state.pressed, [[RM, "2"]]);
    // The held one's card goes to its hook, and nothing is typed on whatever the screen shows.
    r.term.state.queue.push(RM);
    r.answer("allow", 1);
    assert.deepEqual(r.replies.at(-1)!.decision, { behavior: "allow" });
    await sleep(30);
    assert.equal(r.term.state.pressed.length, 1);
    assert.equal(r.prompts().length, 1);
  });

  test("a held one is not withdrawn for what the screen shows: its dialog was never there", async () => {
    let t = 0;
    const r = rig({ term: terminal(RM), now: () => t });
    await r.ask(req(RM, AGENT));
    await r.ask(req(RM, AGENT_B));
    await sleep(5);
    await r.broker.lookAtPanes();
    r.term.state.queue.shift();
    await r.broker.lookAtPanes();
    t = 1_100;
    await r.broker.lookAtPanes();
    assert.equal(r.ends().length, 1);
    assert.equal(r.broker.size, 1);
  });

  test("another command, or the same one once the first is over, is released", async () => {
    const r = rig();
    await r.ask(req(RM, AGENT));
    await r.ask(req(RM2, AGENT_B));
    assert.equal(r.replies.length, 2);
    r.broker.settled(result(RM));
    await r.ask(req(RM, AGENT));
    assert.equal(r.replies.length, 3);
  });
});

describe("R11 a call's result in the agent's transcript ends the request", () => {
  const DENIED = "Permission for this command was denied by a built-in Claude Code safety check, not by the user.";
  const use = (id: string, command: string, at = Date.now()) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
  const over = (id: string, content: unknown = "done", failed = false, at = Date.now()) => JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: id, content, ...(failed ? { is_error: true } : {}) }] } });

  /** A config directory with one conversation, its workflow agent's record and the main one; `ask` asks as that configuration. */
  function conversation(o: RigOptions = {}) {
    const r = rig(o);
    const config = tmpdir("cc-cfg-");
    const project = path.join(config, "projects", "p");
    const run = path.join(project, REF, "subagents", "workflows", "wf_1");
    fs.mkdirSync(run, { recursive: true });
    const main = path.join(project, `${REF}.jsonl`);
    const files = { main, agent: path.join(run, `agent-${SHOWN.agent_id}.jsonl`) };
    const add = (file: string, ...lines: string[]) => fs.appendFileSync(file, lines.map((l) => `${l}\n`).join(""));
    const ask = (command: string, who: Record<string, unknown> = SHOWN) => r.broker.ask(req(command, { ...who, transcript_path: main }), config, (x) => r.replies.push(x), "claude", 4242);
    return { ...r, ask, add, files, config };
  }
  const look = (c: ReturnType<typeof conversation>) => c.broker.lookAtTranscripts();

  test("denied by Claude Code, run, or failed: timed out, answered in the terminal, or no longer waiting; the hook is let go", async () => {
    for (const [content, failed, by] of [[DENIED, true, "timeout"], [[{ type: "text", text: DENIED }], true, "timeout"], ["removed", false, "terminal"], ["The user doesn't want to proceed", true, "moved_on"]] as const) {
      for (const [who, file] of [[SHOWN, "agent"], [{}, "main"]] as const) {
        const c = conversation();
        c.add(c.files[file], use("t1", RM));
        await c.ask(RM, who);
        await look(c);
        assert.deepEqual(c.ends(), [], "still open");
        c.add(c.files[file], over("t1", content, failed));
        await look(c);
        assert.deepEqual(c.ends(), [[null, by]]);
        assert.deepEqual(c.replies, [{ v: 1, decision: null, why: by }]);
      }
    }
  });

  test("a line still being written is waited for", async () => {
    const c = conversation();
    c.add(c.files.agent, use("t1", RM));
    await c.ask(RM);
    const line = over("t1");
    fs.appendFileSync(c.files.agent, line.slice(0, 40));
    await look(c);
    fs.appendFileSync(c.files.agent, `${line.slice(40)}\n`);
    await look(c);
    assert.deepEqual(c.ends(), [[null, "terminal"]]);
  });

  test("an earlier call of the same command, over before this one asked, is not this one's", async () => {
    const c = conversation();
    const before = Date.now() - 60_000;
    c.add(c.files.agent, use("t0", RM, before), over("t0", "removed", false, before), use("t1", RM));
    await c.ask(RM);
    await look(c);
    assert.deepEqual(c.ends(), []);
    // Nor is a call of another command, or one written long after this one asked.
    c.add(c.files.agent, use("t2", RM2), over("t2"), use("t3", RM, Date.now() + 60_000), over("t3"));
    await look(c);
    assert.deepEqual(c.ends(), []);
    c.add(c.files.agent, over("t1"));
    await look(c);
    assert.deepEqual(c.ends(), [[null, "terminal"]]);
  });

  test("a call written long after this one asked is not this one's, also when its own is not in the record", async () => {
    const c = conversation();
    await c.ask(RM);
    c.add(c.files.agent, use("t3", RM, Date.now() + 60_000), over("t3"));
    await look(c);
    assert.deepEqual(c.ends(), []);
  });

  test("the same command asked twice: each result ends the request of its own call, in the order asked", async () => {
    const c = conversation();
    c.add(c.files.agent, use("t1", RM), use("t2", RM));
    await c.ask(RM);
    await c.ask(RM);
    c.add(c.files.agent, over("t2", DENIED, true));
    await look(c);
    assert.deepEqual(c.emitted.filter((e) => e.type === "permission_resolved").map((e) => e.data.actionId), [c.cards()[1]!.data.actionId]);
    // The events that say it again, later, end nothing more.
    c.broker.settled({ session_id: REF, hook_event_name: "PostToolBatch", ...SHOWN, tool_calls: [{ tool_name: "Bash", tool_input: { command: RM }, tool_use_id: "t2", tool_response: DENIED }] });
    c.broker.settled({ ...result(RM, SHOWN), tool_use_id: "t2" });
    assert.equal(c.broker.size, 1);
  });

  test("a result the hook's event said first is not taken for the other request's", async () => {
    const c = conversation();
    c.add(c.files.agent, use("t1", RM), use("t2", RM));
    await c.ask(RM);
    await c.ask(RM);
    // (the second call ran first: the event ends the request asked first, and the other is then the first call's)
    c.broker.settled({ ...result(RM, SHOWN), tool_use_id: "t2" });
    c.add(c.files.agent, over("t2"));
    await look(c);
    assert.equal(c.broker.size, 1);
    c.add(c.files.agent, over("t1"));
    await look(c);
    assert.equal(c.broker.size, 0);
  });

  test("allowed on the card and then denied by Claude Code: said at once that the answer did not take effect", async () => {
    const c = conversation();
    c.add(c.files.agent, use("t1", RM));
    await c.ask(RM);
    c.answer("allow");
    c.add(c.files.agent, over("t1", DENIED, true));
    await look(c);
    assert.deepEqual(c.prompts(), ["not_applied auto_denied"]);
    c.broker.settled({ session_id: REF, hook_event_name: "PostToolBatch", ...SHOWN, tool_calls: [{ tool_name: "Bash", tool_input: { command: RM }, tool_use_id: "t1", tool_response: DENIED }] });
    assert.equal(c.prompts().length, 1, "once");
  });

  test("no record, one that is not a file, or one outside the config directory: nothing is concluded", async () => {
    for (const what of ["none", "directory", "outside"]) {
      const c = conversation();
      if (what === "directory") fs.mkdirSync(c.files.agent);
      if (what === "outside") {
        const elsewhere = path.join(tmpdir("cc-else-"), "a.jsonl");
        c.add(elsewhere, use("t1", RM), over("t1"));
        fs.symlinkSync(elsewhere, c.files.agent);
      }
      await c.ask(RM);
      await look(c);
      assert.deepEqual(c.ends(), [], what);
      assert.equal(c.broker.size, 1, what);
    }
  });

  test("read by itself while a request is open", async () => {
    const c = conversation();
    (c.deps as { transcriptMs?: number }).transcriptMs = 5;
    c.add(c.files.agent, use("t1", RM));
    await c.ask(RM);
    c.add(c.files.agent, over("t1"));
    await until(() => c.ends().length === 1);
  });

  /** As `over`, with what Claude Code puts on a result that is the person's refusal. */
  const refused = (id: string, at = Date.now()) => JSON.stringify({ ...JSON.parse(over(id, "Permission for this tool use was denied. The user declined it.", true, at)), toolDenialKind: "user-rejected" });
  const notApplied = (c: ReturnType<typeof conversation>) => c.emitted.filter((e) => e.type === "terminal_prompt").map((e) => e.data);
  const agentRecord = (c: ReturnType<typeof conversation>, id: string) => {
    const subagents = path.join(path.dirname(c.files.main), REF, "subagents");
    fs.writeFileSync(path.join(subagents, `agent-${id}.meta.json`), "{}");
    return path.join(subagents, `agent-${id}.jsonl`);
  };

  test("refused at the terminal and then allowed on the card: said at once that the answer did not take effect", async () => {
    for (const [who, file] of [[SHOWN, "agent"], [{}, "main"]] as const) {
      const c = conversation();
      c.add(c.files[file], use("t1", RM));
      await c.ask(RM, who);
      c.add(c.files[file], refused("t1"));
      await sleep(5);
      c.answer("allow");
      await until(() => notApplied(c).length > 0);
      assert.deepEqual(notApplied(c), [{ actionId: c.cards()[0]!.data.actionId, answer: "allow", result: "not_applied" }]);
    }
  });

  test("so for a released request, whose refusal the key job cannot tell from any other end", async () => {
    const c = conversation({ term: terminal(RM) });
    const record = agentRecord(c, AGENT.agent_id);
    c.add(record, use("t1", RM));
    await c.ask(RM, AGENT);
    c.term.state.queue = [];
    c.add(record, refused("t1"));
    await sleep(5);
    c.answer("allow");
    await until(() => notApplied(c).length > 0);
    await sleep(30);
    assert.deepEqual(notApplied(c), [{ actionId: c.cards()[0]!.data.actionId, answer: "allow", result: "not_applied" }]);
    assert.deepEqual(c.term.state.pressed, []);
  });

  test("not said for a command that failed by itself, one stopped after it was allowed, or a deny", async () => {
    // (`at`: after the request and before the tap)
    for (const [option, line] of [
      ["allow", (at) => over("t1", "Exit code 3", true, at)],
      ["allow", () => refused("t1", Date.now() + 1_000)],
      ["deny", (at) => refused("t1", at)],
    ] as Array<[string, (at: number) => string]>) {
      const c = conversation();
      c.add(c.files.agent, use("t1", RM));
      await c.ask(RM);
      const at = Date.now();
      await sleep(5);
      c.answer(option);
      c.add(c.files.agent, line(at));
      await look(c);
      await look(c);
      assert.deepEqual(notApplied(c), [], option);
    }
  });

  test("an old call left with no result is not taken for the request's", async () => {
    for (const ago of [2 * 60 * 60_000, 10 * 60_000]) {
      const c = conversation();
      c.add(c.files.agent, use("t0", RM, Date.now() - ago), use("t1", RM));
      await c.ask(RM);
      c.add(c.files.agent, over("t1"));
      await look(c);
      assert.deepEqual(c.ends(), [[null, "terminal"]], String(ago));
    }
    // Nor when it is the only one there and very old.
    const c = conversation();
    c.add(c.files.agent, use("t0", RM, Date.now() - 2 * 60 * 60_000));
    await c.ask(RM);
    c.add(c.files.agent, over("t0"));
    await look(c);
    assert.deepEqual(c.ends(), []);
  });

  test("a result in the record takes the dropped request of its call off the pane", async () => {
    const c = conversation({ term: terminal(RM) });
    c.term.state.mode = "1";
    c.add(c.files.agent, use("t1", RM));
    await c.ask(RM);
    c.answer("allow");
    await until(() => c.prompts().length === 1);
    await sleep(10);
    c.add(c.files.agent, over("t1"));
    await look(c);
    c.term.state.mode = "0";
    agentRecord(c, AGENT.agent_id);
    await c.ask(RM, AGENT);
    assert.deepEqual(c.replies.at(-1), { v: 1, decision: null, why: "released" });
  });
});

describe("R12 the transcript reader starts again from the end", () => {
  const line = (id: string) => `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }] } })}\n`;
  const reader = () => {
    const dir = tmpdir("cc-read-");
    const file = path.join(dir, "a.jsonl");
    const t = new TranscriptCalls();
    return { file, t, read: async () => { await t.read(file, dir); return t.uses.map((u) => u.id); } };
  };

  test("a file that got shorter is read again", async () => {
    const r = reader();
    fs.writeFileSync(r.file, line("a") + line("b"));
    assert.deepEqual(await r.read(), ["a", "b"]);
    fs.writeFileSync(r.file, line("c"));
    assert.deepEqual(await r.read(), ["a", "b", "c"]);
  });

  test("of a file that grew by more than one look reads, only the end is read", async () => {
    const r = reader();
    fs.writeFileSync(r.file, line("a"));
    assert.deepEqual(await r.read(), ["a"]);
    fs.appendFileSync(r.file, `${line("skipped")}${"x".repeat(TRANSCRIPT_READ_MAX)}\n${line("b")}`);
    assert.deepEqual(await r.read(), ["a", "b"]);
  });
});

describe("R13 which requests stand in the way of releasing one", () => {
  const whyHeld = (r: ReturnType<typeof rig>) => r.audited.filter((a) => a.event === "approval_held").map((a) => a.detail.why);

  test("a held Agent tool request, which has no dialog, does not", async () => {
    const r = rig();
    r.term.state.size = "80 18";
    await r.ask(req(RM, AGENT));
    r.term.state.size = "200 50";
    await r.ask(req(RM, AGENT_B));
    assert.deepEqual(whyHeld(r), ["pane_too_small"]);
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "released" }]);
  });

  test("a workflow agent's still waiting for its Claw session does", async () => {
    const r = rig();
    let open!: () => void;
    const gate = new Promise<void>((res) => { open = res; });
    const openSession = r.deps.openSession;
    let first = true;
    r.deps.openSession = async (p) => { if (first) { first = false; await gate; } return openSession(p); };
    const waiting = r.ask(req(RM, SHOWN));
    await r.ask(req(RM, AGENT));
    assert.deepEqual(whyHeld(r), ["same_command"]);
    open();
    await waiting;
  });

  test("another Agent tool request still waiting for its session does not: the first to get one is released", async () => {
    const r = rig();
    await Promise.all([r.ask(req(RM, AGENT)), r.ask(req(RM, AGENT_B))]);
    assert.deepEqual(r.cards().map((c) => c.data.terminal_asks), [undefined, "after_answer"]);
    assert.deepEqual(whyHeld(r), ["same_command"]);
  });
});

describe("R14 an ambiguous screen", () => {
  test("is said for the main conversation's answer", async () => {
    const r = rig({ term: terminal(RM) });
    r.term.state.view = mainDialog(RM);
    await r.ask(req(RM, {}));
    await r.ask(req(RM, {}));
    r.answer("allow");
    await until(() => r.prompts().length === 1);
    assert.deepEqual(r.prompts(), ["unsure ambiguous"]);
  });
});
