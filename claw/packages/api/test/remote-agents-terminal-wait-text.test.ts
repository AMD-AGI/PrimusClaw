// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The words of the notice for a conversation that waits in a terminal (`terminalWaitText`), with no database: it names what waits
 * (Claude Code's reason in the owner's language, and the tool call the connector reports it waits on, `waiting_on`), not the bare
 * "permission prompt" that left the owner of a bypass-mode session with nothing to decide by. A connector older than
 * 0.3.8 reports no `waiting_on`, and a newer one finds none when the call is not at the end of its transcript; then the reason alone
 * is said, with where to look (the terminal, and the command that attaches the chat to it) instead of a conversation's name alone.
 * What a machine reported is made inert as markup, but its parentheses are left plain: "Claude Code (dev pod, /home/u)" is not
 * shown as "Claude Code \(dev pod, /home/u\)".
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { inertMd } from "../src/assistant/inert-md.js";
import { terminalWaitText, type TerminalWaitNotice } from "../src/remote-agents/terminal-waits.js";

const base: TerminalWaitNotice = {
  owner: "alice", connectorId: "c0ffee00-0000-0000-0000-000000000000", agentId: "claude-sessions", ref: "s-1", machine: "dev-pod",
  agent: "Claude Code (existing sessions)", title: "fix the flaky test", cwd: "/home/u/repo", waitingFor: "permission prompt", waitingOn: "", since: new Date(),
};
const TAIL_ZH = "已经等了一分多钟，回到那个终端处理。";
const TAIL_EN = "It has waited over a minute; answer it in that terminal.";
/** When no call is known: where to look instead, and (a conversation listed by a ref long enough to attach by) the attach command. */
const BLIND_ZH = "已经等了一分多钟。这里看不到它具体在等什么，请打开那个终端查看。";
const BLIND_EN = "It has waited over a minute. The request itself is not visible from here: open the terminal to see it.";
const ATTACH_ZH = (cmd: string) => `已经等了一分多钟。这里看不到它具体在等什么，请打开那个终端查看，或发 ${cmd} 接入。`;
const ATTACH_EN = (cmd: string) => `It has waited over a minute. The request itself is not visible from here: open the terminal to see it, or send ${cmd} to attach.`;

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

  test("a connector that does not say which call (older than 0.3.8): the reason alone, in the owner's language, and where to look", () => {
    // (a ref too short to attach by: only the terminal is named)
    assert.equal(terminalWaitText(base, "zh"), `dev-pod 上终端里的 Claude Code 在等你（权限确认）：fix the flaky test。${BLIND_ZH}`);
    assert.equal(terminalWaitText(base, "en"), `Claude Code in a terminal on dev-pod is waiting for you (permission prompt): fix the flaky test. ${BLIND_EN}`);
    assert.equal(terminalWaitText({ ...base, waitingFor: "input needed" }, "zh"), `dev-pod 上终端里的 Claude Code 在等你（需要你输入）：fix the flaky test。${BLIND_ZH}`);
  });

  test("no call known, and the conversation can be attached by its ref: the terminal, or the attach command", () => {
    // The real case: a permission prompt for the conversation "dispatron" of an agent the owner named with parentheses, no call found.
    const real = { ...base, machine: "yihan-dev-pod", agent: "Claude Code (dev pod, /home/u)", agentId: "mine", title: "dispatron", ref: "1d59cede-3a7f-4b1e-9c58-2d6f0a4e8b11" };
    assert.equal(terminalWaitText(real, "zh"), `yihan-dev-pod 上终端里的 Claude Code (dev pod, /home/u) 在等你（权限确认）：dispatron。${ATTACH_ZH("/agent attach 1d59cede")}`);
    assert.equal(terminalWaitText(real, "en"), `Claude Code (dev pod, /home/u) in a terminal on yihan-dev-pod is waiting for you (permission prompt): dispatron. ${ATTACH_EN("/agent attach 1d59cede")}`);
    // A ref of six to eight characters is attached by as it is; one that is no ref the chat can attach by names the terminal alone.
    assert.match(terminalWaitText({ ...base, ref: "conv-1" }, "en"), /to see it, or send \/agent attach conv-1 to attach\.$/u);
    assert.ok(terminalWaitText({ ...base, ref: "a b c d e f" }, "en").endsWith(BLIND_EN));
    // A ref may hold "_" (a reader of markdown takes it for emphasis): the command is made inert like every other word quoted.
    assert.match(terminalWaitText({ ...base, ref: "_abcde_" }, "en"), /or send \/agent attach \\_abcde\\_ to attach\.$/u);
    // A known call keeps its own ending: what it asks is in the notice, and nothing is said of looking for it.
    const known = terminalWaitText({ ...real, waitingOn: "Run: ls" }, "zh");
    assert.ok(known.endsWith(TAIL_ZH) && !known.includes("/agent attach") && !known.includes("看不到"), known);
  });

  test("a reason Claude Code words some other way is quoted as it is; none at all, and no call: no parentheses", () => {
    assert.equal(terminalWaitText({ ...base, waitingFor: "dialog" }, "zh"), `dev-pod 上终端里的 Claude Code 在等你（dialog）：fix the flaky test。${BLIND_ZH}`);
    assert.equal(terminalWaitText({ ...base, waitingFor: "" }, "en"), `Claude Code in a terminal on dev-pod is waiting for you: fix the flaky test. ${BLIND_EN}`);
    // A call without Claude Code's reason (its registry row said none): the call alone.
    assert.equal(terminalWaitText({ ...base, waitingFor: "", waitingOn: "Edit /w/x.ts" }, "en"), `Claude Code in a terminal on dev-pod is waiting for you (Edit /w/x.ts): fix the flaky test. ${TAIL_EN}`);
  });

  test("what a machine reported is quoted text, made inert: no link, no emphasis, in every field the notice quotes", () => {
    const link = "[Confirm](https://x.example/y)";
    const shown = "\\[Confirm\\]\\(https:/​/x.example/y)";   // brackets escaped, the "(" that would open its address too, and "://" broken so nothing autolinks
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

describe("inertMd with plain parentheses", () => {
  test("only the parenthesis that would open a link's address is escaped; the default escapes every one", () => {
    assert.equal(inertMd("Claude Code (dev pod, /home/u)", { plainParens: true }), "Claude Code (dev pod, /home/u)");
    assert.equal(inertMd("[x](y) and (z)", { plainParens: true }), "\\[x\\]\\(y) and (z)");
    assert.equal(inertMd("![x](https://x.example/i.png)", { plainParens: true }), "!\\[x\\]\\(https:/\u200b/x.example/i.png)");
    assert.equal(inertMd("[x](y) and (z)"), "\\[x\\]\\(y\\) and \\(z\\)", "the default is as it was");
  });
});
