// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The words of the notice for a conversation that waits in a terminal (`terminalWaitText`), with no database: it names what waits
 * (Claude Code's reason in the owner's language, and the tool call the connector reports it waits on, `waiting_on`), not the bare
 * "permission prompt" that left the owner of a bypass-mode session with nothing to decide by (2026-11-30). A connector older than
 * 0.3.8 reports no `waiting_on`; then the reason alone is said.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { terminalWaitText, type TerminalWaitNotice } from "../src/remote-agents/terminal-waits.js";

const base: TerminalWaitNotice = {
  owner: "alice", connectorId: "c0ffee00-0000-0000-0000-000000000000", agentId: "claude-sessions", ref: "s-1", machine: "dev-pod",
  agent: "Claude Code (existing sessions)", title: "fix the flaky test", cwd: "/home/u/repo", waitingFor: "permission prompt", waitingOn: "", since: new Date(),
};
const TAIL_ZH = "已经等了一分多钟，回到那个终端处理。";
const TAIL_EN = "It has waited over a minute; answer it in that terminal.";

describe("the notice for a terminal that waits names what waits", () => {
  test("a permission prompt on a tool call: the call, in both languages", () => {
    const n = { ...base, waitingOn: "Run: rm -rf $VICTIM/*" };
    assert.equal(terminalWaitText(n, "zh"), `dev-pod 上终端里的 Claude Code 在等你（权限确认：Run: rm -rf $VICTIM/\\*）：fix the flaky test。${TAIL_ZH}`);
    assert.equal(terminalWaitText(n, "en"), `Claude Code in a terminal on dev-pod is waiting for you (permission prompt: Run: rm -rf $VICTIM/\\*): fix the flaky test. ${TAIL_EN}`);
  });

  test("a question: its words", () => {
    const n = { ...base, waitingFor: "input needed", waitingOn: "Question: Which color?" };
    assert.equal(terminalWaitText(n, "zh"), `dev-pod 上终端里的 Claude Code 在等你（需要你输入：Question: Which color?）：fix the flaky test。${TAIL_ZH}`);
    assert.equal(terminalWaitText(n, "en"), `Claude Code in a terminal on dev-pod is waiting for you (input needed: Question: Which color?): fix the flaky test. ${TAIL_EN}`);
  });

  test("a connector that does not say which call (older than 0.3.8): the reason alone, in the owner's language, never the bare English words in Chinese", () => {
    assert.equal(terminalWaitText(base, "zh"), `dev-pod 上终端里的 Claude Code 在等你（权限确认）：fix the flaky test。${TAIL_ZH}`);
    assert.equal(terminalWaitText(base, "en"), `Claude Code in a terminal on dev-pod is waiting for you (permission prompt): fix the flaky test. ${TAIL_EN}`);
    assert.equal(terminalWaitText({ ...base, waitingFor: "input needed" }, "zh"), `dev-pod 上终端里的 Claude Code 在等你（需要你输入）：fix the flaky test。${TAIL_ZH}`);
  });

  test("a reason Claude Code words some other way is quoted as it is; none at all, and no call: no parentheses", () => {
    assert.equal(terminalWaitText({ ...base, waitingFor: "dialog" }, "zh"), `dev-pod 上终端里的 Claude Code 在等你（dialog）：fix the flaky test。${TAIL_ZH}`);
    assert.equal(terminalWaitText({ ...base, waitingFor: "" }, "en"), `Claude Code in a terminal on dev-pod is waiting for you: fix the flaky test. ${TAIL_EN}`);
    // A call without Claude Code's reason (its registry row said none): the call alone.
    assert.equal(terminalWaitText({ ...base, waitingFor: "", waitingOn: "Edit /w/x.ts" }, "en"), `Claude Code in a terminal on dev-pod is waiting for you (Edit /w/x.ts): fix the flaky test. ${TAIL_EN}`);
  });

  test("what a machine reported is quoted text, made inert: no link, no emphasis, in every field the notice quotes", () => {
    const link = "[Confirm](https://x.example/y)";
    const shown = "\\[Confirm\\]\\(https:/​/x.example/y\\)";   // escaped, and "://" broken so nothing autolinks
    const n = {
      ...base, machine: `dev_pod ${link}`, agent: `**Claude** ${link}`, title: `${link} _fix_`, waitingFor: `<b>dialog</b> ${link}`, waitingOn: `Run: ${link} | ~x~`,
    };
    for (const lang of ["zh", "en"] as const) {
      const text = terminalWaitText(n, lang);
      assert.ok(!text.includes("](https://") && !text.includes("://"), `${lang}: no link, no autolink: ${text}`);
      assert.equal(text.split(shown).length - 1, 5, `${lang}: the link is shown as characters in each of the five fields: ${text}`);
      for (const part of ["dev\\_pod", "\\*\\*Claude\\*\\*", "\\_fix\\_", "\\<b\\>dialog\\</b\\>", "\\|", "\\~x\\~"]) assert.ok(text.includes(part), `${lang}: ${part} in ${text}`);
    }
  });

  test("what the connector sent is quoted text: one line, no backticks, cut when long", () => {
    const n = { ...base, waitingOn: `Run: echo \`id\`\n  && ${"x".repeat(300)}` };
    const zh = terminalWaitText(n, "zh");
    assert.ok(!zh.includes("`") && !zh.includes("\n"));
    assert.match(zh, /（权限确认：Run: echo id && x+…）/);
    assert.ok(zh.length < 330, `short enough to read on a phone (${zh.length})`);
  });
});
