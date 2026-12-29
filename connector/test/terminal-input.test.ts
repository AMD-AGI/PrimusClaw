// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Typing a message into a conversation open in a terminal: the screen reading and the cleaning on their own, then the
 * connector end to end against a REAL tmux server of the test's own (its own socket in a temporary directory; never the
 * tmux the tests may be run from), with a stand-in for Claude Code's interface in the pane.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { ConfigError, parseConfig } from "../src/config.js";
import { CLAUDE_MODE_INDICATORS, DIALOG_SUMMARY_MAX, MODES_THAT_DO_NOT_ASK, actsAsCommand, cleanInput, dialogOnScreen, dialogSummary, inputBox, findPane, terminalMode, TerminalInput, tmuxRunner } from "../src/terminal-input.js";
import { redactText } from "../src/redact.js";
import { echoOf, wholeLinesOf } from "../src/session.js";
import { localPidDomain, transcriptUpdates } from "../src/attach.js";
import { processStart } from "../src/children.js";
import { Harness, tmpdir } from "./support/harness.js";
import { stubUpgrader } from "./support/upgrader.js";
import { resolveDirs } from "../src/paths.js";
import { sleep } from "../src/util.js";
// @ts-expect-error (a plain module shared with the stand-in terminal)
import { bashQuestion, createFileQuestion, toolLine } from "./support/claude-question.mjs";
import { REF, RULE, hs, terminal, until, queuedIn, typed, NO_TMUX } from "./support/terminal.js";

describe("what a question on the screen asks", () => {
  // (Claude Code 2.1.325's own questions, drawn in place of the box: claude-question.mjs)
  const on = (q: string[], tool = "Bash", arg = "x") => ["  ready", ...toolLine(tool, arg), ...q].join("\n");
  test("a dangerous rm: its title and its command, every path cut to its last part", () => {
    const screen = on(bashQuestion({ command: 'rm -rf "$(echo /home/dev/project/build)"', description: "Remove the build folder",
      warning: "Dangerous rm operation on statically-unresolvable target: command substitution output" }));
    assert.equal(dialogOnScreen(screen), true);
    assert.equal(dialogSummary(screen), 'Bash command: rm -rf "$(echo …/build)"');
  });
  test("a plain command, a `Tip:` line above it; a new file, named by its file and not by its content", () => {
    const tip = bashQuestion({ command: "touch /home/dev/project/a.txt", description: "Create a.txt" });
    tip.splice(2, 0, " \x1b[38;5;246mTip: auto mode handles these prompts for you — choose \"switch to auto mode\" below\x1b[39m");
    assert.equal(dialogSummary(on(tip)), "Bash command: touch …/a.txt");
    assert.equal(dialogSummary(on(createFileQuestion({ file: "notes.md", content: "hi" }), "Write", "notes.md")), "Create file: notes.md");
  });
  test("a credential in the command is masked, a long one is cut, a home path too", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const masked = dialogSummary(on(bashQuestion({ command: `curl -H "Authorization: token ${token}" https://example.com/api`, description: "Call the API" })))!;
    assert.ok(!masked.includes(token), masked);
    assert.match(masked, /^Bash command: curl -H "Authorization: token \[hidden\]"/);
    const long = dialogSummary(on(bashQuestion({ command: `echo ${"word ".repeat(60)}`, description: "Say it" })))!;
    assert.ok([...long].length <= DIALOG_SUMMARY_MAX && [...long].length > DIALOG_SUMMARY_MAX - 6, long);
    assert.ok(long.endsWith("…"));
    assert.equal(dialogSummary(on(bashQuestion({ command: "cat ~/secrets/notes.txt", description: "Read" }))), "Bash command: cat …/notes.txt");
  });
  test("a path with spaces, quoted or escaped, is cut too; a path of one part is said as it is", () => {
    const asks = (command: string) => dialogSummary(on(bashQuestion({ command, description: "Read" })));
    assert.equal(asks('cat "/Private Documents/key"'), 'Bash command: cat "…/key"');
    assert.equal(asks("cat '/Private Documents/a b/key.pem'"), "Bash command: cat '…/key.pem'");
    assert.equal(asks("cat /Private\\ Documents/key"), "Bash command: cat …/key");
    assert.equal(asks("tar --file=/srv/backups/db.tar x"), "Bash command: tar --file=…/db.tar x");
    assert.equal(asks("echo $(cat /etc/secret/x)"), "Bash command: echo $(cat …/x)");
    // (one path written in parts, quoted and not, as a shell joins them: cut as one)
    assert.equal(asks('cat /private/"secret key"'), 'Bash command: cat …/"secret key"');
    assert.equal(asks("cat '/a b'/c/'d e'"), "Bash command: cat '…/'d e'");
    assert.equal(asks('cat "/Private Documents/key'), 'Bash command: cat "…/key', "a quote left open runs to the end");
    assert.equal(asks("rm -rf /"), "Bash command: rm -rf /", "what a dangerous rm reaches is never hidden");
    assert.equal(asks("ls /tmp"), "Bash command: ls /tmp");
  });
  test("a credential with a slash in it is masked before any path is cut: no part of it is left", () => {
    const asks = (command: string) => dialogSummary(on(bashQuestion({ command, description: "Run" })))!;
    const key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY1234";
    assert.equal(asks(`export API_KEY=${key}`), "Bash command: export API_KEY=[hidden]");
    const bearer = asks('curl -H "Authorization: Bearer abcdefgh1234/ijklmnopqrstuvwxyz5678" https://example.com/v1/api');
    assert.equal(bearer, 'Bash command: curl -H "Authorization: [hidden]" https:…/api');
    // (the mask is kept whole where the cut would take what is before it: only the path around it goes)
    assert.equal(asks(`cat /srv/conf/sk-${"Ab3x".repeat(6)}/env`), "Bash command: cat …/[hidden]/env");
  });
  test("a credential the pane wrapped onto two rows is masked whole, broken inside it or at the space before it (codex on #865)", () => {
    // (a command wider than the pane is drawn on several rows between the dashed rules: `\n` here is where the pane wrapped it)
    const asks = (command: string) => dialogSummary(on(bashQuestion({ command, description: "Run" })))!;
    const key = `a1${"Q".repeat(40)}`;
    const hard = asks(`export API_KEY=${key.slice(0, 11)}\n${key.slice(11)}`);
    assert.equal(hard, "Bash command: export API_KEY=[hidden]");
    const soft = asks('curl -H "Authorization: Bearer\nabcdefgh1234/ijklmnopqrstuvwxyz5678" https://example.com/v1/api');
    assert.equal(soft, 'Bash command: curl -H "Authorization: [hidden]" https:…/api');
    // (the token itself wider than the pane: broken inside it, after a row that ends at a space)
    const long = `${"Zz9".repeat(40)}`;
    const both = asks(`curl -H "Authorization: Bearer\n${long.slice(0, 80)}\n${long.slice(80)}" x`);
    assert.ok(!both.includes("Zz9Zz9"), both);
    assert.match(both, /^Bash command: curl -H "Authorization: \[hidden\]/);
    // (wrapped at a space after `Bearer` on a row as wide as the token's own: no guess at the wrap unmasks it; codex round 5)
    const wide = `${"Q".repeat(60)}1${"Q".repeat(59)}`;
    const mixed = asks(`curl --silent --show-error -H "Authorization: Bearer\n${wide.slice(0, 36)}\n${wide.slice(36)}" x`);
    assert.ok(!mixed.includes("QQQQQQ"), mixed);
    // (a command on more rows than are read: the word the last read row cuts is left out with them)
    const rows = [...Array.from({ length: 7 }, (_, k) => `echo row${k};`), `export API_KEY=a1${"Q".repeat(8)}`, "Q".repeat(40), "echo row9"];
    const many = asks(rows.join("\n"));
    assert.ok(!many.includes("QQQQQQ") && !many.includes("row9"), many);
    assert.match(many, /echo row0; echo row1;/);
    // (rows of a command that are its own lines still read as one line, a path on the second one cut too)
    assert.equal(asks("cd /home/dev/project &&\nmake -C /srv/build/out all"), "Bash command: cd …/project && make -C …/out all");
  });
  test("no part of a credential the masking knows survives, wherever its slashes are and whatever path is around it", () => {
    // (seeded: the same cases every run)
    let seed = 0x865;
    const rand = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
    const pick = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[rand(alphabet.length)]).join("");
    const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    // (a value with slashes where the credential's own characters allow them, and at least one letter and one digit)
    const slashed = (n: number) => {
      const cs = [...pick(ALNUM, n)];
      for (let k = 1 + rand(3); k > 0; k--) cs[2 + rand(n - 4)] = "/";
      return `a1${cs.join("")}`;
    };
    const shapes: Array<() => { secret: string; command: string }> = [
      () => { const v = slashed(30 + rand(10)); return { secret: v, command: `export API_KEY=${v}` }; },
      () => { const v = slashed(30 + rand(10)); return { secret: v, command: `deploy --password=${v} /srv/app/run` }; },
      () => { const v = slashed(16 + rand(20)); return { secret: v, command: `curl -H "Authorization: Bearer ${v}" https://x.example/a/b` }; },
      () => { const v = slashed(16 + rand(20)); return { secret: v, command: `curl -H 'Authorization: Bearer ${v}' /opt/out/log` }; },
      () => { const v = `ghp_${pick(ALNUM, 24)}`; return { secret: v, command: `cat /home/dev/${v}/notes` }; },
      () => { const v = `sk-${pick(ALNUM, 20)}`; return { secret: v, command: `run --out=/var/tmp/${v} x` }; },
    ];
    // (a third of them drawn on two or three rows: the pane wrapped the command anywhere, inside the credential or at a space)
    const wrap = (command: string) => {
      let rows = command;
      for (let k = 1 + rand(2); k > 0; k--) {
        const at = 1 + rand(rows.length - 2);
        rows = rows[at] === " " ? `${rows.slice(0, at)}\n${rows.slice(at + 1)}` : `${rows.slice(0, at)}\n${rows.slice(at)}`;
      }
      return rows.replace(/\n{2,}/g, "\n").replace(/^\n|\n$/g, "");
    };
    for (let i = 0; i < 600; i++) {
      const { secret, command: whole } = shapes[i % shapes.length]!();
      const command = i % 3 === 2 ? wrap(whole) : whole;
      // (only what the masking itself knows as a credential: the cut and the wrap must not lose it)
      assert.ok(!redactText(whole).text.includes(secret), whole);
      const said = dialogSummary(on(bashQuestion({ command, description: "Run" })))!;
      assert.ok(said.includes("[hidden]"), `${command} -> ${said}`);
      const body = secret.replace(/^(?:ghp_|sk-)/, "");
      for (const part of body.split("/")) {
        for (let at = 0; at + 6 <= part.length; at++) {
          assert.ok(!said.includes(part.slice(at, at + 6)), `${command} -> ${said}: "${part.slice(at, at + 6)}" left`);
        }
      }
    }
  });
  test("a question it cannot split is named by its question; no question, nothing", () => {
    assert.equal(dialogSummary(`  ready\n${RULE}\n❯ hello\n${RULE}\n  ⏸ manual mode on\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel`), "Do you want to proceed?");
    assert.equal(dialogSummary(" Bash command\n   touch x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend"), "Bash command: touch x");
    assert.equal(dialogSummary(screenIn("  ⏸ manual mode on")), null);
  });
});

