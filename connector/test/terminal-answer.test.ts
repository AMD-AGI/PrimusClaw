// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Answering the permission prompt that is still on a terminal's screen when its card is answered on the phone (terminal-answer.ts,
 * approvals.ts `answerScreen`):
 *
 *   A1  what a screen shows is matched to the pending request: a Bash prompt of the main conversation, a subagent's, the safety check bypass
 *       mode keeps, a command the pane wrapped; a prompt for another command, another agent, a command cut short or with other text is not
 *   A2  the answerer reads the pane and presses the one key of the option the person chose (a digit, found on the screen), once, and reads
 *       the screen again: the prompt gone is `answered`, still there is `still_showing`; a mismatch, a doubt, a screen that changes between
 *       the two reads, a pane or a screen that cannot be read send nothing; every key send is audited, with no command text
 *   A3  the broker calls it for a card answered on the phone (Bash only, a hook that named its process, the setting on) and tells the
 *       session what became of it only when there is news
 *   A4  through a real tmux pane, the connector and the hook program: the card is answered, the key arrives at the pane

 *   A5  the owner's switch: on unless `terminal_answer = false` at the top of the file, only a boolean *
 * The screens are the shapes Claude Code draws a permission prompt in (terminal-input.ts: measured on 2.1.325 for the title, the
 * command between dashed rules and the reason; the subagent's title as the connector read it from a real subagent prompt: `Bash command ·
 * from the general-purpose agent`), as `capture-pane -p -J` prints them.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { ApprovalBroker, approvalSocketFile, type BrokerDeps, type ConnectorReply } from "../src/approvals.js";
import { ConfigError, parseConfig } from "../src/config.js";
import {
  ANSWER_TIMING, optionFor, parsePrompt, promptIs, readScreen, ScreenAnswerer, type AnswerJob, type AnswerResult, type PromptRequest,
} from "../src/terminal-answer.js";
import { tmuxRunner, type PaneRef, type TmuxRunner } from "../src/terminal-input.js";
import { tmpdir } from "./support/tmp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, "..", "src", "approval-hook.ts");
const REF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RULE = "─".repeat(70);
const DASH = "╌".repeat(70);

/** A permission prompt on a screen, as Claude Code draws one in place of the input box. */
function prompt(o: { title?: string; body: string[]; options?: string[]; above?: string[]; reason?: string }): string {
  return [
    ...(o.above ?? ["● I'll run that now.", ""]),
    RULE,
    ` ${o.title ?? "Bash command"}`,
    ...o.body,
    ...(o.reason ? [` │ ${o.reason}`] : []),
    "",
    " Do you want to proceed?",
    ...(o.options ?? ["1. Yes", "2. No"]).map((l, i) => (i === 0 ? ` ❯ ${l}` : `   ${l}`)),
    "",
    " Esc to cancel · Tab to amend",
    "",
  ].join("\n");
}
const THREE = ["1. Yes", "2. Yes, and don't ask again for npm test commands in /work/proj", "3. No"];
/** The prompt for `npm test`, the main conversation's, with its description under the command. */
const NPM_TEST = prompt({ body: ["", "   npm test", "   Run the unit tests", ""], options: THREE });
/** The safety check bypass mode keeps: the command between dashed rules, the reason after a box character. */
const RM = 'rm -rf "$(cat /tmp/testdir)" /tmp/tmp.woNOpMrw7X';
const SAFETY = prompt({ body: ["", ` Remove the scratch folders`, DASH, ` ${RM}`, DASH], reason: "Dangerous rm operation on statically-unresolvable target: command substitution output" });
const SUB_RM = prompt({ title: "Bash command · from the general-purpose agent", body: ["", ` Remove the scratch folders`, DASH, ` ${RM}`, DASH], reason: "Dangerous rm operation on statically-unresolvable target: command substitution output" });
const IDLE = ["● Done.", "", RULE, "❯ ", RULE, "  ⏸ manual mode on (shift+tab to cycle)", ""].join("\n");

const main = (command: string, extra: Partial<PromptRequest> = {}): PromptRequest => ({ tool: "Bash", input: { command }, agentType: null, sub: false, ...extra });
const sub = (command: string, agentType: string | null = "general-purpose"): PromptRequest => ({ tool: "Bash", input: { command }, agentType, sub: true });

describe("A1 what a screen shows is matched to the pending request", () => {
  test("a Bash prompt of the main conversation: the key of Yes, or of the option that starts with No", () => {
    assert.deepEqual(readScreen(NPM_TEST, main("npm test", { input: { command: "npm test", description: "Run the unit tests" } }), "allow"), { kind: "match", n: 1, label: "Yes" });
    assert.deepEqual(readScreen(NPM_TEST, main("npm test", { input: { command: "npm test", description: "Run the unit tests" } }), "deny"), { kind: "match", n: 3, label: "No" });
    // The same prompt with two options: No is the second.
    assert.deepEqual(readScreen(prompt({ body: ["", "   npm test", ""] }), main("npm test"), "deny"), { kind: "match", n: 2, label: "No" });
  });

  test("the safety check bypass mode keeps, its command between dashed rules and its reason left out", () => {
    assert.deepEqual(readScreen(SAFETY, main(RM, { input: { command: RM, description: "Remove the scratch folders" } }), "allow"), { kind: "match", n: 1, label: "Yes" });
    const p = parsePrompt(SAFETY)!;
    assert.equal(p.title, "Bash command");
    assert.ok(!p.body.join("\n").includes("Dangerous"));
  });

  test("a subagent's prompt names its agent in the title: only a subagent's request is its prompt, first that of the type it names", () => {
    const req = { command: RM, description: "Remove the scratch folders" };
    assert.deepEqual(readScreen(SUB_RM, { ...sub(RM), input: req }, "allow"), { kind: "match", n: 1, label: "Yes" });
    // The main conversation's request for the same command is not that prompt; neither is another type's while the one the title names is there.
    assert.deepEqual(readScreen(SUB_RM, { ...main(RM), input: req }, "allow"), { kind: "unsure", why: "agent" });
    assert.deepEqual(readScreen(SUB_RM, { ...sub(RM, "Explore"), input: req }, "allow", [{ ...sub(RM), input: req }]), { kind: "other" });
    assert.deepEqual(readScreen(SAFETY, { ...sub(RM), input: req }, "allow"), { kind: "unsure", why: "agent" });
    // A subagent whose type the hook did not name matches any subagent's prompt.
    assert.deepEqual(readScreen(SUB_RM, { ...sub(RM, null), input: req }, "allow"), { kind: "match", n: 1, label: "Yes" });
  });

  test("a command the pane wrapped over several rows is read whole, however the rows were cut", () => {
    const long = "find /home/me/projects -name '*.log' -mtime +30 -not -path '*/node_modules/*' -exec rm -f {} + && echo cleaned-up-everything-now";
    const rows = ["find /home/me/projects -name '*.log' -mtime +30 -not -path", "   '*/node_modules/*' -exec rm -f {} + && echo cleaned-up-every", "   thing-now"];
    assert.deepEqual(readScreen(prompt({ body: ["", ...rows.map((r) => `   ${r}`), ""] }), main(long), "allow"), { kind: "match", n: 1, label: "Yes" });
  });

  test("another command's prompt is nobody's doubt; the same command twice, text of its own, a command cut short or no Yes are", () => {
    assert.deepEqual(readScreen(NPM_TEST, main("git status"), "allow"), { kind: "unrelated" });
    // another pending request's prompt
    assert.deepEqual(readScreen(NPM_TEST, main("git status"), "allow", [main("npm test", { input: { command: "npm test", description: "Run the unit tests" } })]), { kind: "other" });
    // the same prompt for two pending requests
    assert.deepEqual(readScreen(prompt({ body: ["", "   npm test", ""] }), main("npm test"), "allow", [main("npm test")]), { kind: "unsure", why: "ambiguous" });
    // text the request does not account for (a note the screen adds)
    assert.deepEqual(readScreen(prompt({ body: ["", "   npm test", "   Runs outside the sandbox", ""] }), main("npm test"), "allow"), { kind: "unsure", why: "other_text" });
    // the command shown cut short
    assert.deepEqual(readScreen(prompt({ body: ["", "   find /home/me/projects -name '*.log' -mtime +30 …", ""] }), main("find /home/me/projects -name '*.log' -mtime +30 -delete"), "allow"), { kind: "unsure", why: "command" });
    // no option that is exactly Yes
    assert.deepEqual(readScreen(prompt({ body: ["", "   npm test", ""], options: ["1. Allow once", "2. No"] }), main("npm test"), "allow"), { kind: "unsure", why: "option" });
    assert.deepEqual(readScreen(prompt({ body: ["", "   npm test", ""], options: ["1. Yes", "2. Yes, always", "3. Nope", "4. No, tell Claude", "5. No"] }), main("npm test"), "deny"), { kind: "unsure", why: "option" });
  });

  test("only a Bash command is matched; no prompt is none, another dialog is nobody's doubt", () => {
    assert.equal(promptIs(parsePrompt(NPM_TEST)!, { tool: "Write", input: { file_path: "/work/a.txt" }, agentType: null, sub: false }).ok, false);
    assert.deepEqual(readScreen(IDLE, main("npm test"), "allow"), { kind: "none" });
    const picker = [RULE, " Select model", " ❯ 1. Default", "   2. Opus", "", " Enter to confirm · Esc to cancel", ""].join("\n");
    assert.deepEqual(readScreen(picker, main("npm test"), "allow"), { kind: "unrelated" });
    // A dialog of a shape this module does not read: nobody's doubt, unless it shows this request's command where a dialog is drawn.
    const odd = [RULE, " Bash command", "   npm test", "", " Allow this command?  [y/n]", " Esc to cancel", ""].join("\n");
    assert.deepEqual(readScreen(odd, main("npm test"), "allow"), { kind: "unsure", why: "unrecognised_prompt" });
    assert.deepEqual(readScreen(odd, main("git status"), "allow"), { kind: "unrelated" });
    assert.deepEqual(readScreen(`● Bash(npm test)\n${"  ...\n".repeat(30)}${picker}`, main("npm test"), "allow"), { kind: "unrelated" }, "the command in the conversation far above is not the dialog's");
    // A prompt printed in the conversation above the input box is not a prompt on the screen.
    assert.deepEqual(readScreen(`${NPM_TEST}\n${IDLE}`, main("npm test"), "allow"), { kind: "none" });
  });

  test("the option is found by its words on the screen; a number beyond one key is not pressed", () => {
    const p = parsePrompt(NPM_TEST)!;
    assert.deepEqual(optionFor(p, "allow"), { n: 1, label: "Yes" });
    assert.deepEqual(optionFor(p, "deny"), { n: 3, label: "No" });
    const wide = { ...p, options: Array.from({ length: 11 }, (_, i) => ({ n: i + 1, label: i === 10 ? "No" : `Maybe ${i}` })) };
    assert.equal(optionFor(wide, "deny"), null);
  });
});

/** The one command that sends a key: only to a pane that is then in no tmux mode. */
const keyTo = (hex: string) => ["if-shell", "-F", "-t", "%7", "#{pane_in_mode}", "display-message -p claw-key-not-sent", `send-keys -t %7 -H ${hex}`];

/** A tmux stand-in that serves a scripted screen at every capture and records every command. */
function fakeTmux(screens: Array<string | Error>, mode = "0") {
  const calls: string[][] = [];
  let at = 0;
  const tmux: TmuxRunner = {
    async run(args) {
      calls.push(args);
      if (args.includes("capture-pane")) {
        const s = screens[Math.min(at++, screens.length - 1)]!;
        if (s instanceof Error) throw s;
        // (the last look before a key asks for the pane's mode in the same command)
        return args[0] === "display-message" ? `${mode}\n${s}` : s;
      }
      if (args[0] === "send-keys" && screens.length === 0) throw new Error("no server");
      return "";
    },
  };
  return { tmux, calls, sent: () => calls.filter((c) => c[0] === "if-shell"), reads: () => calls.filter((c) => c.includes("capture-pane")).length };
}
const PANE: PaneRef = { socket: "/tmp/tmux-1000/default", pane: "%7", pid: 4242, procStart: null };
const NOW0 = { settleMs: 0, stableMs: 0, afterMs: 0 };

function answerer() {
  const audited: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const a = new ScreenAnswerer({ audit: (event, detail) => audited.push({ event, detail }), timing: NOW0, sleep: async () => {} });
  return { a, audited };
}
const job = (screens: ReturnType<typeof fakeTmux>, o: Partial<AnswerJob> = {}): AnswerJob => ({
  requestId: "req-1", actionId: "act-1", req: main("npm test", { input: { command: "npm test", description: "Run the unit tests" } }), answer: "allow", others: () => [], changed: () => false,
  pane: Promise.resolve({ ok: true, pane: PANE, tmux: screens.tmux }), ...o,
});

describe("A2 the answerer presses the one key, once, and reads the screen again", () => {
  test("a pane in copy mode gets no key, which tmux would take: the doubt is said", async () => {
    const t = fakeTmux([NPM_TEST], "1");
    assert.deepEqual(await answerer().a.answer(job(t)), { result: "unsure", why: "copy_mode" });
    assert.deepEqual(t.sent(), []);
  });

  test("allow: the key of Yes, as one byte to the pane; the prompt gone is answered; both steps audited, no command text", async () => {
    const t = fakeTmux([NPM_TEST, NPM_TEST, NPM_TEST, IDLE]);
    const { a, audited } = answerer();
    const r = await a.answer(job(t));
    assert.deepEqual(r, { result: "answered", label: "Yes" });
    assert.deepEqual(t.sent(), [keyTo("31")]);
    assert.deepEqual(audited.map((x) => x.event), ["terminal_answer_send", "terminal_answer"]);
    assert.deepEqual(audited[0]!.detail, { request: "req-1", action_id: "act-1", answer: "allow", option: "Yes", key: "1", pane: "%7", send: audited[0]!.detail.send });
    assert.deepEqual({ ...audited[1]!.detail }, { request: "req-1", action_id: "act-1", answer: "allow", result: "answered" });
    assert.ok(!JSON.stringify(audited).includes("npm test"), "no command text in the audit");
  });

  test("deny: the key of the option that starts with No", async () => {
    const t = fakeTmux([NPM_TEST, NPM_TEST, NPM_TEST, IDLE]);
    const r = await answerer().a.answer(job(t, { answer: "deny" }));
    assert.deepEqual(r, { result: "answered", label: "No" });
    assert.deepEqual(t.sent(), [keyTo("33")]);
  });

  test("a prompt that stays after the key is reported still_showing, and the key is never pressed again", async () => {
    const t = fakeTmux([NPM_TEST]);
    const { a, audited } = answerer();
    assert.deepEqual(await a.answer(job(t)), { result: "still_showing", label: "Yes" });
    assert.equal(t.sent().length, 1);
    assert.equal(audited.at(-1)!.detail.result, "still_showing");
  });

  test("a screen that already cleared by itself (the usual case): nothing is pressed", async () => {
    const t = fakeTmux([IDLE]);
    assert.deepEqual(await answerer().a.answer(job(t)), { result: "cleared" });
    assert.deepEqual(t.sent(), []);
  });

  test("a prompt that is not on the screen the moment the card is answered is not pressed, however it shows up after", async () => {
    const t = fakeTmux([IDLE, NPM_TEST, NPM_TEST, NPM_TEST]);
    assert.deepEqual(await answerer().a.answer(job(t)), { result: "cleared" });
    assert.deepEqual(t.sent(), []);
    assert.equal(t.reads(), 1, "and not read again");
  });

  test("a newer request of the conversation since the card was answered: nothing is pressed (the screen may show that one's prompt)", async () => {
    for (const flips of [1, 2, 3]) {
      const t = fakeTmux([NPM_TEST]);
      let n = 0;
      assert.deepEqual(await answerer().a.answer(job(t, { changed: () => ++n >= flips })), { result: "changed" }, `after ${flips - 1} look(s)`);
      assert.deepEqual(t.sent(), []);
    }
  });

  test("a mismatch presses nothing: another command's prompt is unrelated, a doubt about this one is unsure", async () => {
    const other = fakeTmux([prompt({ body: ["", "   git push origin main", ""] })]);
    assert.deepEqual(await answerer().a.answer(job(other)), { result: "unrelated" });
    assert.deepEqual(other.sent(), []);
    const cut = fakeTmux([prompt({ body: ["", "   npm test", "   Runs outside the sandbox", ""] })]);
    assert.deepEqual(await answerer().a.answer(job(cut, { req: main("npm test") })), { result: "unsure", why: "other_text" });
    assert.deepEqual(cut.sent(), []);
    const another = fakeTmux([NPM_TEST]);
    assert.deepEqual(await answerer().a.answer(job(another, { req: main("git status"), others: () => [main("npm test", { input: { command: "npm test", description: "Run the unit tests" } })] })), { result: "other_request" });
    assert.deepEqual(another.sent(), []);
  });

  test("a screen that changes between the two reads presses nothing", async () => {
    const t = fakeTmux([NPM_TEST, NPM_TEST, prompt({ body: ["", "   rm -rf build", ""] })]);
    assert.deepEqual(await answerer().a.answer(job(t)), { result: "unrelated" });
    assert.deepEqual(t.sent(), []);
    const gone = fakeTmux([NPM_TEST, NPM_TEST, IDLE]);
    assert.deepEqual(await answerer().a.answer(job(gone)), { result: "cleared" });
    assert.deepEqual(gone.sent(), []);
  });

  test("a screen or a pane that cannot be read, or a key that cannot be sent: nothing pressed, or reported", async () => {
    const dead = fakeTmux([new Error("no server")]);
    assert.deepEqual(await answerer().a.answer(job(dead)), { result: "unreadable" });
    assert.deepEqual(dead.sent(), []);
    const t = fakeTmux([NPM_TEST]);
    const failing: TmuxRunner = { run: async (args) => { if (args[0] === "if-shell") throw new Error("pane gone"); return t.tmux.run(args); } };
    const { a, audited } = answerer();
    assert.deepEqual(await a.answer(job(t, { pane: Promise.resolve({ ok: true, pane: PANE, tmux: failing }) })), { result: "send_failed" });
    assert.ok(audited.some((x) => x.event === "terminal_answer_send_failed"));
    const none = fakeTmux([NPM_TEST]);
    assert.deepEqual(await answerer().a.answer(job(none, { pane: Promise.resolve({ ok: false, why: "the terminal is not a tmux pane" }) })), { result: "off", why: "the terminal is not a tmux pane" });
    assert.equal(none.reads(), 0, "a pane nothing proves is never read");
  });

  test("two answers for one pane go one after the other, each against its own screen", async () => {
    const order: string[] = [];
    const slow = { settleMs: 0, stableMs: 0, afterMs: 0 };
    const git = prompt({ body: ["", "   git status", ""] });
    const t = fakeTmux([NPM_TEST, NPM_TEST, NPM_TEST, IDLE, git, git, git, IDLE]);
    const tmux: TmuxRunner = { run: async (args) => { order.push(args[0] === "if-shell" ? "send" : "read"); return t.tmux.run(args); } };
    const a = new ScreenAnswerer({ audit: () => {}, timing: slow, sleep: () => new Promise((r) => setTimeout(r, 5)) });
    const pane = Promise.resolve({ ok: true as const, pane: PANE, tmux });
    const one = a.answer({ ...job(t), pane });
    const two = a.answer({ ...job(t), requestId: "req-2", actionId: "act-2", req: main("git status"), pane });
    assert.deepEqual([(await one).result, (await two).result], ["answered", "answered"]);
    assert.deepEqual(order, ["read", "read", "read", "send", "read", "read", "read", "read", "send", "read"]);
  });

  test("the default timing leaves Claude Code time to close its own dialog first", () => {
    assert.ok(ANSWER_TIMING.settleMs >= 500);
    assert.ok(ANSWER_TIMING.stableMs > 0 && ANSWER_TIMING.afterMs > 0);
  });
});

/** A broker over fake deps whose screen answerer records its jobs and answers with the result given. */
const REF_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** The pane a hook's process runs in: by default a pane of its own (`%<pid>`), or the one `paneOf` says. */
const paneOf = (id: string): PaneRef => ({ socket: "/tmp/tmux-1000/default", pane: id, pid: 4242, procStart: null });

function rig(result: AnswerResult | null = { result: "answered", label: "Yes" }, o: { noScreen?: boolean; hold?: number; slow?: Promise<AnswerResult>; paneOf?: (pid: number) => string; real?: ReturnType<typeof fakeTmux>; ttlMs?: number; onJob?: (j: AnswerJob) => void } = {}) {
  const emitted: Array<{ type: string; data: Record<string, unknown> }> = [];
  const audited: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const jobs: AnswerJob[] = [];
  const panes: Array<{ configDir: string; pid: number }> = [];
  // (the `hold`th open of a Claw session waits until `release` is called: a request whose card is not out yet)
  let opens = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const deps: BrokerDeps = {
    async openSession() { if (++opens === o.hold) await held; return { sessionId: "11111111-1111-4111-8111-111111111111" }; },
    emit: (_sid, type, data) => emitted.push({ type, data }),
    audit: (event, detail) => audited.push({ event, detail }),
    ttlMs: o.ttlMs ?? 60_000,
    ...(o.noScreen ? {} : {
      screenAnswer: {
        pane: (p) => { panes.push(p); return Promise.resolve({ ok: true, pane: paneOf((o.paneOf ?? ((pid) => `%${pid}`))(p.pid)), tmux: o.real?.tmux ?? { run: async () => "" } }); },
        answer: async (j) => {
          jobs.push(j);
          o.onJob?.(j);
          if (o.real) return new ScreenAnswerer({ audit: (event, detail) => audited.push({ event, detail }), timing: NOW0, sleep: () => new Promise((res) => setTimeout(res, 1)) }).answer(j);
          if (o.slow) return o.slow;
          if (!result) throw new Error("boom");
          return result;
        },
      },
    }),
  };
  const broker = new ApprovalBroker(deps);
  const replies: ConnectorReply[] = [];
  // (`pid` null: a hook of a version that does not name its process)
  const ask = (raw: Record<string, unknown>, pid: number | null = 4242, agent: "claude" | "codex" = "claude") => broker.ask(raw, "/cfg", (r) => replies.push(r), agent, pid ?? undefined);
  const cards = () => emitted.filter((e) => e.type === "permissionRequest");
  const idle = () => new Promise((r) => setTimeout(r, 20));
  return { broker, deps, emitted, audited, jobs, panes, replies, ask, cards, idle, release: () => release(), prompts: () => emitted.filter((e) => e.type === "terminal_prompt") };
}
const req = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: REF, transcript_path: "/x/y.jsonl", cwd: "/work/proj", permission_mode: "default", hook_event_name: "PermissionRequest", tool_name: tool, tool_input: input, ...extra,
});
const answerCard = (r: ReturnType<typeof rig>, option: string, i = 0) => r.broker.decide(String(r.cards()[i]!.data.actionId), option, null);

describe("A3 the broker answers the screen for a card answered on the phone", () => {
  test("allow, always-this-session and deny: the hook gets its decision as before, and the screen is answered allow once, or deny", async () => {
    for (const [option, answer] of [["allow", "allow"], ["allow-session", "allow"], ["deny", "deny"], ["deny-stop", "deny"]] as const) {
      const r = rig();
      const sugg = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" }];
      await r.ask(req("Bash", { command: "npm test", description: "Run the unit tests" }, { permission_suggestions: sugg }));
      assert.deepEqual(r.panes, [{ configDir: "/cfg", pid: 4242 }]);
      assert.equal(answerCard(r, option), true, option);
      assert.equal(r.replies.length, 1, "the hook is answered");
      await r.idle();
      assert.equal(r.jobs.length, 1, option);
      assert.deepEqual([r.jobs[0]!.answer, r.jobs[0]!.req], [answer, { tool: "Bash", input: { command: "npm test", description: "Run the unit tests" }, agentType: null, sub: false }]);
    }
  });

  test("a subagent's request is matched as a subagent's, with its type", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "ls" }, { agent_id: "a32a496646d794afb", agent_type: "general-purpose" }));
    answerCard(r, "allow");
    await r.idle();
    assert.deepEqual([r.jobs[0]!.req.sub, r.jobs[0]!.req.agentType], [true, "general-purpose"]);
  });

  test("the other Bash requests that may have their prompt in that pane are the answerer's others, read when it looks; those of another pane are not", async () => {
    const r = rig(undefined, { paneOf: (pid) => (pid === 5000 ? "%5" : "%4") });
    await r.ask(req("Bash", { command: "npm test" }), 4000);
    await r.ask(req("Bash", { command: "git status" }), 4001);
    await r.ask(req("Write", { file_path: "/work/a.txt", content: "x" }), 4002);
    // Another conversation in the same pane (after /clear or /resume), and one in another pane.
    await r.ask({ ...req("Bash", { command: "same pane, other session" }), session_id: REF_B }, 4003);
    await r.ask({ ...req("Bash", { command: "other pane" }), session_id: REF_B }, 5000);
    await r.idle();
    answerCard(r, "allow", 0);
    await r.idle();
    assert.deepEqual(r.jobs[0]!.others(paneOf("%4")).map((o) => o.input.command), ["git status", "same pane, other session"]);
    assert.deepEqual(r.jobs[0]!.others(paneOf("%5")).map((o) => o.input.command), ["other pane"], "seen from the other pane");
  });

  test("a request whose pane is not known may be in any pane: it counts everywhere", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "npm test" }), 4000);
    await r.ask({ ...req("Bash", { command: "npm test" }), session_id: REF_B }, null);
    answerCard(r, "allow", 0);
    await r.idle();
    assert.deepEqual(r.jobs[0]!.others(paneOf("%4000")).map((o) => o.input.command), ["npm test"]);
    assert.deepEqual(r.jobs[0]!.others(paneOf("%9999")).map((o) => o.input.command), ["npm test"]);
  });

  test("a request asked after the card was answered, by anything that may run in that pane, makes the answer give way; one of another pane does not", async () => {
    const r = rig(undefined, { paneOf: (pid) => (pid >= 5000 ? "%5" : "%4") });
    await r.ask(req("Bash", { command: "npm test" }), 4000);
    answerCard(r, "allow");
    await r.idle();
    const first = r.jobs[0]!;
    const pane = paneOf("%4");
    assert.equal(first.changed(pane), false);
    await r.ask({ ...req("Bash", { command: "other pane" }), session_id: REF_B }, 5000);
    await r.idle();
    assert.equal(first.changed(pane), false, "another pane's request is not on this screen");
    // Another conversation, the same pane: the session under the terminal was changed.
    await r.ask({ ...req("Bash", { command: "npm test" }), session_id: REF_B }, 4001);
    await r.idle();
    assert.equal(first.changed(pane), true, "a request of another conversation in that pane");
  });

  test("a request of the same conversation asked again after the answer is a new request", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "npm test" }));
    answerCard(r, "allow");
    await r.idle();
    const first = r.jobs[0]!;
    assert.equal(first.changed(paneOf("%4242")), false);
    await r.ask(req("Bash", { command: "npm test" }));
    await r.idle();
    assert.equal(first.changed(paneOf("%4242")), true);
  });

  test("session A's card answered after /clear started session B in the same pane, with B's prompt on the screen: no key is pressed", async () => {
    const same = (pid: number) => (pid >= 5000 ? "%9" : "%7");
    // B's prompt is what the screen shows, the same command as A's request.
    const asB = async (settle: boolean) => {
      const t = fakeTmux([NPM_TEST]);
      const r = rig(undefined, { paneOf: same, real: t });
      await r.ask(req("Bash", { command: "npm test", description: "Run the unit tests" }), 4000);
      await r.ask({ ...req("Bash", { command: "npm test", description: "Run the unit tests" }), session_id: REF_B }, 4001);
      await r.idle();
      if (settle) r.broker.settled({ session_id: REF_B, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test", description: "Run the unit tests" } });
      answerCard(r, "allow", 0);
      await r.idle();
      return { t, r };
    };
    // B's request still pending: the prompt could be either's, and B is the last to have asked in that pane.
    const pending = await asB(false);
    assert.deepEqual(pending.t.sent(), []);
    assert.equal(pending.r.audited.at(-1)!.detail.result, "changed");
    // B's request already settled, B the last to have asked in that pane: A's card is not B's screen.
    const settled = await asB(true);
    assert.deepEqual(settled.t.sent(), []);
    assert.deepEqual(settled.r.prompts(), [], "said nothing: it is not this request's screen at all");
    assert.equal(settled.r.audited.at(-1)!.detail.result, "changed");
    // The control: the same screen for a conversation alone in its pane is answered.
    const t = fakeTmux([NPM_TEST, NPM_TEST, NPM_TEST, IDLE]);
    const alone = rig(undefined, { paneOf: same, real: t });
    await alone.ask(req("Bash", { command: "npm test", description: "Run the unit tests" }), 4000);
    await alone.idle();
    answerCard(alone, "allow");
    await alone.idle();
    assert.equal(t.sent().length, 1);
    assert.deepEqual(alone.prompts().map((e) => e.data.result), ["answered"]);
  });

  test("a request whose card is not out yet counts with the pending ones: its prompt may be the one on the screen", async () => {
    const r = rig(undefined, { hold: 2 });
    await r.ask(req("Bash", { command: "npm test" }));
    // The second request (the same command, asked at the same moment) is waiting for Claw to open its session.
    const second = r.ask(req("Bash", { command: "npm test" }));
    await r.idle();
    assert.equal(r.cards().length, 1);
    answerCard(r, "allow");
    await r.idle();
    assert.deepEqual(r.jobs[0]!.others(paneOf("%4242")).map((o) => o.input.command), ["npm test"], "counted while its card is not out");
    r.release();
    await second;
    assert.equal(r.cards().length, 2);
    assert.deepEqual(r.jobs[0]!.others(paneOf("%4242")).map((o) => o.input.command), ["npm test"], "and when it is pending");
  });

  test("a request answered a moment ago, whose screen is still being answered, counts too: its prompt may still be on the screen", async () => {
    // Two identical requests, both cards answered close together; the first answer is still on its way when the second card is answered.
    let finish: (v: AnswerResult) => void = () => {};
    // (neither answer returns until `finish`)
    const r = rig(undefined, { slow: new Promise<AnswerResult>((res) => { finish = res; }) });
    await r.ask(req("Bash", { command: "npm test" }));
    await r.ask(req("Bash", { command: "npm test" }));
    answerCard(r, "allow", 0);
    answerCard(r, "deny", 1);
    await r.idle();
    assert.equal(r.jobs.length, 2);
    assert.deepEqual(r.jobs[0]!.others(paneOf("%4242")).map((o) => o.input.command), ["npm test"], "the second is no longer pending, and is counted");
    assert.deepEqual(r.jobs[1]!.others(paneOf("%4242")).map((o) => o.input.command), ["npm test"], "so is the first");
    finish({ result: "cleared" });
    await r.idle();
    assert.deepEqual(r.jobs[0]!.others(paneOf("%4242")), [], "once their screens are answered they are nobody's");
  });

  describe("a request dropped with its prompt possibly still on the screen stays a competitor", () => {
    // Two subagents of one type ask for the same command; the screen shows that prompt.
    const SUBP = prompt({ title: "Bash command · from the general-purpose agent", body: ["", "   npm test", ""] });
    const A = { agent_id: "a1", agent_type: "general-purpose" };
    const B = { agent_id: "a2", agent_type: "general-purpose" };
    const samePane = () => "%7";
    const subReq = (who: Record<string, unknown>) => req("Bash", { command: "npm test" }, who);
    /** A is dropped by its card's time running out; B stays pending. (Both are released: their hooks are gone from the start.) */
    async function dropped(screens: string[] = [SUBP]) {
      const t = fakeTmux(screens);
      const r = rig(undefined, { paneOf: samePane, real: t, ttlMs: 30 });
      await r.ask(subReq(A), 4000);
      r.deps.ttlMs = 60_000;
      await r.ask(subReq(B), 4001);
      await new Promise((res) => setTimeout(res, 60));
      assert.equal(r.broker.size, 1, "A timed out; B still waits");
      return { t, r };
    }
    const event = (name: string, extra: Record<string, unknown> = {}) => ({ session_id: REF, hook_event_name: name, ...extra });

    test("A times out with its prompt left on the screen, B's card is answered: no key is pressed", async () => {
      const t = fakeTmux([SUBP]);
      const r = rig(undefined, { paneOf: samePane, real: t, ttlMs: 300 });
      await r.ask(subReq(A), 4000);
      await new Promise((res) => setTimeout(res, 150));
      await r.ask(subReq(B), 4001);
      await new Promise((res) => setTimeout(res, 200));
      assert.equal(r.broker.size, 1, "A timed out; B still waits");
      answerCard(r, "allow", 1);
      await r.idle();
      assert.deepEqual(t.sent(), []);
      assert.deepEqual(r.prompts().map((e) => [e.data.result, e.data.why]), [["unsure", "ambiguous"]]);
    });

    test("Claw closing the session leaves it a competitor the same way", async () => {
      const { t, r } = await dropped();
      answerCard(r, "allow", 1);
      await r.idle();
      assert.deepEqual(t.sent(), []);
      assert.deepEqual(r.prompts().map((e) => e.data.result), ["unsure"]);
      // Claw closing the session ends every request: a later one's card is not answered on A's prompt.
      const t2 = fakeTmux([SUBP]);
      const r2 = rig(undefined, { paneOf: samePane, real: t2 });
      await r2.ask(subReq(A), 4000);
      r2.broker.close("11111111-1111-4111-8111-111111111111");
      await r2.ask(subReq(B), 4001);
      answerCard(r2, "allow", 1);
      await r2.idle();
      assert.deepEqual(t2.sent(), [], "A's prompt may be the one on the screen");
    });

    test("A's own call result, its agent's stop or next prompt, or the session's end say its prompt is gone: B's card is then answered", async () => {
      const gone = async (...events: Array<Record<string, unknown>>) => {
        const { t, r } = await dropped([SUBP, SUBP, SUBP, IDLE]);
        for (const e of events) r.broker.settled(e);
        answerCard(r, "allow", 1);
        await r.idle();
        return t.sent().length;
      };
      assert.equal(await gone(event("PostToolUse", { tool_name: "Bash", tool_input: { command: "npm test" }, ...A })), 1, "A's own PostToolUse");
      assert.equal(await gone(event("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "npm test" }, ...A })), 1, "A's own PostToolUseFailure");
      assert.equal(await gone(event("SubagentStop", A)), 1, "A's SubagentStop");
      assert.equal(await gone(event("SessionEnd")), 0, "the session's end settles B too: nothing left to answer");
      // Other agents' events say nothing of A's prompt.
      assert.equal(await gone(event("PostToolUse", { tool_name: "Bash", tool_input: { command: "npm test" }, ...B })), 0, "B's own result is not A's");
      assert.equal(await gone(event("PostToolUse", { tool_name: "Bash", tool_input: { command: "npm test" }, agent_id: "a3", agent_type: "general-purpose" })), 0, "nor is a result of an agent with no request here");
      assert.equal(await gone(event("PostToolUse", { tool_name: "Bash", tool_input: { command: "npm test" } })), 0, "nor the main conversation's");
      assert.equal(await gone(event("SubagentStop", B)), 0, "B's stop is not A's");
      assert.equal(await gone(event("PostToolUse", { tool_name: "Bash", tool_input: { command: "git status" }, ...A })), 0, "another call of A's");
    });

    test("A's own answer left its prompt on the screen (ambiguous, still showing, key not sent): it stays a competitor for B's card", async () => {
      // A and B are identical pending requests; A's card is answered first and the screen cannot be told to be A's or B's.
      const t = fakeTmux([SUBP]);
      const r = rig(undefined, { paneOf: samePane, real: t });
      await r.ask(subReq(A), 4000);
      await r.ask(subReq(B), 4001);
      answerCard(r, "allow", 0);
      await r.idle();
      assert.deepEqual(r.prompts().map((e) => [e.data.result, e.data.why]), [["unsure", "ambiguous"]], "A's answer: nothing pressed, said so");
      assert.deepEqual(t.sent(), []);
      // A's prompt is still what the screen shows; B's card is answered afterwards, with A neither pending nor being answered.
      answerCard(r, "deny", 1);
      await r.idle();
      assert.deepEqual(t.sent(), [], "B's choice is not pressed on A's prompt");
      assert.deepEqual(r.prompts().map((e) => e.data.result), ["unsure", "unsure"]);
      // The control: once A's prompt is known to be gone (its agent stopped), B's card is answered.
      const t2 = fakeTmux([SUBP, SUBP, SUBP, SUBP, SUBP, IDLE]);
      const r2 = rig(undefined, { paneOf: samePane, real: t2 });
      await r2.ask(subReq(A), 4000);
      await r2.ask(subReq(B), 4001);
      answerCard(r2, "allow", 0);
      await r2.idle();
      r2.broker.settled(event("SubagentStop", A));
      answerCard(r2, "allow", 1);
      await r2.idle();
      assert.equal(t2.sent().length, 1);
    });

    test("which answers leave the request a competitor: unsure, still showing, a key that could not be sent; not answered or cleared", async () => {
      const after = async (result: AnswerResult) => {
        // (what B's answer is told of the others at the moment it starts)
        const seen: number[] = [];
        const r = rig(result, { paneOf: samePane, onJob: (j) => seen.push(j.others(paneOf("%7")).length) });
        await r.ask(subReq(A), 4000);
        await r.ask(subReq(B), 4001);
        answerCard(r, "allow", 0);
        await r.idle();
        answerCard(r, "deny", 1);
        await r.idle();
        return seen[1];
      };
      assert.equal(await after({ result: "unsure", why: "ambiguous" }), 1);
      assert.equal(await after({ result: "still_showing", label: "Yes" }), 1);
      assert.equal(await after({ result: "send_failed" }), 1);
      assert.equal(await after({ result: "answered", label: "Yes" }), 0);
      assert.equal(await after({ result: "cleared" }), 0);
    });

    test("a read of the pane that shows no dialog at all is evidence too: the next answer for the same command is pressed", async () => {
      const MAINP = prompt({ body: ["", "   npm test", ""] });
      const t = fakeTmux([IDLE, MAINP, MAINP, MAINP, IDLE]);
      const r = rig(undefined, { paneOf: samePane, real: t });
      const one = () => req("Bash", { command: "npm test" });
      const gone = await r.ask(one(), 4000);
      await r.ask(one(), 4001);
      await r.ask(one(), 4002);
      gone();
      // B's answer reads a screen with no dialog (A's prompt was closed at the terminal, which sent nothing we saw).
      answerCard(r, "allow", 1);
      await r.idle();
      assert.deepEqual(t.sent(), []);
      assert.equal(r.audited.at(-1)!.detail.result, "cleared");
      // C's is the same command, and A no longer counts: B's answer already settled, C is alone with the prompt.
      answerCard(r, "allow", 2);
      await r.idle();
      assert.equal(t.sent().length, 1);
    });
  });

  test("a Bash request whose hook named no process is another request's prompt too, though it is never answered on the screen", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "npm test" }));
    await r.ask(req("Bash", { command: "npm test" }), null);
    answerCard(r, "allow", 0);
    await r.idle();
    assert.equal(r.jobs.length, 1);
    assert.deepEqual(r.jobs[0]!.others(paneOf("%4242")).map((o) => o.input.command), ["npm test"]);
    answerCard(r, "allow", 1);
    await r.idle();
    assert.equal(r.jobs.length, 1, "no process named: nothing to answer");
  });

  test("not for a tool other than Bash, a question or a plan, a hook that named no process, Codex, or with the setting off", async () => {
    const none = async (f: (r: ReturnType<typeof rig>) => Promise<void>, o: { noScreen?: boolean } = {}) => {
      const r = rig(undefined, o);
      await f(r);
      answerCard(r, (r.cards()[0]!.data.options as Array<{ optionId: string }>)[0]!.optionId);
      await r.idle();
      assert.equal(r.jobs.length, 0);
      return r;
    };
    await none(async (r) => { await r.ask(req("Write", { file_path: "/work/a.txt", content: "x" })); });
    await none(async (r) => { await r.ask(req("AskUserQuestion", { questions: [{ question: "Which?", header: "H", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] })); });
    await none(async (r) => { await r.ask(req("ExitPlanMode", { plan: "## Plan\n1. x" }, { permission_mode: "plan" })); });
    // (a process that is not named, not Claude Code's, or no setting: no pane is looked up at all)
    for (const r of [
      await none(async (r) => { await r.ask(req("Bash", { command: "ls" }), null); }),
      await none(async (r) => { await r.ask(req("Bash", { command: "ls" }), 1); }),
      await none(async (r) => { await r.ask(req("Bash", { command: "ls" }), 4242, "codex"); }),
      await none(async (r) => { await r.ask(req("Bash", { command: "ls" })); }, { noScreen: true }),
    ]) assert.equal(r.panes.length, 0);
  });

  test("said to the session only when there is news: answered, still showing, a doubt, a send that failed; not a screen that cleared", async () => {
    const said = async (result: AnswerResult | null) => {
      const r = rig(result);
      await r.ask(req("Bash", { command: "npm test" }));
      const card = String(r.cards()[0]!.data.actionId);
      answerCard(r, "deny");
      await r.idle();
      return r.prompts().map((e) => ({ ...e.data, actionId: e.data.actionId === card ? "card" : e.data.actionId }));
    };
    assert.deepEqual(await said({ result: "answered", label: "No" }), [{ actionId: "card", answer: "deny", result: "answered", option: "No" }]);
    assert.deepEqual(await said({ result: "still_showing", label: "No" }), [{ actionId: "card", answer: "deny", result: "still_showing", option: "No" }]);
    assert.deepEqual(await said({ result: "unsure", why: "other_text" }), [{ actionId: "card", answer: "deny", result: "unsure", why: "other_text" }]);
    assert.deepEqual(await said({ result: "send_failed" }), [{ actionId: "card", answer: "deny", result: "send_failed" }]);
    for (const quiet of [{ result: "cleared" }, { result: "unrelated" }, { result: "other_request" }, { result: "unreadable" }, { result: "off", why: "x" }] as AnswerResult[]) {
      assert.deepEqual(await said(quiet), [], quiet.result);
    }
    // An answerer that throws leaves the card answered, says nothing, and audits it.
    const r = rig(null);
    await r.ask(req("Bash", { command: "npm test" }));
    answerCard(r, "allow");
    await r.idle();
    assert.equal(r.replies.length, 1);
    assert.deepEqual(r.prompts(), []);
    assert.ok(r.audited.some((a) => a.event === "terminal_answer_error"));
  });

  test("a request the terminal answered first, or that timed out, is never answered on the screen", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "npm test" }));
    r.broker.settled({ session_id: REF, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" } });
    assert.equal(answerCard(r, "allow"), false);
    await r.idle();
    assert.equal(r.jobs.length, 0);
  });
});

/** Run a program on a pane of a private tmux server; returns what tmux needs. */
function startPane(dir: string, script: string) {
  const socket = path.join(dir, "tmux.sock");
  const file = path.join(dir, "pane.sh");
  fs.writeFileSync(file, script, { mode: 0o700 });
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "t", "-x", "110", "-y", "30", file], { stdio: "ignore" });
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
  return { socket, tmux, close: () => { try { execFileSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" }); } catch { /* gone */ } } };
}
const until = async (cond: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 25)); }
};
let haveTmux = true;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); } catch { haveTmux = false; }

describe("A4 through a real tmux pane, the approval hook and the connector", { skip: !haveTmux && "needs tmux" }, () => {
  /**
   * A stand-in for Claude Code in a tmux pane: it draws `screen`, runs the approval hook for `request` as its child (as Claude Code
   * does, its own answer left on the screen: it does not close the dialog when the hook answers) and reads one key from the terminal.
   */
  function standIn(dir: string, screen: string, request: Record<string, unknown>, socket: string, configDir: string) {
    fs.writeFileSync(path.join(dir, "screen.txt"), screen);
    fs.writeFileSync(path.join(dir, "request.json"), JSON.stringify(request));
    const node = process.execPath;
    // (no `cd`: the hook program resolves tsx from the directory the test runs in)
    return `#!/bin/sh
D=${JSON.stringify(dir)}
export CLAUDE_CODE_ENTRYPOINT=cli CLAUDE_CODE_SESSION_ATTENDED=1
cat "$D/screen.txt"
${JSON.stringify(node)} --import tsx ${JSON.stringify(HOOK)} ask --dir ${JSON.stringify(configDir)} --socket ${JSON.stringify(socket)} --managed-by claw-connector < "$D/request.json" > "$D/hook-out.json" 2>/dev/null
echo hook-done > "$D/hook-done.txt"
stty raw -echo
key=$(dd bs=1 count=1 2>/dev/null)
printf '%s' "$key" > "$D/key.txt"
printf '\\033[2J\\033[H'
printf 'pressed:%s\\n' "$key"
sleep 30
`;
  }

  async function run(name: string, o: { screen: string; command: string; option: string; description?: string; expectKey: string | null; expect: string | null; toml?: string }) {
    const { Harness } = await import("./support/harness.js");
    const h = await Harness.create({ attach: { tmux: "tmux", sessions: [] }, ...(o.toml ? { topToml: o.toml } : {}) });
    const dir = tmpdir("cc-ans-");
    let pane: ReturnType<typeof startPane> | undefined;
    try {
      await h.online();
      const sock = approvalSocketFile(h.dirs.state);
      await until(() => fs.existsSync(sock));
      const request = req("Bash", { command: o.command, ...(o.description ? { description: o.description } : {}) });
      request.cwd = h.work;
      pane = startPane(dir, standIn(dir, o.screen, request, sock, h.attachDir));
      await until(() => pane!.tmux("capture-pane", "-p", "-t", "t").includes("Do you want to proceed?"));
      await h.claw.until("the terminal session to be opened", () => h.claw.terminalOpens.length === 1);
      const sid = h.claw.terminalSessions.get(REF)!;
      const card = await h.permission(sid);
      h.decide(sid, String(card.data.actionId), o.option);
      // The hook is answered at once (the stand-in leaves its dialog up, as a prompt Claude Code did not close).
      await until(() => fs.existsSync(path.join(dir, "hook-done.txt")));
      if (o.expect) {
        const said = await h.claw.until(`terminal_prompt ${o.expect}`, () => h.claw.eventsOf(sid, "terminal_prompt").find((e) => e.data.result === o.expect), 20_000);
        assert.equal(said.data.actionId, card.data.actionId);
      } else {
        await new Promise((r) => setTimeout(r, 2_500));
        assert.deepEqual(h.claw.eventsOf(sid, "terminal_prompt"), [], name);
      }
      const keyFile = path.join(dir, "key.txt");
      if (o.expectKey === null) assert.equal(fs.existsSync(keyFile), false, `${name}: nothing was typed`);
      else assert.equal(fs.readFileSync(keyFile, "utf8"), o.expectKey, name);
      const audit = h.audit();
      return { audit, sid, h };
    } finally {
      pane?.close();
    }
  }

  test("a prompt left on the screen is answered by the card: Yes presses 1, and the connector says so", async () => {
    const { audit } = await run("allow", { screen: NPM_TEST, command: "npm test", description: "Run the unit tests", option: "allow", expectKey: "1", expect: "answered" });
    const sent = audit.filter((r) => r.kind === "terminal_answer_send");
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0]!.answer, sent[0]!.key, sent[0]!.option], ["allow", "1", "Yes"]);
    assert.ok(audit.some((r) => r.kind === "terminal_answer" && r.result === "answered"));
    assert.ok(!JSON.stringify(audit.filter((r) => String(r.kind).startsWith("terminal_answer"))).includes("npm test"));
  });

  test("No presses the key of the option that starts with No", async () => {
    await run("deny", { screen: NPM_TEST, command: "npm test", description: "Run the unit tests", option: "deny", expectKey: "3", expect: "answered" });
  });

  test("a screen that shows another command's prompt: nothing is typed, nothing said", async () => {
    await run("mismatch", { screen: prompt({ body: ["", "   git push origin main", ""] }), command: "npm test", option: "allow", expectKey: null, expect: null });
  });

  test("a prompt of this request that cannot be matched for sure: nothing is typed, and the session is told to answer it at the terminal", async () => {
    await run("doubt", { screen: prompt({ body: ["", "   npm test", "   Runs outside the sandbox", ""] }), command: "npm test", option: "allow", expectKey: null, expect: "unsure" });
  });

  test("with terminal_answer = false nothing is read or typed", async () => {
    await run("off", { screen: NPM_TEST, command: "npm test", description: "Run the unit tests", option: "allow", expectKey: null, expect: null, toml: "terminal_answer = false\n" });
  });
});

describe("A6 a subagent's request released to a real tmux pane", { skip: !haveTmux && "needs tmux" }, () => {
  const dialog = prompt({ title: "Bash command · from the general-purpose agent", body: ["", "   npm test", "   Run the unit tests", ""] });

  /** As Claude Code does for a subagent: the dialog is drawn only once the hook has exited; a key answers it, and the input box is back. */
  function standIn(dir: string, socket: string, configDir: string, request: Record<string, unknown>) {
    fs.writeFileSync(path.join(dir, "dialog.txt"), dialog);
    fs.writeFileSync(path.join(dir, "box.txt"), IDLE);
    fs.writeFileSync(path.join(dir, "request.json"), JSON.stringify(request));
    return `#!/bin/sh
D=${JSON.stringify(dir)}
export CLAUDE_CODE_ENTRYPOINT=cli CLAUDE_CODE_SESSION_ATTENDED=1
${JSON.stringify(process.execPath)} --import tsx ${JSON.stringify(HOOK)} ask --dir ${JSON.stringify(configDir)} --socket ${JSON.stringify(socket)} --managed-by claw-connector < "$D/request.json" > "$D/hook-out.json" 2>/dev/null
cat "$D/dialog.txt"
stty raw -echo
key=$(dd bs=1 count=1 2>/dev/null)
printf '%s' "$key" > "$D/key.txt"
printf '\\033[2J\\033[H'
cat "$D/box.txt"
sleep 30
`;
  }

  async function withPane(fn: (t: {
    h: Awaited<ReturnType<typeof import("./support/harness.js").Harness.create>>; sid: string; card: Record<string, unknown>; dir: string;
    pane: ReturnType<typeof startPane>;
  }) => Promise<void>) {
    const { Harness } = await import("./support/harness.js");
    const h = await Harness.create({ attach: { tmux: "tmux", sessions: [] } });
    const dir = tmpdir("cc-rel-");
    let pane: ReturnType<typeof startPane> | undefined;
    try {
      await h.online();
      const sock = approvalSocketFile(h.dirs.state);
      await until(() => fs.existsSync(sock));
      const request = { ...req("Bash", { command: "npm test", description: "Run the unit tests" }, { agent_id: "a1", agent_type: "general-purpose" }), cwd: h.work };
      pane = startPane(dir, standIn(dir, sock, h.attachDir, request));
      await h.claw.until("the terminal session to be opened", () => h.claw.terminalOpens.length === 1);
      const sid = h.claw.terminalSessions.get(REF)!;
      const card = await h.permission(sid);
      // The terminal asks with the card still out.
      await until(() => pane!.tmux("capture-pane", "-p", "-t", "t").includes("Do you want to proceed?"));
      assert.equal(fs.readFileSync(path.join(dir, "hook-out.json"), "utf8"), "", "no decision");
      assert.deepEqual(h.claw.eventsOf(sid, "permission_resolved"), []);
      await fn({ h, sid, card: card.data, dir, pane });
    } finally {
      pane?.close();
    }
  }

  test("answered on the card: the one key arrives at the pane", async () => {
    await withPane(async ({ h, sid, card, dir }) => {
      assert.deepEqual((card.options as Array<{ optionId: string }>).map((o) => o.optionId), ["allow", "deny"]);
      h.decide(sid, String(card.actionId), "deny");
      await h.claw.until("terminal_prompt answered", () => h.claw.eventsOf(sid, "terminal_prompt").find((e) => e.data.result === "answered"), 20_000);
      assert.equal(fs.readFileSync(path.join(dir, "key.txt"), "utf8"), "2");
    });
  });

  test("answered at the terminal: the card is withdrawn from the screen alone, no event of Claude Code's needed", async () => {
    await withPane(async ({ h, sid, card, pane }) => {
      // (the pane is read every two seconds: the dialog is seen before it is answered)
      await new Promise((r) => setTimeout(r, 2_500));
      pane.tmux("send-keys", "-t", "t", "1");
      const gone = await h.claw.until("the card to be withdrawn", () => h.claw.eventsOf(sid, "permission_resolved")[0], 15_000);
      assert.deepEqual([gone.data.actionId, gone.data.optionId, gone.data.by], [card.actionId, null, "moved_on"]);
    });
  });

  test("the connector stops while the card is out: the card is withdrawn, none left answerable", async () => {
    await withPane(async ({ h, sid, card }) => {
      await h.stop();
      // The withdrawal is in the outbox the next run sends (or already with Claw), and nothing is left for that run to close.
      const sent = h.claw.eventsOf(sid, "permission_resolved")[0];
      if (sent) assert.deepEqual([sent.data.actionId, sent.data.by], [card.actionId, "connector_restart"]);
      else assert.ok((h.connector as unknown as { outbox: { holdsType(sid: string, type: string): boolean } }).outbox.holdsType(sid, "permission_resolved"));
      assert.deepEqual(h.connector.store.takePending(), []);
    });
  });
});

describe("A7 the key and the check of the pane's mode are one tmux command", () => {
  test("a pane that entered a tmux mode after the last look gets nothing: the doubt is said", async () => {
    const t = fakeTmux([NPM_TEST]);
    const held: TmuxRunner = { run: async (args) => (args[0] === "if-shell" ? "claw-key-not-sent\n" : t.tmux.run(args)) };
    const { a, audited } = answerer();
    assert.deepEqual(await a.answer(job(t, { pane: Promise.resolve({ ok: true, pane: PANE, tmux: held }) })), { result: "unsure", why: "copy_mode" });
    assert.deepEqual(audited.map((x) => x.event), ["terminal_answer_send", "terminal_answer_not_sent", "terminal_answer"]);
  });

  test("on a real tmux: copy mode begun right before the send holds the key, and out of it the key arrives", { skip: !haveTmux && "needs tmux" }, async () => {
    const dir = tmpdir("cc-key-");
    fs.writeFileSync(path.join(dir, "screen.txt"), NPM_TEST);
    const D = JSON.stringify(dir);
    const pane = startPane(dir, `#!/bin/sh\ncat ${D}/screen.txt\nstty raw -echo\ndd bs=1 count=1 of=${D}/key.txt 2>/dev/null\nsleep 30\n`);
    try {
      const ref: PaneRef = { ...PANE, socket: pane.socket, pane: pane.tmux("display-message", "-p", "-t", "t", "#{pane_id}").trim() };
      const real = tmuxRunner("tmux", pane.socket);
      await until(() => pane.tmux("capture-pane", "-p", "-t", "t").includes("Do you want to proceed?"));
      let scroll = true;
      const racing: TmuxRunner = {
        run: async (args) => {
          if (args[0] === "if-shell" && scroll) pane.tmux("copy-mode", "-t", "t");
          return real.run(args);
        },
      };
      const send = () => answerer().a.answer(job(fakeTmux([]), { pane: Promise.resolve({ ok: true, pane: ref, tmux: racing }) }));
      assert.deepEqual(await send(), { result: "unsure", why: "copy_mode" });
      assert.equal(fs.existsSync(path.join(dir, "key.txt")) && fs.readFileSync(path.join(dir, "key.txt"), "utf8") !== "", false);
      pane.tmux("send-keys", "-t", "t", "-X", "cancel");
      scroll = false;
      await send();
      await until(() => fs.existsSync(path.join(dir, "key.txt")) && fs.readFileSync(path.join(dir, "key.txt"), "utf8") === "1");
    } finally {
      pane.close();
    }
  });
});

describe("A5 the owner's switch", () => {
  const file = (top: string) => `${top}\n[[agents]]\nid = "a"\npreset = "claude-attach"\nroots = ["/tmp"]\n`;
  test("on unless terminal_answer = false at the top of the file; only a boolean", () => {
    assert.equal(parseConfig(file("")).terminalAnswer, true);
    assert.equal(parseConfig(file("terminal_answer = true")).terminalAnswer, true);
    assert.equal(parseConfig(file("terminal_answer = false")).terminalAnswer, false);
    assert.throws(() => parseConfig(file('terminal_answer = "no"')), (e: unknown) => e instanceof ConfigError && /terminal_answer must be true or false/.test(e.message));
  });
});
