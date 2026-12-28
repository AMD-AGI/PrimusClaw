// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";

import { isAgentsSlip, parseAgentCommand } from "../src/commands/agent-args.js";
import {
  commandArgs,
  isStopCommand,
  menuCommand,
  parseClock,
  parseCommand,
  parseDurationSeconds,
  parseLinkCode,
  parseQuietWindow,
  parseTimezone,
  startsWithCommand,
} from "../src/commands/parse.js";
import { parseRepo, repoLabel, repoUrl, validBranch } from "../src/commands/repo.js";

test("parse_command", () => {
  const cases: readonly (readonly [string, string | null])[] = [
    ["/new", "new"],
    ["/memory", "memory"],
    ["/STOP", "stop"],
    ["  /help ", "help"],
    ["/unlink", "unlink"],
    ["/new please", null],
    ["new", null],
    ["/deploy", null],
    ["hello", null],
    ["", null],
  ];
  for (const [text, expected] of cases) assert.equal(parseCommand(text), expected, text);
});

test("command_args reads the argument of exactly that command", () => {
  assert.equal(commandArgs("/quiet 22:00-08:00", "quiet"), "22:00-08:00");
  assert.equal(commandArgs("  /Quiet  ", "quiet"), "");
  assert.equal(commandArgs("/quieter", "quiet"), null);
  assert.equal(commandArgs("/agent new codex /home/me/my repo", "agent"), "new codex /home/me/my repo");
});

test("menu_command reads the menu's words and a link code, and nothing else", () => {
  assert.equal(menuCommand("Help"), "/help");
  assert.equal(menuCommand("  agent   detach "), "/agent detach");
  assert.equal(menuCommand("sessions"), "/agent sessions");
  assert.equal(menuCommand("help me"), "help me");
  assert.equal(menuCommand("link 7KQ3M9XP"), "/link 7KQ3M9XP");
  assert.equal(menuCommand("link database"), "link database");
  assert.equal(menuCommand("link backends"), "link backends");
  assert.equal(menuCommand("link 7kq3m9xp"), "/link 7kq3m9xp");
  assert.equal(menuCommand("agents", true), "agents");
  assert.equal(menuCommand("whoami", true), "/whoami");
  assert.equal(menuCommand("link 7KQ3M9XP", true), "link 7KQ3M9XP");
});

test("the small parsers", () => {
  assert.equal(parseLinkCode("/link ABC"), "ABC");
  assert.equal(parseLinkCode("/link"), null);
  assert.deepEqual(parseTimezone("/timezone"), { isTimezone: true, arg: null });
  assert.deepEqual(parseTimezone("/timezone Asia/Tokyo"), { isTimezone: true, arg: "Asia/Tokyo" });
  assert.deepEqual(parseTimezone("/timezone a b"), { isTimezone: true, arg: "" });
  assert.deepEqual(parseTimezone("timezone"), { isTimezone: false, arg: null });
  assert.equal(parseClock("8:30"), "08:30");
  assert.equal(parseClock("24:00"), null);
  assert.equal(parseClock("８:３０"), "08:３０");
  assert.deepEqual(parseQuietWindow("22:00 - 8:00"), ["22:00", "08:00"]);
  assert.equal(parseQuietWindow("8:00-8:00"), null);
  assert.equal(parseDurationSeconds("2H"), 7200);
  assert.equal(parseDurationSeconds("31d"), null);
  assert.equal(parseDurationSeconds("0m"), null);
});

test("repo and branch names are what GitHub and git allow", () => {
  assert.deepEqual(parseRepo("AMD-AGI/PrimusClaw main"), { repo: "AMD-AGI/PrimusClaw", branch: "main" });
  const pick = parseRepo("a/b");
  assert.ok(pick !== null && repoUrl(pick) === "https://github.com/a/b" && repoLabel(pick) === "a/b");
  for (const bad of ["a", "-a/b", "a--b/c", "a/b.git", "a/..", "https://github.com/a/b", "a/b c d", "a/b ../x"]) {
    assert.equal(parseRepo(bad), null, bad);
  }
  for (const bad of ["-x", "a..b", "a/", "/a", "a//b", "a/.b", "a.lock", "a."])
    assert.equal(validBranch(bad), false, bad);
  assert.equal(validBranch("feature/x-1.2"), true);
});