describe("reading Claude Code's input box", () => {
  test("empty, with or without its dimmed suggestion; typed; several lines; and no box at all", () => {
    assert.equal(inputBox(`  ready\n${RULE}\n\x1b[39m❯ \x1b[2mTry "fix lint errors"\x1b[0m\n${RULE}\n  ⏵⏵ auto mode on`), "empty");
    assert.equal(inputBox(`${RULE}\n\x1b[38;5;246m❯ \x1b[39m\n${RULE}`), "empty");
    assert.equal(inputBox(`${RULE}\n\x1b[39m❯ hello\n${RULE}`), "typed");
    assert.equal(inputBox(`${RULE}\n\x1b[39m❯ \x1b[2mTry\x1b[0m and more\n${RULE}`), "typed", "text after the suggestion is text");
    assert.equal(inputBox(`${RULE}\n❯ line one\n  line two\n${RULE}`), "typed");
    // A permission question: its options start with ❯ too, but no rule above and below a single line holds them.
    assert.equal(inputBox(" Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel"), "unknown");
    assert.equal(inputBox("$ ls\nfile\n$ "), "unknown");
    assert.equal(inputBox(`${RULE}\n❯ half a box`), "unknown");
  });

  test("the message loses every control character: nothing in it can act as a key or end the paste", () => {
    assert.equal(cleanInput("run it\r\nand then\rthis"), "run it\nand then\nthis");
    assert.equal(cleanInput("a\x1b[201~b\x07c\x00d\u0085e f"), "a[201~bcde\nf");
    assert.equal(cleanInput("\x1b[A\x03\x04"), "[A");
    assert.equal(cleanInput("tab\there\n\n\n"), "tab  here");
    assert.equal(cleanInput("中文 消息"), "中文 消息");
  });
});

/** Every permission mode Claude Code has (its own table), and the footer it draws for each. */
const MODES = Object.values(CLAUDE_MODE_INDICATORS);
const INDICATOR_OF = Object.fromEntries(Object.entries(CLAUDE_MODE_INDICATORS).map(([label, id]) => [id, label]));
const screenIn = (footer: string, box = "\x1b[39m❯ \x1b[2mTry \"fix lint errors\"\x1b[0m") => `  ready\n${RULE}\n${box}\n${RULE}\n${footer}`;

describe("the terminal's permission mode, and whether the agent's policy lets the phone type in it", () => {
  test("Claude Code's six modes are the ones it names (2.1.285 to 2.1.319)", () => {
    assert.deepEqual([...MODES].sort(), ["acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan"]);
  });

  test("read from the footer below the box, as Claude Code draws it for each mode; anything else is unknown", () => {
    // As 2.1.319 drew them in a real tmux pane.
    assert.equal(terminalMode(screenIn("\x1b[39m  \x1b[38;5;246m⏸ manual mode on · ? for shortcuts\x1b[39m")), "default");
    assert.equal(terminalMode(screenIn("\x1b[39m  \x1b[38;5;220m⏵⏵ auto mode on\x1b[38;5;246m (shift+tab to cycle) · ← for agents          ◐ medium · /effort")), "auto");
    for (const mode of MODES) {
      const sym = mode === "default" || mode === "plan" ? "⏸" : "⏵⏵";
      assert.equal(terminalMode(screenIn(`  \x1b[38;5;147m${sym} ${INDICATOR_OF[mode]} on\x1b[38;5;246m (shift+tab to cycle)\x1b[39m`)), mode, mode);
    }
    // No mode named (an older Claude Code, a notice in its place), two named, or no box at all: unknown.
    assert.equal(terminalMode(screenIn("  ? for shortcuts")), null);
    assert.equal(terminalMode(screenIn("  Press Ctrl-C again to exit")), null);
    assert.equal(terminalMode(screenIn("  ⏵⏵ accept edits on · ⏸ plan mode on")), null);
    assert.equal(terminalMode(" Do you want to proceed?\n ❯ 1. Yes\n   2. No\n  ⏸ manual mode on"), null);
    // Words in the box are not the footer.
    assert.equal(terminalMode(screenIn("  ? for shortcuts", "❯ please turn bypass permissions on")), null);
  });

  test("a conversation's name in the rule above the box (/rename) is still the box: empty, typed and the mode read as without it", () => {
    const named = (box: string, footer: string) => `  ready\n${"─".repeat(50)} clean ─\n${box}\n${"─".repeat(60)}\n${footer}`;
    assert.equal(inputBox(named("❯ ", "  ⏵⏵ bypass permissions on (shift+tab to cycle)")), "empty");
    assert.equal(inputBox(named("❯ half typed", "  ⏸ manual mode on")), "typed");
    assert.equal(terminalMode(named("❯ ", "  ⏵⏵ bypass permissions on (shift+tab to cycle)")), "bypassPermissions");
    // A rule is still dashes on both sides of the name: a line of words with dashes in it is not.
    assert.equal(inputBox(`  ready\n─── not a rule, words\n❯ \n${"─".repeat(60)}\n  ⏸ manual mode on`), "unknown");
  });
  test("the modes in which a message typed from the phone runs without asking are the ones Claude Code names so", () => {
    assert.deepEqual([...MODES_THAT_DO_NOT_ASK].sort(), ["acceptEdits", "auto", "bypassPermissions", "dontAsk"]);
    for (const m of MODES_THAT_DO_NOT_ASK) assert.ok(MODES.includes(m), m);
  });
  test("Claude Code's prompt suggestion in an empty box is not someone typing: dim on every row it wraps to, the cursor reversed on its first character (release line, #503 acceptance)", () => {
    const boxed = (...rows: string[]) => `  ready\n${RULE}\n${rows.join("\n")}\n${RULE}\n  ⏵⏵ bypass permissions on`;
    // (as Claude Code 2.1.322 draws one, measured: `❯\u00a0` then the suggestion dim)
    assert.equal(inputBox(boxed("\x1b[39m❯\u00a0\x1b[2mReply with exactly one line: ACC-SUGG-TWO.\x1b[0m")), "empty");
    assert.equal(inputBox(boxed("\x1b[39m❯ \x1b[2mReply with exactly one line: ACC503-P2-\x1b[0m", "  \x1b[2mBEFORE-RECONNECT\x1b[0m")), "empty", "a suggestion wrapped to two rows");
    assert.equal(inputBox(boxed("\x1b[39m❯ \x1b[7mR\x1b[27m\x1b[2meply with exactly one line\x1b[0m")), "empty", "the cursor on its first character");
    assert.equal(inputBox(boxed("\x1b[39m❯ \x1b[7mR\x1b[27meply typed by someone")), "typed", "the cursor on real text");
    assert.equal(inputBox(boxed("\x1b[39m❯ \x1b[2mdim\x1b[0m", "  typed below")), "typed", "a real row under a dim one");
    assert.equal(inputBox(boxed("\x1b[39m❯ ", "  ")), "typed", "blank rows are someone's line breaks");
  });

  test("a queued message found in a prompt Claude Code joined from its queue: only as whole lines, never a part of someone else's line (codex r9 on #648)", () => {
    assert.equal(wholeLinesOf("first one\nfrom the phone\nthird", "from the phone"), true);
    assert.equal(wholeLinesOf("first one\n\n  line a\n  line b", "line a\nline b"), true, "a message of several lines");
    assert.equal(wholeLinesOf("latest test results", "test"), false, "a part of a line");
    assert.equal(wholeLinesOf("run the test now\nmore", "test"), false);
    assert.equal(wholeLinesOf("line a\nother\nline b", "line a\nline b"), false, "not a run of lines");
  });

  test("a pasted message is told in the prompt Claude Code recorded for it, however that prompt wraps and spaces it", () => {
    // What the phone sent: several lines with CRLF line breaks, trailing spaces and Chinese text, about 1 KB.
    const phone = "标题：构建流水线的问题\r\n\r\n两位同事的 runner 说明 \r\n\r\n\r\n1. 第一条：镜像 FROM example/base:v1.x 的 runner 了 \r\n\r\n\r\n" +
      "2. 路径 /data/runners/<workload> 报 Permission denied\r\n\r\n\r\n3. exec 进去以后 ENV 里的 HOME 不对".repeat(4);
    const pasted = cleanInput(phone);
    // As Claude Code 2.1.299 recorded such a message in a real session's transcript, and 2.1.327 records it in a tmux pane.
    const recorded = `\n\n<pasted_content id="9a55">\n${pasted}\n</pasted_content id="9a55">\n`;
    assert.equal(echoOf(recorded, pasted), true, "the wrapped prompt, as the transcript holds it");
    const [u] = transcriptUpdates(JSON.stringify({ type: "user", promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: recorded } }));
    assert.equal(echoOf(String((u!.update.content as { text: string }).text), pasted), true, "and as the transcript reader passes it on");
    assert.equal(echoOf(recorded, phone), true, "CRLF line breaks are line breaks");
    // (Claude Code 2.1.327 records a pasted tab as four spaces; the phone's tab is pasted as two)
    assert.equal(echoOf(`\n\n<pasted_content id="faba">\nline one    tab\nline two\n</pasted_content id="faba">\n`, cleanInput("line one\ttab\nline two")), true);
    assert.equal(echoOf("cafe\u0301 \u200bmenu", "café menu"), true, "one Unicode form, no invisible characters");
    assert.equal(echoOf(recorded, `${pasted} and more`), false, "other words");
    assert.equal(echoOf(`\n\n<pasted_content id="9a55">\nfirst line\n</pasted_content id="9a55">\n`, "first line\nsecond line"), false, "a part of it");
    assert.equal(echoOf("[Pasted text #1 +3 lines]", "a\nb\nc\nd"), false, "a placeholder is not the words");
  });

  test("a question or a menu on the screen: under the box, or in its place; the agent's words above the box are not one", () => {
    assert.equal(dialogOnScreen(screenIn("  ⏵⏵ bypass permissions on · 1 shell · esc to interrupt")), false, "a running turn is not a question");
    assert.equal(dialogOnScreen(screenIn("  ⏸ manual mode on\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel", "❯ hello")), true);
    assert.equal(dialogOnScreen(" Bash command\n   touch x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend"), true, "in place of the box");
    assert.equal(dialogOnScreen(`● Do you want to proceed? Esc to cancel\n${screenIn("  ⏸ manual mode on")}`), false);
  });
  test("a message that would run a shell command (!) or a slash command (/) there is not a prompt", () => {
    for (const t of ["!rm -rf ~", "  !ls", "/permissions", " /add-dir /", "/clear\nmore"]) assert.equal(actsAsCommand(t), true, t);
    for (const t of ["/ compact", "/", "/apps:web", "/apps/web:deploy", "/a/b.ts:12 fails", "!// x", "!/usr/bin/x"]) assert.equal(actsAsCommand(t), true, t);
    for (const t of ["hello", "what does ! do", "a/b", "# heading"]) assert.equal(actsAsCommand(t), false, t);
  });
  test("code with a comment first and a file's path are prompts", () => {
    for (const t of ["/shared/reports/a.md", "/usr/bin/x fails here", "/tmp/", "/shared/a.md\n/shared/b.md\ncompare them", "// pause 2h\nbreak;", "  // x", "//compact", "/// permissions", "/* permissions */ int a;", "/**\n * doc\n */"]) {
      assert.equal(actsAsCommand(t), false, t);
    }
  });
});