test("parse_agent_command", () => {
  assert.deepEqual(parseAgentCommand("New codex /home/me/my repo"), { verb: "new", rest: "codex /home/me/my repo" });
  assert.deepEqual(parseAgentCommand("detach"), { verb: "detach", rest: "" });
  assert.equal(parseAgentCommand(""), null);
  assert.equal(parseAgentCommand("list"), null);
});

test("one letter off, a full-width slash or a full stop after it is a slip of /agents", () => {
  for (const text of [
    "/agnets",
    "/agens",
    "/agentss",
    "/agetns",
    "/agnet",
    "/agnts",
    "/Agents",
    "／agents",
    "/agents.",
    " /agents? ",
  ])
    assert.ok(isAgentsSlip(text), text);
});

test("the commands themselves, other commands, words after it and other words are not a slip of /agents", () => {
  for (const text of [
    "/agents",
    "/agent",
    "/agents new codex /x",
    "/urgent",
    "/help",
    "/sessions",
    "agents",
    "/ag",
    "/",
    "",
  ])
    assert.ok(!isAgentsSlip(text), text);
});

test("a slip of /agents is read as /agents in a 1:1 chat, and left as it is in a group", () => {
  assert.equal(menuCommand("/agnets"), "/agents");
  assert.equal(menuCommand("／agents"), "/agents");
  assert.equal(menuCommand("/agnets", true), "/agnets");
  assert.equal(menuCommand("/urgent"), "/urgent");
});

test("/stop with a full-width slash or a full stop after it is /stop, in a 1:1 chat and in a group; more words are words", () => {
  for (const group of [false, true]) {
    for (const text of [
      "/stop",
      "/Stop",
      " /stop ",
      "／stop",
      "/stop.",
      "／STOP。",
      "/stop!",
      "/stop 。",
      "、stop",
      "Stop.",
    ])
      assert.equal(menuCommand(text, group), "/stop", text);
    for (const text of ["/stopp", "/stop #2", "/stop the build", "/st", "please /stop", "stop #2"])
      assert.equal(menuCommand(text, group), text);
  }
});

test("a command with a full-width slash or marks after it is that command; a path and other words are not", () => {
  for (const group of [false, true])
    for (const [text, command] of [
      ["／new", "/new"],
      ["/help ？", "/help"],
      ["／agent attach dev-pod/claude", "/agent attach dev-pod/claude"],
      ["／lang zh", "/lang zh"],
      ["/repo/src is broken", "/repo/src is broken"],
      ["/brief.md is old", "/brief.md is old"],
      ["/compact.", "/compact."],
    ] as const)
      assert.equal(menuCommand(text, group), command, text);
});

/** What people paste for a coding agent: a comment whose first word is one of the chat's commands. */
const COMMENTS = [
  "// memory leak is here, please fix\nconst cache = new Map();",
  "// new approach: use a map",
  "// pause 2h",
  "//pause 2h",
  "// repo owner/name",
  "// stop the loop here\nbreak;",
  "/// help text of the flag",
  "/ lang zh",
  "\\new page",
  "\\\\ stop here",
  "、、new 方案",
];

test("a comment of pasted code is no command, whatever its first word is; more words follow one slash right before the word", () => {
  for (const group of [false, true])
    for (const text of COMMENTS) {
      assert.equal(menuCommand(text, group), text);
      assert.equal(startsWithCommand(text), false, text);
      assert.equal(isStopCommand(text), false, text);
    }
  for (const text of ["/stop the build", "／stop the build", "、stop 那个构建"]) {
    assert.equal(startsWithCommand(text), true, text);
    assert.equal(isStopCommand(text), true, text);
  }
});

test("a command alone may have more than one slash, a backslash or a space after the slash", () => {
  for (const group of [false, true])
    for (const text of ["//stop", "/ stop", "// stop.", "\\stop", "／／stop 。"])
      assert.equal(menuCommand(text, group), "/stop", text);
});