describe("the owner's switch", () => {
  const agent = (extra: string, preset = "claude-attach") => `[[agents]]\nid = "a"\npreset = "${preset}"\nroots = ["/tmp"]\n${extra}\n`;
  test("on by default with tmux from PATH; off with terminal_input = false; only for an attach agent, only a boolean", () => {
    assert.deepEqual(parseConfig(agent("")).agents[0]!.attach, { cli: "claude", tmux: "tmux" });
    assert.deepEqual(parseConfig(agent('tmux_cli = "/opt/bin/tmux"')).agents[0]!.attach, { cli: "claude", tmux: "/opt/bin/tmux" });
    assert.deepEqual(parseConfig(agent("terminal_input = false")).agents[0]!.attach, { cli: "claude", tmux: null });
    assert.throws(() => parseConfig(agent('terminal_input = "yes"')), (e: unknown) => e instanceof ConfigError && /terminal_input must be true or false/.test(e.message));
    assert.throws(() => parseConfig(agent("terminal_input = true", "codex")), (e: unknown) => e instanceof ConfigError && /terminal_input only applies to an agent made from the claude or claude-attach preset/.test(e.message));
    assert.throws(() => parseConfig(agent('tmux_cli = "tmux"', "codex")), (e: unknown) => e instanceof ConfigError && /tmux_cli only applies/.test(e.message));
  });

  test("on a plain claude agent it is the setting of the agent derived from it for the conversations already there", () => {
    const derived = (extra: string) => parseConfig(agent(extra, "claude")).agents.find((a) => a.id === "a-sessions")!;
    assert.deepEqual(derived("").attach, { cli: "claude", tmux: "tmux" });
    // Honoured, not a config problem: the derived agent only watches a conversation open in a terminal.
    assert.deepEqual(derived("terminal_input = false").attach, { cli: "claude", tmux: null });
    assert.deepEqual(derived('tmux_cli = "/opt/bin/tmux"').attach, { cli: "claude", tmux: "/opt/bin/tmux" });
    assert.equal(parseConfig(agent("terminal_input = false", "claude")).agents.find((a) => a.id === "a")!.attach, null, "the claude agent itself attaches nothing");
    assert.throws(() => parseConfig(agent('terminal_input = "no"', "claude")), (e: unknown) => e instanceof ConfigError && /terminal_input must be true or false/.test(e.message));
  });
});

describe("typing into a terminal, through a real tmux", { skip: NO_TMUX }, () => {
  test("the pane is found and proven from the process, and typing waits for an empty box", async () => {
    const work = tmpdir("cc-work-");
    const claudeDir = tmpdir("cc-claude-");
    const t = terminal(work, claudeDir);
    // (Once the stand-in draws its box: until the pane's process has started, it still has the tmux server's environment.)
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const found = await findPane(t.pid, "tmux");
    assert.ok(found.ok, JSON.stringify(found));
    assert.equal(found.pane.socket, t.socket);
    assert.equal(found.pane.pane, "%0");
    // Not a process outside tmux, nor one that only claims this pane in its environment (it does not run in it).
    const outside = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { PATH: process.env.PATH ?? "" } });
    const forged = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { PATH: process.env.PATH ?? "", TMUX: `${t.socket},1,0`, TMUX_PANE: "%0" } });
    try {
      await until("both to start", () => fs.existsSync(`/proc/${outside.pid}/environ`) && fs.existsSync(`/proc/${forged.pid}/environ`));
      assert.deepEqual(await findPane(outside.pid!, "tmux"), { ok: false, why: "the terminal is not a tmux pane" });
      assert.deepEqual(await findPane(forged.pid!, "tmux"), { ok: false, why: "the tmux pane it names does not run that process" });
    } finally {
      outside.kill("SIGKILL");
      forged.kill("SIGKILL");
    }
    const input = new TerminalInput(found.pane, tmuxRunner("tmux", t.socket));
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    assert.deepEqual(await input.readiness(), { ready: true, mode: "default" });
    t.setMode("bypassPermissions");
    await until("the footer names the new mode", () => terminalMode(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "bypassPermissions");
    assert.deepEqual(await input.readiness(), { ready: true, mode: "bypassPermissions" });
    t.setMode("default");
    t.tmux("send-keys", "-t", "%0", "-l", "half-typed");
    await until("the half-typed text", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "typed");
    assert.deepEqual(await input.readiness(), { ready: false, why: "typing" });
    t.tmux("send-keys", "-t", "%0", "C-u");
    await until("an empty box again", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    await input.type("hello from the phone");
    await until("the prompt in the transcript", () => typed(t.transcript).includes("hello from the phone"));
  });

  test("a run of a single prompt started from a pane is only watched: a message for it is not typed into that pane", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "Read the notes", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    fs.mkdirSync(path.join(h.attachDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(h.attachDir, "sessions", `${t.pid}.json`),
      JSON.stringify({ pid: t.pid, sessionId: REF, status: "idle", kind: "interactive", entrypoint: "sdk-cli", procStart: processStart(t.pid), pidDomain: localPidDomain() }));
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    await h.online();
    const sid = await h.attach(REF);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.deepEqual([started.read_only, started.input], [true, undefined], JSON.stringify(started));
    h.prompt(sid, "for the run");
    assert.equal((await h.turnEnd(sid)).data.error, "read_only_live_session");
    assert.deepEqual(typed(t.transcript), []);
  });

  test("two messages from Claw are typed into the terminal as the person's own prompts, and the replies come back", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    // The heartbeat says it can be typed into.
    await h.online();
    await h.claw.until("a heartbeat that offers typing", () => [...h.claw.heartbeats].reverse().find((b) =>
      b.agents[0].capabilities.terminal_input === true && b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.input === "terminal"));

    const sid = await h.attach(REF);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.deepEqual([started.read_only, started.live_terminal, started.input, started.attached], [undefined, true, "terminal", true]);
    assert.ok(!h.adapterLog().some((l) => l.method === "session/resume" || l.method === "session/prompt"), "no second agent on the conversation");

    const one = h.prompt(sid, "first message");
    const end1 = await h.turnEnd(sid, 1);
    assert.deepEqual([end1.data.stopReason, end1.data.cmd_seq, end1.data.error], ["end_turn", one, undefined]);
    await h.claw.until("the reply", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "echo: first message"));

    // Several lines, and characters that would be keys: one prompt, typed as text.
    const two = h.prompt(sid, "second\nmessage\x1b[201~\x07 end\r\n");
    const end2 = await h.turnEnd(sid, 2);
    assert.deepEqual([end2.data.stopReason, end2.data.cmd_seq], ["end_turn", two]);
    assert.deepEqual(typed(t.transcript), ["first message", "second\nmessage[201~ end"]);
    await h.claw.until("the second reply", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "echo: second\nmessage[201~ end"));
    // Its own prompts are not sent back as news; what was typed at the terminal is, and nothing is marked read-only.
    assert.ok(!h.claw.eventsOf(sid, "user_message_chunk").some((e) => !e.data.replay && /first message|second/.test(e.data.update.content.text)));
    assert.ok(!h.claw.eventsOf(sid).some((e) => e.data.read_only === true));

    // Someone is typing at the terminal: the message waits, and the phone is told why; once the box is empty it goes.
    t.tmux("send-keys", "-t", "%0", "-l", "the person types");
    await until("their text", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "typed");
    const three = h.prompt(sid, "third");
    // (its own notice: an earlier message may have had one of its own while the screen was being redrawn, terminal_state_unknown)
    const queued = await h.claw.until("the queue notice", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === three));
    assert.deepEqual([queued.data.reason, queued.data.cmd_seq], ["terminal_typing", three]);
    assert.ok(!typed(t.transcript).includes("third"), "not typed over their text");
    t.tmux("send-keys", "-t", "%0", "C-u");
    const end3 = await h.turnEnd(sid, 3);
    assert.deepEqual([end3.data.stopReason, end3.data.cmd_seq], ["end_turn", three]);
    assert.deepEqual(typed(t.transcript), ["first message", "second\nmessage[201~ end", "third"]);

    // The terminal's own prompt reaches the phone as the person's words.
    t.tmux("send-keys", "-t", "%0", "-l", "typed at the terminal");
    t.tmux("send-keys", "-t", "%0", "Enter");
    await h.claw.until("the terminal's prompt", () => h.claw.eventsOf(sid, "user_message_chunk").find((e) => e.data.update.content.text === "typed at the terminal"));

    // The trail: one record per message typed, its size and a digest, never its words.
    const trail = h.audit().filter((a) => a.kind === "terminal_input");
    assert.equal(trail.length, 3);
    assert.deepEqual(trail.map((a) => a.length), [13, 23, 5]);
    assert.ok(trail.every((a) => a.pid === t.pid && a.pane === "%0" && typeof a.sha256 === "string"));
    assert.ok(!JSON.stringify(h.audit()).includes("first message"), "the words are not in the trail");
    // The terminal switches to another conversation (`/resume` there): a message for this one is not typed into it.
    const row = JSON.parse(fs.readFileSync(t.row, "utf8"));
    fs.writeFileSync(t.row, JSON.stringify({ ...row, sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", status: "idle" }));
    const four = h.prompt(sid, "fourth");
    const refused = await h.claw.until("the refusal", () => h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.cmd_seq === four));
    assert.equal(refused.data.reason, "terminal_switched");
    assert.ok(!typed(t.transcript).includes("fourth"), "not typed into the other conversation");
    fs.writeFileSync(t.row, JSON.stringify(row));
    // A mode change is the terminal's.
    h.claw.issue("set_mode", sid, { mode_id: "plan" });
    const rejected = await h.claw.until("the mode change refused", () => h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.type === "set_mode"));
    assert.equal(rejected.data.reason, "terminal_session");
  });

  test("a message of several lines, which Claude Code shows as `[Pasted text #1 +k lines]` and records as a <pasted_content> block, is confirmed by its turn, never 'unconfirmed'", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalEchoMs: 1_500 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_PASTE_REF: "1" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const text = "Quoted your earlier reply:\n> the terminal said something\n\nis this expected?";
    const seq = h.prompt(sid, text);
    const end = await h.turnEnd(sid, 1);
    assert.deepEqual([end.data.stopReason, end.data.cmd_seq, end.data.error], ["end_turn", seq, undefined]);
    assert.match(typed(t.transcript).at(-1)!, /^\n\n<pasted_content id="[0-9a-f]+">\nQuoted your earlier reply:/, "recorded as Claude Code records a paste");
    assert.ok(!h.claw.eventsOf(sid, "user_message_chunk").some((e) => !e.data.replay && /Quoted your earlier reply/.test(e.data.update.content.text)), "its own prompt is not news");
  });

  test("a pasted message the terminal records in words that do not match is followed as the next prompt after its Enter: its reply comes back and its turn ends uncertain, never 'unconfirmed'", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalEchoMs: 1_500 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 2_500, { FAKE_PASTE_REF: "placeholder" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "第一行\r\nsecond line\r\n\r\nthird line");
    const end = await h.turnEnd(sid, 1);
    assert.deepEqual([end.data.stopReason, end.data.cmd_seq, end.data.error, end.data.input_unconfirmed], ["end_turn", seq, undefined, true]);
    assert.deepEqual(typed(t.transcript).slice(-1), ["[Pasted text #1 +3 lines]"], "recorded as the box showed it");
    // Its turn ran longer than the echo wait: the reply came within the turn, and what the terminal recorded is shown as it is.
    const reply = h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "echo: [Pasted text #1 +3 lines]");
    assert.ok(reply && reply.seq < end.seq, "the reply is the turn's");
    assert.ok(h.claw.eventsOf(sid, "user_message_chunk").some((e) => e.data.update.content.text === "[Pasted text #1 +3 lines]"));
    assert.ok(!h.claw.eventsOf(sid, "turn_end").some((e) => e.data.error === "terminal_input_unconfirmed"));
    assert.ok(h.audit().some((a) => a.kind === "terminal_input_uncertain" && a.cmd_id === end.data.cmd_id));
  });

  test("a prompt taken as the message's whose turn ended before the echo wait did ends the message's turn at once, by that end, not by a later idle look", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      // (no idle look ends it here: an hour of idle is needed, as a terminal whose state cannot be read never gives one)
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 3_600_000, terminalEchoMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_PASTE_REF: "placeholder" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "line one\nline two");
    const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 10_000);
    assert.deepEqual([end.data.stopReason, end.data.error, end.data.input_unconfirmed], ["end_turn", undefined, true]);
  });

  test("a prompt the terminal records only after the echo wait: the turn ends unconfirmed, and the prompt and its reply still reach the phone", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 60_000, terminalEchoMs: 1_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_PASTE_REF: "1", FAKE_RECORD_LAG_MS: "2500" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "late one\nsecond line");
    const end = await h.turnEnd(sid, 1);
    assert.deepEqual([end.data.stopReason, end.data.cmd_seq, end.data.error], ["error", seq, "terminal_input_unconfirmed"]);
    // What the terminal does next is still passed on: the prompt as it went in, then the reply.
    const prompt = await h.claw.until("the late prompt", () => h.claw.eventsOf(sid, "user_message_chunk").find((e) => e.data.update.content.text === "late one\nsecond line"));
    const reply = await h.claw.until("the reply", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "echo: [Pasted text #1 +1 lines]"));
    assert.ok(end.seq < prompt.seq && prompt.seq < reply.seq);
  });

  test("a message held in a terminal's queue (someone typing in the box) keeps the connector from upgrading itself until it went in and its turn ended", async () => {
    const work = tmpdir("cc-work-");
    const home = tmpdir();
    const { up, preflights } = stubUpgrader(resolveDirs({ CLAW_CONNECTOR_HOME: home } as NodeJS.ProcessEnv), { idleMs: 150, retryMs: 300 });
    const h = await Harness.create({
      home, work, upgrade: up, version: "1.0.0", start: false, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const ended = h.start();
    let result: string | null = null;
    void ended.then((r) => { result = r; });
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    await h.online();
    const sid = await h.attach(REF);
    t.tmux("send-keys", "-t", "%0", "-l", "the person types");
    await until("their text", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "typed");
    const seq = h.prompt(sid, "held");
    await h.claw.until("the queue notice", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq && e.data.reason === "terminal_typing"));
    // Only the session's queue holds it: no turn has begun for it, nothing waits for an approval, the stream is open.
    assert.equal(h.turnEnds(sid).length, 0);
    // Claw recommends a newer version only now.
    const hbs = h.claw.heartbeats.length;
    h.claw.connectorVersions = { minimum: "1.0.0", recommended: "1.0.1" };
    await h.claw.until("a heartbeat that says it waits for idle", () => h.claw.heartbeats.slice(hbs).some((b) => b.agents[0].capabilities.auto_upgrade?.state === "waiting_idle"));
    await sleep(1500);
    assert.equal(result, null, "no upgrade while a message waits in the terminal's queue");
    assert.deepEqual(preflights, []);
    assert.equal(h.connector.upgradeTarget, null);
    t.tmux("send-keys", "-t", "%0", "C-u");
    const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.equal(end.data.stopReason, "end_turn");
    assert.equal(await ended, "upgrade");
    assert.deepEqual(preflights, ["1.0.1"]);
  });

  test("a phone cancel that stops its message's turn before any answer: Claude Code puts the message back in the box, it is taken out again, and the next message goes in at once", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const escs = path.join(tmpdir("cc-esc-"), "escs");
    const t = terminal(work, h.attachDir, 8_000, { FAKE_ESC_REWIND: "1", FAKE_PASTE_REF: "1", FAKE_ESC_FILE: escs });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    for (const [n, text] of [[1, "summarise the three issues in one line each"], [2, "a long one\nwith a second line\nand a third"]] as const) {
      const seq = h.prompt(sid, text);
      await until("its turn running", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"), 10_000);
      // (once the connector has read the turn's start, its own: the cancel stops it with Esc)
      await new Promise((r) => setTimeout(r, 1_000));
      h.claw.issue("cancel", sid);
      const end = await h.claw.until("the cancelled end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 10_000);
      assert.equal(end.data.stopReason, "cancelled");
      await until("the Esc", () => fs.existsSync(escs) && fs.readFileSync(escs, "utf8").split("\n").filter(Boolean).length === n, 5_000);
      await until("the message taken out of the box again", () => h.audit().filter((a) => a.kind === "terminal_own_text_cleared" && a.why === "stopped").length === n, 5_000);
      assert.equal(inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")), "empty");
    }
    // The next message is not held as if someone were typing: it goes in and is answered.
    const next = h.prompt(sid, "next one");
    // (its turn takes the stand-in's 8 s of work)
    const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === next), 20_000);
    assert.deepEqual([end.data.stopReason, end.data.cmd_seq], ["end_turn", next]);
    assert.ok(!h.claw.eventsOf(sid, "terminal_input_queued").some((e) => e.data.reason === "terminal_typing"), "never held as typing");
  });

  test("the same words sent again right after a cancel whose Esc put nothing back are typed and submitted, never taken for the stopped message", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const escs = path.join(tmpdir("cc-esc-"), "escs");
    // (no FAKE_ESC_REWIND: the Esc stops a turn whose answer had begun, and the box stays empty)
    const t = terminal(work, h.attachDir, 4_000, { FAKE_ESC_FILE: escs });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "please summarise");
    await until("its turn running", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"), 10_000);
    await new Promise((r) => setTimeout(r, 1_000));
    h.claw.issue("cancel", sid);
    await h.claw.until("the cancelled end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 10_000);
    const two = h.prompt(sid, "please summarise");
    const end = await h.claw.until("the second's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === two), 20_000);
    assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["please summarise", "please summarise"]);
    assert.ok(!h.audit().some((a) => a.kind === "terminal_own_text_cleared"), "nothing was taken out");
  });

  test("what the person types into the box right after a phone cancel stops a turn is left there: only the stopped message itself is taken out", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const escs = path.join(tmpdir("cc-esc-"), "escs");
    // (no FAKE_ESC_REWIND: the Esc stops a turn whose answer had begun, and the box stays the person's)
    const t = terminal(work, h.attachDir, 4_000, { FAKE_ESC_FILE: escs });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "please summarise");
    await until("its turn running", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"), 10_000);
    await new Promise((r) => setTimeout(r, 1_000));
    h.claw.issue("cancel", sid);
    await until("the Esc", () => fs.existsSync(escs), 5_000);
    t.tmux("send-keys", "-t", "%0", "-l", "my own words");
    await h.claw.until("the cancelled end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 10_000);
    await new Promise((r) => setTimeout(r, 4_000));
    assert.ok(t.tmux("capture-pane", "-p", "-t", "%0").includes("my own words"), "their text left as it is");
    assert.ok(!h.audit().some((a) => a.kind === "terminal_own_text_cleared"));
  });

  test("a terminal that takes the Enter 5 s late: the message is waited for, never said to have failed while it runs", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_ENTER_LAG_MS: "5000" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "from the phone");
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 25_000);
    assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["from the phone"], "submitted once");
    assert.deepEqual(h.claw.eventsOf(sid, "command_rejected"), []);
  });

  test("a message refused with its text left in the box (its Enter lost) is taken out at once, so the next one goes in, never held as someone typing; the same words typed by the person later are theirs", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalShowMs: 4_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    // (every Enter for the first message is lost: it is refused with its text in the box)
    const t = terminal(work, h.attachDir, 300, { FAKE_ENTER_IGNORE: "4" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "first message");
    const end1 = await h.claw.until("the first one refused", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 15_000);
    assert.deepEqual([end1.data.stopReason, end1.data.error], ["error", "terminal_input_failed"]);
    await until("its text taken out of the box again", () => h.audit().some((a) => a.kind === "terminal_own_text_cleared" && a.why === "refused"), 5_000);
    assert.equal(inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")), "empty");
    const two = h.prompt(sid, "second message");
    const end2 = await h.claw.until("the second's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === two), 15_000);
    assert.deepEqual([end2.data.stopReason, end2.data.error], ["end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["second message"], "the refused one was never submitted");
    assert.ok(!h.claw.eventsOf(sid, "terminal_input_queued").some((e) => e.data.cmd_seq === two));
    // The same words as either message, typed by the person afterwards, are theirs: waited for, never taken out.
    for (const [n, words] of [[3, "first message"], [4, "second message"]] as const) {
      t.tmux("send-keys", "-t", "%0", "C-u");
      t.tmux("send-keys", "-t", "%0", "-l", words);
      await until("their text", () => t.tmux("capture-pane", "-p", "-t", "%0").includes(words));
      const seq = h.prompt(sid, `message ${n}`);
      const queued = await h.claw.until("the queue notice", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
      assert.equal(queued.data.reason, "terminal_typing");
      await new Promise((r) => setTimeout(r, 1_000));
      assert.ok(t.tmux("capture-pane", "-p", "-t", "%0").includes(words), "their text left as it is");
      h.claw.issue("cancel", sid);
      await h.claw.until("the waiting one dropped", () => h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.cmd_seq === seq));
    }
    assert.equal(h.audit().filter((a) => a.kind === "terminal_own_text_cleared").length, 1);
  });

  test("a message taken as the person's prompt's when its own came late is the matching one's once that comes", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalEchoMs: 1_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    // (the phone's prompt is recorded 3 s after its Enter, well after the echo wait; the person's comes in between)
    const t = terminal(work, h.attachDir, 300, { FAKE_RECORD_LAG_MS: "3000" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    await until("the Enter taken", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("Working"), 10_000);
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "user", sessionId: REF, timestamp: new Date().toISOString(), promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: "the person's own prompt" } })}\n`);
    await until("taken as that prompt's, uncertain", () => h.audit().some((a) => a.kind === "terminal_input_uncertain"), 5_000);
    const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.deepEqual([end.data.stopReason, end.data.error, end.data.input_unconfirmed], ["end_turn", undefined, undefined]);
    assert.ok(h.audit().some((a) => a.kind === "terminal_input_confirmed_late"));
    assert.ok(!h.claw.eventsOf(sid, "user_message_chunk").some((e) => e.data.update.content.text === "from the phone"), "its own prompt is not news");
  });

  test("a person's prompt the terminal records before the phone's Enter, or while Claude Code holds the phone's message queued, is never taken as the phone's", async () => {
    const person = (file: string, content: string) => fs.appendFileSync(file, `${JSON.stringify({ type: "user", sessionId: REF, timestamp: new Date().toISOString(), promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content } })}\n`);
    {
      // Before the Enter: a question holds it, and a prompt of the person's is recorded meanwhile.
      const work = tmpdir("cc-work-");
      const h = await Harness.create({
        work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
        attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
      });
      hs.push(h);
      const dir = tmpdir("cc-dialog-");
      const dismiss = path.join(dir, "dismiss");
      const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: path.join(dir, "approved"), FAKE_DIALOG_DISMISS: dismiss });
      h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
      await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
      const sid = await h.attach(REF);
      const seq = h.prompt(sid, "from the phone");
      await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
      person(t.transcript, "a prompt of the person's");
      await h.claw.until("theirs shown as theirs", () => h.claw.eventsOf(sid, "user_message_chunk").find((e) => e.data.update.content.text === "a prompt of the person's"));
      fs.writeFileSync(dismiss, "");
      const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
      assert.deepEqual([end.data.stopReason, end.data.input_unconfirmed], ["end_turn", undefined]);
    }
    {
      // Queued behind the person's running turn: a prompt of the person's recorded meanwhile is not the phone's either.
      const work = tmpdir("cc-work-");
      const h = await Harness.create({
        work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
        attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "assistant", updatedAt: "2026-11-10T03:00:00.000Z" }] },
      });
      hs.push(h);
      const t = terminal(work, h.attachDir, 300, { FAKE_BUSY_MS: "4000" });
      h.setLive([{ pid: t.pid, sessionId: REF, status: "busy", cwd: work }]);
      await until("its turn running on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"));
      const sid = await h.attach(REF);
      const seq = h.prompt(sid, "queued one");
      await until("the message queued by Claude Code", () => queuedIn(t.transcript).includes("queued one"), 8_000);
      await h.claw.until("held by the terminal", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq && e.data.held === "terminal"));
      person(t.transcript, "another prompt of the person's");
      const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 20_000);
      assert.deepEqual([end.data.stopReason, end.data.input_unconfirmed], ["end_turn", undefined]);
      assert.ok(typed(t.transcript).includes("queued one"));
    }
  });

  test("a person's prompt recorded after the phone's Enter but before the phone's own is not taken for it: the phone's, matching, is", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalEchoMs: 3_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    // (the phone's prompt is recorded 800 ms after its Enter; the person's comes in between)
    const t = terminal(work, h.attachDir, 300, { FAKE_RECORD_LAG_MS: "800" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    await until("the Enter taken", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("Working"), 10_000);
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "user", sessionId: REF, timestamp: new Date().toISOString(), promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: "the person's own prompt" } })}\n`);
    const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.deepEqual([end.data.stopReason, end.data.error, end.data.input_unconfirmed], ["end_turn", undefined, undefined]);
    assert.ok(h.claw.eventsOf(sid, "user_message_chunk").some((e) => e.data.update.content.text === "the person's own prompt"), "theirs shown as theirs");
    assert.ok(!h.audit().some((a) => a.kind === "terminal_input_uncertain"));
  });

  test("a person's prompt recorded before the phone's Enter is not taken for the phone's message even when nothing matches in time: it ends unconfirmed", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000, terminalEchoMs: 1_500 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const dir = tmpdir("cc-dialog-");
    const dismiss = path.join(dir, "dismiss");
    // (a question holds the Enter; the phone's prompt is recorded only well after the echo wait)
    const t = terminal(work, h.attachDir, 300, { FAKE_DIALOG_FILE: path.join(dir, "approved"), FAKE_DIALOG_DISMISS: dismiss, FAKE_RECORD_LAG_MS: "4000" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    await h.claw.until("the notice that a question holds it", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === seq));
    fs.appendFileSync(t.transcript, `${JSON.stringify({ type: "user", sessionId: REF, timestamp: new Date().toISOString(), promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: "a prompt of the person's" } })}\n`);
    await h.claw.until("theirs shown as theirs", () => h.claw.eventsOf(sid, "user_message_chunk").find((e) => e.data.update.content.text === "a prompt of the person's"));
    fs.writeFileSync(dismiss, "");
    const end = await h.claw.until("its end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.deepEqual([end.data.stopReason, end.data.error, end.data.input_unconfirmed], ["error", "terminal_input_unconfirmed", undefined]);
  });

  test("a person's paste in the box that collapses to as many lines as the phone's last message is not taken for it", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_PASTE_REF: "1" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    h.prompt(sid, "line a\nline b\nline c");
    await h.turnEnd(sid, 1);
    // The person pastes three other lines: the box shows `[Pasted text #2 +2 lines]`, as it showed the phone's.
    t.tmux("set-buffer", "-b", "theirs", "their x\ntheir y\ntheir z");
    t.tmux("paste-buffer", "-p", "-d", "-b", "theirs", "-t", "%0");
    await until("their paste in the box", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("[Pasted text #2 +2 lines]"));
    const two = h.prompt(sid, "next from the phone");
    const queued = await h.claw.until("the queue notice", () => h.claw.eventsOf(sid, "terminal_input_queued").find((e) => e.data.cmd_seq === two));
    assert.equal(queued.data.reason, "terminal_typing");
    await new Promise((r) => setTimeout(r, 1_000));
    assert.ok(t.tmux("capture-pane", "-p", "-t", "%0").includes("[Pasted text #2 +2 lines]"), "their paste left as it is");
    assert.ok(!h.audit().some((a) => a.kind === "terminal_own_text_cleared"));
  });

  test("withdraw takes back a message waiting for the terminal and leaves the terminal alone: no Escape, nothing typed", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    await h.online();
    await h.claw.until("a heartbeat that offers typing and taking back", () => [...h.claw.heartbeats].reverse().find((b) =>
      b.agents[0].capabilities.withdraw === true && b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.input === "terminal"));
    const sid = await h.attach(REF);
    // Someone is typing at the terminal: the phone's message waits for it.
    t.tmux("send-keys", "-t", "%0", "-l", "the person types");
    await until("their text", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "typed");
    const one = h.prompt(sid, "from the phone");
    await h.claw.until("the queue notice", () => h.claw.eventsOf(sid, "terminal_input_queued")[0]);
    h.claw.issue("withdraw", sid, { cmd_id: "w-term" });
    const refused = await h.claw.until("the message taken back", () => h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.cmd_seq === one));
    assert.equal(refused.data.reason, "withdrawn");
    // Their text is still in the box (no Escape, no clearing), and once they send it the phone's message is never typed.
    assert.equal(inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")), "typed");
    t.tmux("send-keys", "-t", "%0", "Enter");
    await h.claw.until("the terminal's prompt", () => h.claw.eventsOf(sid, "user_message_chunk").find((e) => e.data.update.content.text === "the person types"));
    await new Promise((r) => setTimeout(r, 1_000));
    assert.ok(!typed(t.transcript).includes("from the phone"), "the message taken back is not typed");
    assert.equal(h.audit().filter((a) => a.kind === "terminal_input").length, 0);
    assert.equal(h.turnEnds(sid).length, 0, "nothing of the phone's ran, so nothing of it ended");
  });

  test("a row another pid domain left in the shared Claude directory does not stop typing into the local terminal", async () => {
    // (a dev container on a shared disk restarts; the rows of the processes killed with its earlier boot stay, in a domain
    // that is not this one, and nothing can tell them from a process on another machine)
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    fs.writeFileSync(path.join(h.attachDir, "sessions", "424242.json"), JSON.stringify({
      pid: 424242, sessionId: REF, status: "busy", kind: "interactive", cwd: work, procStart: "1", pidDomain: "linux:an-earlier-boot:pid:[4026531836]" }));
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    await h.online();
    await h.claw.until("a heartbeat that offers typing", () => [...h.claw.heartbeats].reverse().find((b) =>
      b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.input === "terminal"));
    const sid = await h.attach(REF);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.input, "terminal");
    const one = h.prompt(sid, "despite the old row");
    const end = await h.turnEnd(sid, 1);
    assert.deepEqual([end.data.stopReason, end.data.cmd_seq, end.data.error], ["end_turn", one, undefined]);
    assert.deepEqual(typed(t.transcript), ["despite the old row"]);
  });

  test("a restart during a typed message's turn ends that turn by name and never types the message again", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 60_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 4_000);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "a long one");
    await until("it is typed", () => typed(t.transcript).includes("a long one"));
    await h.stop();
    h.connect({ timing: { spectateMs: 20, spectateCheckMs: 60_000 } as never });
    h.start();
    const end = await h.claw.until("the turn ended by the restart", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq));
    assert.equal(end.data.error, "connector_restarted");
    await new Promise((r) => setTimeout(r, 1_500));
    assert.deepEqual(typed(t.transcript).filter((x) => x === "a long one").length, 1, "typed once, not again after the restart");
  });

  /** A typed session on an agent with `approval`, and one prompt per mode Claude Code has: typed, or refused by name. */
  const throughModes = async (approval: "ask" | "never") => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      ...(approval === "never" ? { approval, askMode: "bypassPermissions" } : { approval }),
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const out: Record<string, { typed: boolean; error?: string; reason?: string; mode?: unknown }> = {};
    for (const mode of [...MODES, "none"]) {
      t.setMode(mode);
      await until(`the footer for ${mode}`, () => terminalMode(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === (mode === "none" ? null : mode)
        && inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
      const words = `in ${mode}`;
      const seq = h.prompt(sid, words);
      const end = await h.claw.until(`the end of the prompt in ${mode}`, () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
      const rejected = h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.cmd_seq === seq);
      out[mode] = { typed: typed(t.transcript).includes(words), ...(end.data.error ? { error: end.data.error, reason: rejected?.data.reason, mode: rejected?.data.terminal_mode } : {}) };
    }
    t.setMode("default");
    // A shell command or a slash command is never typed, in any mode.
    const bang = h.prompt(sid, "!touch pwned");
    const r = await h.claw.until("the refusal", () => h.claw.eventsOf(sid, "command_rejected").find((e) => e.data.cmd_seq === bang));
    assert.equal(r.data.reason, "terminal_command_refused");
    assert.match(String(r.data.hint), /starts with ! or \//);
    assert.ok(!typed(t.transcript).includes("!touch pwned"));
    // Code with a comment first and a file's path are typed as they are.
    for (const words of ["// pause 2h\nbreak;", "/shared/reports/a.md is this right?"]) {
      const seq = h.prompt(sid, words);
      await h.claw.until(`the end of ${words}`, () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
      assert.ok(typed(t.transcript).some((said) => String(said).includes(words.split("\n")[0]!)), words);
      assert.equal(h.claw.eventsOf(sid, "command_rejected").some((e) => e.data.cmd_seq === seq), false, words);
    }
    return out;
  };

  // The terminal's mode is its owner's choice: whatever the agent's approval, a message is typed in every mode, and in a terminal
  // whose footer names none.
  for (const approval of ["ask", "never"] as const) {
    test(`approval "${approval}": typed in every mode Claude Code has, and where the footer names none`, async () => {
      const out = await throughModes(approval);
      assert.deepEqual(out, Object.fromEntries([...MODES, "none"].map((m) => [m, { typed: true }])));
    });
  }

  test("session_started names the terminal's mode, so the chat can say a message runs without asking", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "In the terminal", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir);
    t.setMode("bypassPermissions");
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("the bypass footer", () => terminalMode(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "bypassPermissions");
    const sid = await h.attach(REF);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.deepEqual([started.live_terminal, started.terminal_mode], [true, "bypassPermissions"]);
  });

  test("a conversation with a name in its rule (/rename) in bypass mode: typed at once, not held as an unreadable screen", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "clean", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_TITLE: "clean" });
    t.setMode("bypassPermissions");
    h.setLive([{ pid: t.pid, sessionId: REF, status: "idle", cwd: work }]);
    await until("an empty named box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    const sid = await h.attach(REF);
    const seq = h.prompt(sid, "from the phone");
    const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === seq), 15_000);
    assert.equal(end.data.error, undefined);
    assert.ok(typed(t.transcript).includes("from the phone"));
  });

  test("a terminal whose Claude Code says `shell` (idle at its prompt, background shells running) is typed into at once", async () => {
    // (Claude Code 2.1.32x: `shell` is `idle` with background shells; read as busy, the message waited until it was refused)
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
      attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "toolbox", updatedAt: "2026-11-07T10:00:00.000Z" }] },
    });
    hs.push(h);
    const t = terminal(work, h.attachDir, 300, { FAKE_IDLE_STATUS: "shell" });
    h.setLive([{ pid: t.pid, sessionId: REF, status: "shell", cwd: work }]);
    await until("an empty box", () => inputBox(t.tmux("capture-pane", "-p", "-e", "-t", "%0")) === "empty");
    await h.online();
    const hb = await h.claw.until("a heartbeat that offers typing", () => [...h.claw.heartbeats].reverse().find((b) =>
      b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.input === "terminal"));
    assert.equal(hb.agents[0].capabilities.resumable.find((r: any) => r.ref === REF).activity, "idle", "listed as idle at its prompt");
    const sid = await h.attach(REF);
    const one = h.prompt(sid, "from the phone");
    const end1 = await h.claw.until("the first turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 10_000);
    assert.deepEqual([end1.data.stopReason, end1.data.error], ["end_turn", undefined]);
    // and again after a turn of its own, which leaves the row at `shell`
    const two = h.prompt(sid, "and again");
    const end2 = await h.claw.until("the second turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === two), 10_000);
    assert.deepEqual([end2.data.stopReason, end2.data.error], ["end_turn", undefined]);
    assert.deepEqual(typed(t.transcript), ["from the phone", "and again"]);
    assert.ok(!h.claw.eventsOf(sid, "terminal_input_queued").some((e) => e.data.reason === "terminal_state_unknown"), "never held as a state it cannot read");
  });

  // The connector does not judge whether the terminal is busy: whatever Claude Code is doing, the message is typed at once;
  // one submitted while a turn runs is Claude Code's to queue, as one typed by the person at the terminal is.
  for (const c of [
    { name: "taken into the running turn at its next step (queued_command)", queue: "absorb" },
    { name: "taken once the running turn ends (dequeue, a turn of its own)", queue: "next" },
  ]) {
    test(`a terminal whose main turn runs: the message is typed at once, Claude Code queues it, and it is ${c.name}; its turn ends with the reply`, async () => {
      const work = tmpdir("cc-work-");
      const h = await Harness.create({
        work, timing: { spectateMs: 20, spectateCheckMs: 60_000, terminalIdleMs: 2_000 } as never,
        attach: { tmux: "tmux", sessions: [{ sessionId: REF, cwd: work, title: "assistant", updatedAt: "2026-11-10T03:00:00.000Z" }] },
      });
      hs.push(h);
      // (busy for hours with background agents, as an assistant session can be: its row never says idle; and a main turn of its own runs, `esc to interrupt`)
      const t = terminal(work, h.attachDir, 300, { FAKE_IDLE_STATUS: "busy", FAKE_BUSY_MS: "10000", FAKE_QUEUE: c.queue });
      h.setLive([{ pid: t.pid, sessionId: REF, status: "busy", cwd: work }]);
      await until("its turn running on the screen", () => t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"));
      const sid = await h.attach(REF);
      const t0 = Date.now();
      const one = h.prompt(sid, "from the phone");
      await until("the message queued by Claude Code", () => queuedIn(t.transcript).includes("from the phone"), 8_000);
      assert.ok(t.tmux("capture-pane", "-p", "-t", "%0").includes("esc to interrupt"), "typed while that turn still ran");
      assert.ok(Date.now() - t0 < 8_000, `typed in ${Date.now() - t0} ms`);
      const end = await h.claw.until("the turn's end", () => h.turnEnds(sid).find((e) => e.data.cmd_seq === one), 25_000);
      assert.deepEqual([end.data.stopReason, end.data.error], ["end_turn", undefined]);
      await h.claw.until("the reply", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "echo: from the phone"));
      // Never held back as busy: the phone is told once that Claude Code queued it behind the running turn, which only the terminal can take back.
      assert.deepEqual(h.claw.eventsOf(sid, "terminal_input_queued").filter((e) => e.data.cmd_seq === one).map((e) => [e.data.reason, e.data.held]),
        [["terminal_working", "terminal"]]);
      assert.ok(!h.claw.eventsOf(sid, "user_message_chunk").some((e) => e.data.update.content.text === "from the phone"), "its own echo is not news");
    });
  }
});
