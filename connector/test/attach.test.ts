// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Taking over an existing session: the twin check against real processes and real files, then the connector end
 * to end (a stand-in Claw, a stand-in adapter and a stand-in `claude` command that are real child processes).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, describe, type TestContext } from "node:test";
import {
  AttachSupport, MAX_REPORTED, SESSION_REF_RE, blindHolders, classifyAppended, isClaudeArgv, cleanTitle, ownTurnOf, fitResumable, liveActivity, localPidDomain, parseAgentsJson, processGroup, readRegistry,
  TranscriptTail, TwinCheckError, transcriptUpdates, unwrapPasted, type Resumable,
} from "../src/attach.js";
import { ChildRegistry, processStart } from "../src/children.js";
import type { PaneLook } from "../src/screen-wait.js";
import { DEFAULT_SESSION_TIMING, SPECTATE_MS, entryTime } from "../src/session.js";
import { memoryAudit } from "../src/audit.js";
import { ConfigError, parseConfig } from "../src/config.js";
import { terminalsDir, runHook } from "../src/terminals.js";
import { silentLogger } from "../src/util.js";
import { Harness, tmpdir, FAKE_CLAUDE, type AttachOptions } from "./support/harness.js";

const REF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REF2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REF3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

// Every process a test starts is recorded here and stopped by pid (never by pattern).
const children: ChildProcess[] = [];
after(() => { for (const c of children) { try { if (c.pid && c.exitCode === null) process.kill(c.pid, "SIGKILL"); } catch { /* gone */ } } });
const sleeper = (opts: { detached?: boolean; cwd?: string } = {}): ChildProcess => {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: opts.detached ?? false, cwd: opts.cwd });
  children.push(c);
  return c;
};
const stop = async (c: ChildProcess) => { c.kill("SIGKILL"); await new Promise((r) => c.once("exit", r)); };

// ---- a Claude config directory on disk ------------------------------------------------------------------

function configDir(): string {
  const dir = tmpdir("cc-claudecfg-");
  fs.mkdirSync(path.join(dir, "sessions"));
  return dir;
}
const registryRow = (dir: string, pid: number, extra: Record<string, unknown>) =>
  fs.writeFileSync(path.join(dir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: REF, status: "idle", kind: "interactive", ...extra }));

function support(dir: string, o: {
  cli?: string; cliEnv?: Record<string, string>; cliTimeoutMs?: number; recentWriteMs?: number; attached?: string[]; blindCheckMs?: number; screenName?: (pid: number) => Promise<string | null>; lookCapMs?: number; onLateLook?: () => void;
  now?: () => number; screenLook?: (pid: number) => Promise<PaneLook>; cardOut?: (ref: string) => boolean;
} = {}): AttachSupport {
  const cfg = parseConfig(`
[[agents]]
id = "a"
preset = "claude-attach"
roots = [${JSON.stringify(os.tmpdir())}]
attach_cli = ${JSON.stringify(o.cli ?? "/nonexistent/claude-for-tests")}
[agents.env]
CLAUDE_CONFIG_DIR = ${JSON.stringify(dir)}
${Object.entries(o.cliEnv ?? {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")}
`);
  return new AttachSupport(cfg.agents[0]!, {
    registry: new ChildRegistry(path.join(tmpdir(), "children.json")), audit: memoryAudit(), log: silentLogger, logDir: tmpdir(), version: "test",
    env: process.env, catalogMs: 60_000, cliTimeoutMs: o.cliTimeoutMs ?? 1500, recentWriteMs: o.recentWriteMs ?? 10_000, attachedRefs: () => new Set(o.attached ?? []),
    ...(o.blindCheckMs !== undefined ? { blindCheckMs: o.blindCheckMs } : {}), ...(o.screenName ? { screenName: o.screenName } : {}),
    ...(o.lookCapMs !== undefined ? { lookCapMs: o.lookCapMs } : {}), ...(o.onLateLook ? { onLateLook: o.onLateLook } : {}),
    ...(o.now ? { now: o.now } : {}), ...(o.screenLook ? { screenLook: o.screenLook } : {}), ...(o.cardOut ? { cardOut: o.cardOut } : {}),
  });
}

/** A terminal that has the conversation open: a real process and the registry row Claude Code writes for it. `leave()` is `/exit`. */
function openTerminal(dir: string, ref = REF, cwd?: string): { pid: number; leave(): Promise<void> } {
  const proc = sleeper({ cwd });
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  const row = path.join(dir, "sessions", `${proc.pid}.json`);
  fs.writeFileSync(row, JSON.stringify({ pid: proc.pid, sessionId: ref, status: "busy", kind: "interactive", procStart: processStart(proc.pid!), pidDomain: localPidDomain() }));
  return { pid: proc.pid!, leave: async () => { await stop(proc); fs.rmSync(row, { force: true }); } };
}

/** A shell wrapper that runs the stand-in `claude` with the given behaviour, so `attach_cli` can name it. */
function fakeCli(mode: string, live: unknown[]): { cli: string; env: Record<string, string> } {
  const dir = tmpdir("cc-fakecli-");
  const liveFile = path.join(dir, "live.json");
  fs.writeFileSync(liveFile, JSON.stringify(live));
  const cli = path.join(dir, "claude");
  fs.writeFileSync(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CLAUDE)} "$@"\n`, { mode: 0o755 });
  return { cli, env: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LIVE: liveFile } };
}

describe("when a transcript entry happened, and which tool a step runs", () => {
  test("each update of a line carries the time Claude Code wrote on it; a line without one carries none", () => {
    const l = (o: Record<string, unknown>) => JSON.stringify({ sessionId: REF, isSidechain: false, uuid: "u-1", ...o });
    // (the shape Claude Code 2.1.x writes: an ISO `timestamp` on every entry)
    const at = "2026-11-17T14:12:40.123Z";
    const ups = transcriptUpdates(l({ type: "assistant", timestamp: at, message: { role: "assistant", content: [
      { type: "text", text: "Checking the tests." },
      { type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "npm test" } },
    ] } }));
    assert.deepEqual(ups.map((u) => [u.type, u.at]), [["agent_message_chunk", Date.parse(at)], ["tool_call", Date.parse(at)]]);
    // (named where the Claude Code ACP adapter names it, so a phone counts the steps by tool for either)
    assert.deepEqual(ups[1]!.update._meta, { claudeCode: { toolName: "Bash" } });
    assert.equal(ups[1]!.update.title, "Bash: npm test");
    const result = transcriptUpdates(l({ type: "user", timestamp: "2026-11-17T14:12:44.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "ok" }] } }));
    assert.equal(result[0]!.at, Date.parse("2026-11-17T14:12:44.000Z"));
    assert.equal(transcriptUpdates(l({ type: "assistant", message: { role: "assistant", content: "no time" } }))[0]!.at, undefined);
    assert.equal(transcriptUpdates(l({ type: "assistant", timestamp: "not a time", message: { role: "assistant", content: "x" } }))[0]!.at, undefined);
  });

  test("an entry's time is used unless it is missing or later than now", () => {
    const now = Date.parse("2026-11-17T14:13:09.900Z");
    assert.equal(entryTime(Date.parse("2026-11-17T14:12:40.123Z"), now), Date.parse("2026-11-17T14:12:40.123Z"));
    assert.equal(entryTime(now, now), now);
    assert.equal(entryTime(now + 1, now), undefined);
    assert.equal(entryTime(undefined, now), undefined);
    assert.equal(entryTime(Number.NaN, now), undefined);
    assert.equal(entryTime(0, now), undefined);
  });

  test("a terminal's transcript is read at least four times a second", () => {
    assert.ok(SPECTATE_MS <= 250, String(SPECTATE_MS));
    assert.equal(DEFAULT_SESSION_TIMING.spectateMs, SPECTATE_MS);
  });
});

describe("what a transcript says of a message Claude Code queued (submitted while a turn ran)", () => {
  test("enqueue, taken into the running turn (queued_command), and handed back to the box (popAll); nothing else of the queue", () => {
    const l = (o: Record<string, unknown>) => JSON.stringify({ sessionId: REF, isSidechain: false, ...o });
    // (the shapes Claude Code 2.1.285 writes, measured)
    assert.deepEqual(transcriptUpdates(l({ type: "queue-operation", operation: "enqueue", content: "from the phone" })), [{ type: "queued", update: { text: "from the phone" } }]);
    assert.deepEqual(transcriptUpdates(l({ type: "attachment", attachment: { type: "queued_command", prompt: "from the phone", commandMode: "prompt" } })),
      [{ type: "queued_taken", update: { text: "from the phone" } }]);
    assert.deepEqual(transcriptUpdates(l({ type: "queue-operation", operation: "popAll" })), [{ type: "queue_withdrawn", update: {} }]);
    for (const other of [
      l({ type: "queue-operation", operation: "dequeue" }),
      l({ type: "queue-operation", operation: "remove", content: "from the phone", reason: "absorbed_mid_turn" }),
      l({ type: "attachment", attachment: { type: "date" } }),
      l({ type: "queue-operation", operation: "enqueue", content: "a background agent's", isSidechain: true }),
    ]) assert.deepEqual(transcriptUpdates(other), [], other);
  });
});

describe("reading who holds a session open", () => {
  test("claude agents --json: the rows that name a process and a session, and nothing else", () => {
    const rows: Array<[string, unknown, number]> = [
      ["a normal row", [{ pid: 10, sessionId: REF, status: "busy", kind: "interactive" }], 1],
      ["rows without a pid or a session id are not comparable and are skipped", [{ sessionId: REF }, { pid: 11 }, { pid: "12", sessionId: REF }, null, "x"], 0],
      ["an empty list", [], 0],
    ];
    for (const [what, doc, n] of rows) assert.equal(parseAgentsJson(JSON.stringify(doc)).length, n, what);
    assert.throws(() => parseAgentsJson("{}"), /not a list/);
    assert.throws(() => parseAgentsJson("not json"));
  });

  test("the registry: a row counts only while the process it names is the same process", async () => {
    const dir = configDir();
    const live = sleeper();
    const gone = sleeper();
    const goneStart = processStart(gone.pid!)!;
    await stop(gone);
    const domain = "linux:test-host:pid:[1]"; // what this process's own rows say the local domain is
    registryRow(dir, live.pid!, { procStart: processStart(live.pid!), pidDomain: domain });
    // a pid that now belongs to another process (same number, other start time) and a pid that is gone
    fs.writeFileSync(path.join(dir, "sessions", "recycled.json"), JSON.stringify({ pid: live.pid, sessionId: REF2, procStart: "1", pidDomain: domain }));
    fs.writeFileSync(path.join(dir, "sessions", "dead.json"), JSON.stringify({ pid: gone.pid, sessionId: REF3, procStart: goneStart, pidDomain: domain }));
    // a row from a pid namespace this machine cannot see cannot be disproved: it counts, and says so
    fs.writeFileSync(path.join(dir, "sessions", "foreign.json"), JSON.stringify({ pid: 999999, sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", pidDomain: "linux:other-host:pid:[7]" }));
    fs.writeFileSync(path.join(dir, "sessions", "readme.txt"), "not a registry row");
    fs.writeFileSync(path.join(dir, "sessions", "no-session.json"), JSON.stringify({ pid: live.pid }));
    const rows = readRegistry(dir, domain);
    if (process.platform === "linux") {
      assert.deepEqual(rows.map((r) => [r.sessionId, r.foreign]).sort(), [[REF, false], ["dddddddd-dddd-4ddd-8ddd-dddddddddddd", true]].sort(), "the live row and the foreign one; not the recycled pid, not the dead one");
    }
  });

  test("an unreadable registry is an unknown answer, not an empty one", () => {
    assert.throws(() => readRegistry(path.join(tmpdir(), "no-such-dir"), null), TwinCheckError);
    const dir = configDir();
    fs.writeFileSync(path.join(dir, "sessions", "1.json"), "{ half a fi");
    assert.throws(() => readRegistry(dir, null), TwinCheckError, "a young broken file may be mid-write");
    const old = Date.now() - 10 * 60_000;
    fs.utimesSync(path.join(dir, "sessions", "1.json"), old / 1000, old / 1000);
    assert.deepEqual(readRegistry(dir, null), [], "an old broken file is junk");
  });

  test("the pid domain is the one Claude Code writes, and a process group can be read", () => {
    if (process.platform === "linux") assert.match(localPidDomain() ?? "", /^linux:[0-9a-f]+:pid:\[\d+\]$/);
    assert.equal(processGroup(process.pid) !== null, true);
    assert.equal(processGroup(2 ** 22 + 12345), null);
  });
});

describe("the twin check", () => {
  type Case = {
    name: string;
    cli?: { mode: string; live: unknown[] };
    registry?: "none" | "empty" | "live-twin" | "live-other";
    transcriptAgeMs?: number;
    transcript?: boolean;
    own?: boolean;
    expect: "ok" | "session_live" | "recently_written" | "twin_check_failed";
  };
  const cases: Case[] = [
    { name: "the command lists the session: a live twin", cli: { mode: "ok", live: [{ pid: 4242, sessionId: REF, status: "idle" }] }, expect: "session_live" },
    { name: "the command lists only other sessions", cli: { mode: "ok", live: [{ pid: 4242, sessionId: REF2, status: "idle" }] }, registry: "empty", expect: "ok" },
    { name: "the command lists nothing and the registry has a live row for it: the registry can add", cli: { mode: "ok", live: [] }, registry: "live-twin", expect: "session_live" },
    { name: "the command fails; the registry has a live row", cli: { mode: "fail", live: [] }, registry: "live-twin", expect: "session_live" },
    { name: "the command answers garbage; the registry is empty: nothing is open", cli: { mode: "garbage", live: [] }, registry: "empty", expect: "ok" },
    { name: "the command answers something that is not a list; the registry is empty", cli: { mode: "notlist", live: [] }, registry: "empty", expect: "ok" },
    { name: "the command hangs: it is given up on after the timeout, and the registry answers", cli: { mode: "hang", live: [] }, registry: "empty", expect: "ok" },
    { name: "the command fails and there is no registry either: unanswerable, so refused", cli: { mode: "fail", live: [] }, registry: "none", expect: "twin_check_failed" },
    { name: "no such command and no registry: refused", registry: "none", expect: "twin_check_failed" },
    { name: "no such command, an empty registry: nothing is open", registry: "empty", expect: "ok" },
    { name: "its own adapter is listed too and is not a twin", cli: { mode: "ok", live: [{ pid: -1, sessionId: REF }] }, own: true, expect: "ok" },
    { name: "a transcript written a moment ago: someone is still writing", registry: "empty", transcript: true, transcriptAgeMs: 2_000, expect: "recently_written" },
    { name: "a transcript left an hour ago", registry: "empty", transcript: true, transcriptAgeMs: 3_600_000, expect: "ok" },
    { name: "that check is skipped while this connector's own adapter is the writer", registry: "empty", transcript: false, transcriptAgeMs: 2_000, expect: "ok" },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const dir = configDir();
      if (c.registry === "none") fs.rmSync(path.join(dir, "sessions"), { recursive: true });
      const twin = sleeper();
      const other = sleeper();
      if (c.registry === "live-twin") registryRow(dir, twin.pid!, { procStart: processStart(twin.pid!), pidDomain: localPidDomain() });
      if (c.registry === "live-other") registryRow(dir, other.pid!, { sessionId: REF2, procStart: processStart(other.pid!), pidDomain: localPidDomain() });
      // The "own adapter" case: a process the test leads a group of, listed as holding the session.
      const own = c.own ? sleeper({ detached: true }) : null;
      const live = c.cli?.live.map((r: any) => (r.pid === -1 ? { ...r, pid: own!.pid } : r));
      const fake = c.cli ? fakeCli(c.cli.mode, live ?? []) : null;
      if (c.transcriptAgeMs !== undefined) {
        const file = path.join(dir, "projects", "-some-dir", `${REF}.jsonl`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "{}\n");
        const t = (Date.now() - c.transcriptAgeMs) / 1000;
        fs.utimesSync(file, t, t);
      }
      const s = support(dir, { cli: fake?.cli, cliEnv: fake?.env });
      const v = await s.check(REF, { ownPgid: own ? own.pid! : null, transcript: c.transcript ?? false });
      assert.equal(v.ok ? "ok" : v.reason, c.expect, v.ok ? "" : v.detail);
    });
  }

  test("a row from another host or container counts as open when the command answers too: the command cannot see it", async () => {
    if (localPidDomain() === null) return; // only Linux names a pid namespace
    const own = sleeper({ detached: true });
    const cases: Array<{ name: string; live: unknown[]; pid: number; ownPgid: number | null }> = [
      { name: "the command lists nothing", live: [], pid: 999999, ownPgid: null },
      { name: "its pid is a number the command lists for another session", live: [{ pid: 4242, sessionId: REF2 }], pid: 4242, ownPgid: null },
      { name: "its pid is that of this connector's own agent: a number from another namespace is not our agent", live: [{ pid: own.pid, sessionId: REF }], pid: own.pid!, ownPgid: own.pid! },
    ];
    for (const c of cases) {
      const dir = configDir();
      registryRow(dir, c.pid, { pidDomain: "linux:other-host:pid:[7]" });
      const fake = fakeCli("ok", c.live);
      const v = await support(dir, { cli: fake.cli, cliEnv: fake.env }).check(REF, { ownPgid: c.ownPgid, transcript: false });
      assert.equal(v.ok ? "ok" : v.reason, "session_live", c.name);
      assert.match(v.ok ? "" : v.detail, /cannot see/, c.name);
    }
    // The same row written by a process of this machine, and that process is our own agent: not a twin.
    const dir = configDir();
    registryRow(dir, own.pid!, { procStart: processStart(own.pid!), pidDomain: localPidDomain() });
    const fake = fakeCli("ok", [{ pid: own.pid, sessionId: REF }]);
    assert.equal((await support(dir, { cli: fake.cli, cliEnv: fake.env }).check(REF, { ownPgid: own.pid!, transcript: false })).ok, true);
  });

  test("asked without its own pgid, the same listing is a twin: the exclusion is by process group, not by session id", async () => {
    const own = sleeper({ detached: true });
    const fake = fakeCli("ok", [{ pid: own.pid, sessionId: REF }]);
    const s = support(configDir(), { cli: fake.cli, cliEnv: fake.env });
    assert.equal((await s.check(REF, { transcript: false })).ok, false);
    assert.equal((await s.check(REF, { ownPgid: own.pid!, transcript: false })).ok, true);
    assert.equal((await s.check(REF, { ownPgid: own.pid! + 1, transcript: false })).ok, false, "another group is not ours");
  });

  test("ids are compared as the same id whatever their case: a twin cannot hide behind a capital letter", async () => {
    const fake = fakeCli("ok", [{ pid: 4242, sessionId: REF.toUpperCase() }]);
    const s = support(configDir(), { cli: fake.cli, cliEnv: fake.env });
    for (const ref of [REF, REF.toUpperCase()]) assert.equal((await s.check(ref, { transcript: false })).ok, false, ref);
  });

  test("an exited terminal is not a twin: a real process holds the session, then ends", async () => {
    const dir = configDir();
    const term = sleeper();
    registryRow(dir, term.pid!, { procStart: processStart(term.pid!), pidDomain: localPidDomain() });
    const s = support(dir);
    assert.equal((await s.check(REF, { transcript: false })).ok, false, "alive: refused");
    await stop(term);
    assert.equal((await s.check(REF, { transcript: false })).ok, true, "exited, its file left behind (kill -9): not a twin");
  });

  test("a session id that is not a UUID is refused before any path is built from it", async () => {
    const v = await support(configDir()).check("../../etc/passwd", { transcript: true });
    assert.equal(v.ok, false);
    assert.ok(!SESSION_REF_RE.test("../../etc/passwd") && SESSION_REF_RE.test(REF));
  });
});

/** The row a terminal session's hook keeps (terminals.ts): `procStart` and `pidDomain` default to the real process's. */
function hookRow(dir: string, pid: number, extra: Record<string, unknown> = {}, name = `${pid}.json`): void {
  fs.mkdirSync(terminalsDir(dir), { recursive: true });
  fs.writeFileSync(path.join(terminalsDir(dir), name), JSON.stringify({ v: 1, pid, procStart: processStart(pid), sessionId: REF, cwd: "/w", at: Date.now(), pidDomain: localPidDomain(), ...extra }));
}

// A Claude Code process whose registry row is unreadable (an empty sessions/<pid>.json, measured on a dev pod: a
// terminal session open for days was offered to be taken over, as "idle").
const claudeNamed = (cwd: string, detached = false): ChildProcess => {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", cwd, argv0: "claude", detached });
  children.push(c);
  return c;
};
// (older than the grace an unreadable row gets while it may be being written: one written moments ago already refuses everything)
const emptyRow = (dir: string, pid: number) => {
  const file = path.join(dir, "sessions", `${pid}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  const t = (Date.now() - 3_600_000) / 1000;
  fs.utimesSync(file, t, t);
};

describe("a Claude Code process whose registry row cannot be read", () => {
  test("is found by its pid, its program and its folder; a readable row, or a process that is not Claude Code, is not", { skip: process.platform !== "linux" }, async () => {
    const dir = configDir();
    const work = fs.realpathSync(tmpdir("cc-blind-"));
    const blind = claudeNamed(work);
    const other = sleeper();
    await new Promise((r) => setTimeout(r, 100));
    emptyRow(dir, blind.pid!);
    emptyRow(dir, other.pid!);   // (an unreadable row of a process that is not Claude Code says nothing about a conversation)
    registryRow(dir, 4242, { procStart: "1" });
    assert.deepEqual(await blindHolders(dir), [{ pid: blind.pid, pgid: processGroup(blind.pid!), cwd: work, sessionId: null }]);
    assert.equal(isClaudeArgv(["claude"]), true);
    assert.equal(isClaudeArgv(["/usr/bin/node", "/opt/x/node_modules/@anthropic-ai/claude-code/cli.js"]), true);
    assert.equal(isClaudeArgv(["node", "/opt/claude-agent-acp/dist/index.js"]), false);
  });

  test("the conversation it has open is proven by the task folder it holds, only where nothing else of its folder may be it", { skip: process.platform !== "linux" }, async () => {
    const dir = configDir();
    const work = fs.realpathSync(tmpdir("cc-blind-"));
    const project = work.replace(/[^A-Za-z0-9]/g, "-");
    const uid = process.getuid!();
    const tasks = path.join(tmpdir("cc-tmp-"), `claude-${uid}`, project, REF, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const blind = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); setInterval(() => {}, 1000)", tasks], { stdio: "ignore", cwd: work, argv0: "claude" });
    children.push(blind);
    await new Promise((r) => setTimeout(r, 300));
    emptyRow(dir, blind.pid!);
    const transcripts = path.join(dir, "projects", project);
    fs.mkdirSync(transcripts, { recursive: true });
    const titled = (ref: string, title: string | null, ageMs = 0, entrypoint = "cli") => {
      const f = path.join(transcripts, `${ref}.jsonl`);
      fs.writeFileSync(f, `${JSON.stringify({ type: "user", sessionId: ref, entrypoint })}\n${title === null ? "" : `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId: ref })}\n`}`);
      const t = (Date.now() - ageMs) / 1000;
      fs.utimesSync(f, t, t);
    };
    const T = "autopilot重构";
    const proven = async (shown: string | null = T, u = uid) =>
      (await blindHolders(dir, "/proc", u, async () => shown)).find((b) => b.pid === blind.pid)?.sessionId;
    // Not written since the process started: nothing says it is this process's (it may have moved on with /clear).
    titled(REF, T, 3_600_000);
    assert.equal(await proven(), null, "not written since it started");
    titled(REF, T);
    // An old conversation, and a headless one since without a name: its screen names the held one, which no other shares.
    titled(REF2, "blog", 3_600_000);
    titled(REF3, null, 0, "sdk-cli");
    assert.equal(await proven(), REF, "its screen names the held conversation");
    assert.equal(await proven(null), null, "its screen names none");
    assert.equal(await proven("blog"), null, "its screen names another one: it moved there");
    assert.equal((await blindHolders(dir)).find((b) => b.pid === blind.pid)?.sessionId, null, "the task folder alone proves nothing (no pane here)");
    // Another user's view of it proves nothing: the uid in the folder's name is not the caller's.
    assert.equal(await proven(T, uid + 1), null, "another uid");
    // Another conversation written since, named otherwise, held by another process's row or not: the screen still tells them apart.
    titled(REF2, "blog");
    assert.equal(await proven(), REF, "another one written since, named otherwise");
    const other = claudeNamed(work);
    await new Promise((r) => setTimeout(r, 100));
    registryRow(dir, other.pid!, { sessionId: REF2, procStart: processStart(other.pid!) });
    assert.equal(await proven(), REF, "another one a live row names, named otherwise");
    // ... but one that may share the name: the same name, a name too far back to be seen, one that cannot be read (codex r5).
    titled(REF2, T);
    assert.equal(await proven(), null, "another one with the same name");
    titled(REF2, null);
    // A candidate longer than the end that is read for a name, but not large, is read whole: one with no name is known to have none
    // (example-devpod: an interactive conversation of 1.09 MB without a name, written since its torn-row process started).
    fs.appendFileSync(path.join(transcripts, `${REF2}.jsonl`), `${JSON.stringify({ type: "user", sessionId: REF2, toolUseResult: "x".repeat(1_200_000) })}\n`);
    assert.equal(await proven(), REF, "another one of 1.2 MB without a name, read whole");
    // Too large to read whole: a name further back than what is read is not known.
    fs.appendFileSync(path.join(transcripts, `${REF2}.jsonl`), `${JSON.stringify({ type: "user", sessionId: REF2, toolUseResult: "x".repeat(8_000_000) })}\n`);
    assert.equal(await proven(), null, "another one whose name may be further back than what is read");
    // A readable one with a malformed line, or a name entry that is not a name: what it is named is not known (codex r9).
    fs.writeFileSync(path.join(transcripts, `${REF2}.jsonl`), `${JSON.stringify({ type: "user", sessionId: REF2, entrypoint: "cli" })}\n{"type": "custom-title", "customTitle": "${T}\n`);
    assert.equal(await proven(), null, "another one with a malformed line");
    fs.writeFileSync(path.join(transcripts, `${REF2}.jsonl`), `${JSON.stringify({ type: "custom-title", customTitle: 7, sessionId: REF2 })}\n`);
    assert.equal(await proven(), null, "another one whose name entry holds no name");
    titled(REF2, "x".repeat(600));
    assert.equal(await proven(), REF, "another one with a long name of its own");
    // A name read, then something after it that may be a newer one: what it is named now is not known (codex r10).
    titled(REF2, "blog");
    fs.appendFileSync(path.join(transcripts, `${REF2}.jsonl`), `{"type": "custom-title", "customTitle": "${T}\n`);
    assert.equal(await proven(), null, "a malformed line after its name");
    titled(REF2, "blog");
    fs.appendFileSync(path.join(transcripts, `${REF2}.jsonl`), `${JSON.stringify({ type: "custom-title", customTitle: null, sessionId: REF2 })}\n`);
    assert.equal(await proven(), null, "a name entry with no name after its name");
    titled(REF2, "blog");
    fs.appendFileSync(path.join(transcripts, `${REF2}.jsonl`), `{"type":"custom-ti`);
    assert.equal(await proven(), null, "a name entry being written after its name");
    // A last line still being written that cannot be a name entry (the agent's output, mid-write) says nothing about its name.
    titled(REF2, "blog");
    fs.appendFileSync(path.join(transcripts, `${REF2}.jsonl`), `{"type":"assistant","message":{"content":"half`);
    assert.equal(await proven(), REF, "a line being written that is no name entry");
    fs.rmSync(path.join(transcripts, `${REF2}.jsonl`));
    fs.mkdirSync(path.join(transcripts, `${REF2}.jsonl`));   // (a "transcript" that cannot be read: open succeeds, the read fails)
    assert.equal(await proven(), null, "another one that cannot be read");
    fs.rmdirSync(path.join(transcripts, `${REF2}.jsonl`));
    fs.symlinkSync(path.join(transcripts, "nowhere"), path.join(transcripts, `${REF2}.jsonl`));
    assert.equal(await proven(), null, "another one that cannot even be looked at (codex r6)");
    fs.rmSync(path.join(transcripts, `${REF2}.jsonl`));
    // A headless writer since says nothing about this process not being on it too (codex r8): it is a candidate like any other.
    titled(REF3, T, 0, "sdk-cli");
    assert.equal(await proven(), null, "a headless one with the same name");
    titled(REF3, null, 0, "sdk-cli");
    // The held conversation has no name: nothing on its screen can show it.
    titled(REF, null);
    assert.equal(await proven(), null, "the held conversation has no name");
    titled(REF, T);
    assert.equal(await proven(), REF);
    // A second task folder it holds that was deleted (or cannot be looked at) is a doubt about which one it is on: no proof.
    const tasks2 = path.join(path.dirname(path.dirname(tasks)), REF2, "tasks");
    fs.mkdirSync(tasks2, { recursive: true });
    const two = spawn(process.execPath, ["-e", "const fs = require('fs'); fs.openSync(process.argv[1], 'r'); fs.openSync(process.argv[2], 'r'); setInterval(() => {}, 1000)", tasks, tasks2], { stdio: "ignore", cwd: work, argv0: "claude" });
    children.push(two);
    await new Promise((r) => setTimeout(r, 300));
    registryRow(dir, blind.pid!, { sessionId: REF3, procStart: processStart(blind.pid!) });   // (the only process whose row is torn: this one)
    emptyRow(dir, two.pid!);
    titled(REF, T);
    assert.equal((await blindHolders(dir, "/proc", uid, async () => T)).find((b) => b.pid === two.pid)?.sessionId, null, "two task folders");
    fs.rmSync(path.dirname(tasks2), { recursive: true });
    assert.equal((await blindHolders(dir, "/proc", uid, async () => T)).find((b) => b.pid === two.pid)?.sessionId, null, "a deleted second task folder");
    await stop(two);
    emptyRow(dir, blind.pid!);
    // Two such processes in the folder: which one wrote what cannot be told.
    const second = claudeNamed(work);
    await new Promise((r) => setTimeout(r, 100));
    emptyRow(dir, second.pid!);
    assert.deepEqual((await blindHolders(dir)).map((b) => b.sessionId), [null, null]);
    await stop(second);
    await stop(other);
    await stop(blind);
  });

  test("a scan of such processes that answers late never makes the conversation one holds look free (#612)", { skip: process.platform !== "linux" }, async () => {
    // A process proven (by its task folder and its screen) to hold REF, whose scan takes longer than a check waits for it.
    const dir = configDir();
    const work = fs.realpathSync(tmpdir("cc-late-"));
    const project = work.replace(/[^A-Za-z0-9]/g, "-");
    const uid = process.getuid!();
    const tasks = path.join(tmpdir("cc-tmp-"), `claude-${uid}`, project, REF, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const blind = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); setInterval(() => {}, 1000)", tasks], { stdio: "ignore", cwd: work, argv0: "claude" });
    children.push(blind);
    await new Promise((r) => setTimeout(r, 300));
    emptyRow(dir, blind.pid!);
    const transcripts = path.join(dir, "projects", project);
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, `${REF}.jsonl`), `${JSON.stringify({ type: "user", sessionId: REF, entrypoint: "cli" })}\n${JSON.stringify({ type: "custom-title", customTitle: "late", sessionId: REF })}\n`);
    const slowScreen = async () => { await new Promise((r) => setTimeout(r, 150)); return "late"; };
    // The live list's wait gives up at 100 ms; the check's own wait on the same scan gets its answer (REF proven) at 150 ms.
    const s = support(dir, { blindCheckMs: 100, screenName: slowScreen });
    const v = await s.check(REF, { ownPgid: null, transcript: false });
    assert.equal(v.ok, false, "a takeover or attach of REF is refused");
    // And the listing: a live list made without the late scan, then the scan proving REF: never "idle".
    const listing = support(dir, { blindCheckMs: 100, screenName: slowScreen });
    const any = listing as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = [{ ref: REF, title: "late", cwd: work, updatedAt: Date.now() }];
    any.waitedOnce = true;
    any.listedAt = Date.now();
    const [r] = await listing.resumable(1_000);
    assert.notEqual(r!.state, "idle", "REF is not offered to take over");
    // Its own session (an adapter of this connector) is not stopped by such a scan being late.
    const own = await support(dir, { blindCheckMs: 100, screenName: slowScreen }).check(REF2, { ownPgid: 424242, transcript: false });
    assert.equal(own.ok, true, "its own session goes on");
    await stop(blind);
  });

  test("a registry that cannot be read is no answer: the scan throws, and a check refuses although the command lists nothing (codex r15)", { skip: process.platform !== "linux" }, async () => {
    const dir = configDir();
    fs.rmSync(path.join(dir, "sessions"), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, "sessions"), "not a folder");   // (readdir: ENOTDIR)
    await assert.rejects(blindHolders(dir));
    const f = fakeCli("ok", []);
    const v = await support(dir, { cli: f.cli, cliEnv: f.env }).check(REF, { ownPgid: null, transcript: false });
    assert.equal(v.ok, false, "not taken for free");
    fs.rmSync(path.join(dir, "sessions"));
    assert.deepEqual(await blindHolders(dir), [], "no registry at all: nothing");
  });

  test("the twin check refuses: it cannot tell that the conversation is free, and a second writer is never started", { skip: process.platform !== "linux" }, async () => {
    const dir = configDir();
    const blind = claudeNamed(os.tmpdir());
    await new Promise((r) => setTimeout(r, 100));
    emptyRow(dir, blind.pid!);
    const v = await support(dir).check(REF, { ownPgid: null, transcript: false });
    assert.equal(v.ok ? "ok" : v.reason, "twin_check_failed");
    assert.match(v.ok ? "" : v.detail, new RegExp(`process ${blind.pid} .*sessions/${blind.pid}\\.json cannot be read`));
    await stop(blind);
    assert.equal((await support(dir).check(REF, { ownPgid: null, transcript: false })).ok, true, "once that process is gone, the row says nothing");
  });

  test("this connector's own adapter (the process group it leads) is never taken for such a holder", { skip: process.platform !== "linux" }, async () => {
    const dir = configDir();
    const mine = claudeNamed(os.tmpdir(), true);   // (detached: it leads its own group, as an adapter the connector starts does)
    await new Promise((r) => setTimeout(r, 100));
    emptyRow(dir, mine.pid!);
    assert.equal((await support(dir).check(REF, { ownPgid: mine.pid!, transcript: false })).ok, true);
    assert.equal((await support(dir).check(REF, { ownPgid: null, transcript: false })).ok, false, "anyone else's: refused");
  });

  test("a conversation only this connector's own adapter holds is reported attached, never as a terminal that waits (guide re-check)", { skip: process.platform !== "linux" }, async () => {
    // Another agent of this connector (a session started from the phone) runs Claude Code in the same config directory: its row says
    // it waits (a permission card on the phone). It is no terminal, so nothing may tell the owner a terminal waits for them.
    const dir = configDir();
    const mine = sleeper({ detached: true });   // (an adapter this connector started: it leads its own group)
    const term = sleeper();                     // (a terminal: not in any group this connector leads)
    await new Promise((r) => setTimeout(r, 100));
    const registry = new ChildRegistry(path.join(tmpdir(), "children.json"));
    registry.add({ pid: mine.pid!, pgid: mine.pid!, agent_id: "claude", session_id: "s-phone" });
    const row = (pid: number, ref: string, status: string) => fs.writeFileSync(path.join(dir, "sessions", `${pid}.json`),
      JSON.stringify({ pid, sessionId: ref, status, waitingFor: "permission prompt", kind: "interactive", procStart: processStart(pid), pidDomain: localPidDomain() }));
    row(mine.pid!, REF, "waiting");
    const cfg = parseConfig(`
[[agents]]
id = "a"
preset = "claude-attach"
roots = [${JSON.stringify(os.tmpdir())}]
attach_cli = "/nonexistent/claude-for-tests"
[agents.env]
CLAUDE_CONFIG_DIR = ${JSON.stringify(dir)}
`);
    const s = new AttachSupport(cfg.agents[0]!, {
      registry, audit: memoryAudit(), log: silentLogger, logDir: tmpdir(), version: "test", env: process.env, catalogMs: 60_000,
      cliTimeoutMs: 1500, recentWriteMs: 10_000, attachedRefs: () => new Set(),
    });
    const any = s as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = [{ ref: REF, title: "phone", cwd: os.tmpdir(), updatedAt: Date.now() }, { ref: REF2, title: "both", cwd: os.tmpdir(), updatedAt: Date.now() }];
    any.waitedOnce = true;
    any.listedAt = Date.now();
    let [phone] = await s.resumable(1_000);
    assert.equal(phone!.state, "attached", "its own adapter's conversation is not open in a terminal");
    assert.equal(phone!.activity, undefined, "and nothing says it waits");
    // A terminal that holds a conversation too is a terminal, with what that terminal says (not what its own adapter says).
    row(mine.pid!, REF2, "waiting");
    row(term.pid!, REF2, "busy");
    const listed = await s.resumable(1_000);
    const both = listed.find((r) => r.ref === REF2)!;
    assert.equal(both.state, "live");
    assert.equal(both.activity, "working", "the terminal's own activity, not the adapter's wait");
    phone = listed.find((r) => r.ref === REF)!;
    assert.equal(phone!.state, "idle", "the adapter's row moved to the other conversation: the first is held by nobody");
    await stop(term);
    await stop(mine);
  });

  test("a session this connector holds with its own adapter is not stopped by another process's unreadable row (each prompt checks)", { skip: process.platform !== "linux" }, async () => {
    const dir = configDir();
    const unrelated = claudeNamed(os.tmpdir());   // (an unrelated terminal in the same folder, its row empty)
    const mine = sleeper({ detached: true });     // (this connector's adapter, leading its own group)
    await new Promise((r) => setTimeout(r, 100));
    emptyRow(dir, unrelated.pid!);
    assert.equal((await support(dir).check(REF, { ownPgid: mine.pid!, transcript: false })).ok, true, "the held session goes on");
    assert.equal((await support(dir).check(REF, { ownPgid: null, transcript: false })).ok, false, "a new writer is still refused");
  });
});

describe("the terminal hooks' rows in the twin check", () => {
  type Case = {
    name: string;
    hook: "live" | "other-session" | "killed" | "recycled" | "foreign" | "own-group" | "broken-young" | "none";
    cli?: { mode: string; live: unknown[] };
    claudeRegistry?: "none" | "empty" | "live-twin";
    ref?: string;
    expect: "ok" | "session_live" | "twin_check_failed";
    detail?: RegExp;
    /** Answered without waiting for the command (which here would run into its timeout). */
    fast?: boolean;
  };
  const cases: Case[] = [
    { name: "a terminal's row names the session: refused, and the detail says it is in a terminal", hook: "live", cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "session_live", detail: /open in a terminal \(pid \d+/ },
    { name: "the rows are asked first: a command that hangs is never waited for", hook: "live", cli: { mode: "hang", live: [] }, claudeRegistry: "empty", expect: "session_live", fast: true },
    { name: "the rows alone answer when nothing else can (no command, no registry would be unanswerable)", hook: "live", claudeRegistry: "none", expect: "session_live", detail: /terminal/ },
    { name: "the id is compared whatever its case", hook: "live", ref: REF.toUpperCase(), cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "session_live" },
    { name: "a row for another session is not this one", hook: "other-session", cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "ok" },
    { name: "a row whose process was killed (kill -9 ran no SessionEnd) is not open", hook: "killed", cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "ok" },
    { name: "a row whose pid now belongs to another process is not open", hook: "recycled", cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "ok" },
    { name: "a row from another host or container cannot be checked and counts", hook: "foreign", cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "session_live", detail: /cannot see/ },
    { name: "this connector's own agent is not a twin, whoever registered it", hook: "own-group", cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "ok" },
    { name: "no rows at all: Claude Code's own registry still refuses (the fallback)", hook: "none", cli: { mode: "ok", live: [] }, claudeRegistry: "live-twin", expect: "session_live", detail: /process \d+ has it open/ },
    { name: "no rows and the command lists it: still refused", hook: "none", cli: { mode: "ok", live: [{ pid: 4242, sessionId: REF, status: "idle" }] }, claudeRegistry: "empty", expect: "session_live", detail: /process 4242/ },
    { name: "rows that cannot be read add nothing: the registry still refuses", hook: "broken-young", cli: { mode: "ok", live: [] }, claudeRegistry: "live-twin", expect: "session_live", detail: /process \d+ has it open/ },
    { name: "rows that cannot be read never turn a yes into a no: nothing else is open", hook: "broken-young", cli: { mode: "ok", live: [] }, claudeRegistry: "empty", expect: "ok" },
    { name: "rows that say nothing do not make an unanswerable check answerable", hook: "none", cli: { mode: "fail", live: [] }, claudeRegistry: "none", expect: "twin_check_failed" },
    { name: "a row for another session does not make an unanswerable check answerable either", hook: "other-session", cli: { mode: "fail", live: [] }, claudeRegistry: "none", expect: "twin_check_failed" },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const dir = configDir();
      if (c.claudeRegistry === "none") fs.rmSync(path.join(dir, "sessions"), { recursive: true });
      const term = sleeper();
      const own = sleeper({ detached: true });
      const gone = sleeper();
      if (c.hook === "live") hookRow(dir, term.pid!);
      if (c.hook === "other-session") hookRow(dir, term.pid!, { sessionId: REF2 });
      if (c.hook === "killed") { hookRow(dir, gone.pid!); await stop(gone); }
      if (c.hook === "recycled") hookRow(dir, term.pid!, { procStart: "1" });
      if (c.hook === "foreign") hookRow(dir, 999999, { procStart: null, pidDomain: "linux:other-host:pid:[7]" });
      if (c.hook === "own-group") hookRow(dir, own.pid!);
      if (c.hook === "broken-young") { fs.mkdirSync(terminalsDir(dir), { recursive: true }); fs.writeFileSync(path.join(terminalsDir(dir), "1.json"), "{ half a fi"); }
      if (c.claudeRegistry === "live-twin") registryRow(dir, term.pid!, { procStart: processStart(term.pid!), pidDomain: localPidDomain() });
      const fake = c.cli ? fakeCli(c.cli.mode, c.cli.live) : null;
      if (c.hook === "foreign" && localPidDomain() === null) return; // only Linux names a pid namespace
      const t0 = Date.now();
      const v = await support(dir, { cli: fake?.cli, cliEnv: fake?.env }).check(c.ref ?? REF, { ownPgid: c.hook === "own-group" ? own.pid! : null, transcript: false });
      assert.equal(v.ok ? "ok" : v.reason, c.expect, v.ok ? "" : v.detail);
      if (c.detail) assert.match(v.ok ? "" : v.detail, c.detail);
      if (c.fast) assert.ok(Date.now() - t0 < 1000, `answered in ${Date.now() - t0} ms: the command (timeout 1500 ms) was waited for`);
    });
  }

  test("a terminal opens the session, then exits: refused, then allowed; with kill -9 it is allowed too, because the process is gone", async () => {
    const dir = configDir();
    const s = support(dir);
    const env = (pid: number) => ({ CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1", CLAUDE_PID: String(pid) });
    const hook = (event: "start" | "end", pid: number) =>
      runHook({ event, configDir: dir, stdin: JSON.stringify({ session_id: REF, cwd: "/w" }), env: env(pid), ppid: 1 }, { ancestors: () => [pid] });
    assert.equal((await s.check(REF, { transcript: false })).ok, true, "before: nothing open");
    const a = sleeper();
    assert.equal(hook("start", a.pid!).done, "registered");
    assert.equal((await s.check(REF, { transcript: false })).ok, false, "open in a terminal: refused");
    assert.equal(hook("end", a.pid!).done, "unregistered");
    assert.equal((await s.check(REF, { transcript: false })).ok, true, "/exit: allowed");
    const b = sleeper();
    hook("start", b.pid!);
    assert.equal((await s.check(REF, { transcript: false })).ok, false);
    await stop(b);
    assert.equal((await s.check(REF, { transcript: false })).ok, true, "kill -9: no SessionEnd, but the process is gone");
  });

  test("the rows add to the live list and to the look the connector takes while its own agent works", async () => {
    const dir = configDir();
    const term = sleeper();
    const own = sleeper({ detached: true });
    hookRow(dir, term.pid!);
    hookRow(dir, own.pid!, { sessionId: REF2 });
    const fake = fakeCli("ok", []);
    const s = support(dir, { cli: fake.cli, cliEnv: fake.env });
    const live = await s.liveEntries();
    assert.deepEqual(live.filter((e) => e.via === "hook").map((e) => [e.pid, e.sessionId]).sort(), [[term.pid, REF], [own.pid, REF2]].sort());
    assert.equal(s.peek(REF, null)?.twin?.pid, term.pid, "peek sees the terminal");
    assert.equal(s.peek(REF, own.pid!)?.twin?.pid, term.pid, "another process group is not this connector's own");
    assert.equal(s.peek(REF2, own.pid!)?.twin, null, "the process group that is its own is not a twin");
    assert.equal(s.peek(REF3, null)?.twin, null);
  });
});

describe("what is reported to Claw", () => {
  test("titles are one short line with no credential in it", () => {
    const rows: Array<[string, string]> = [
      ["multi\nline\ttitle", "multi line title"],
      ["token is ghp_abcdefghijklmnopqrstuvwxyz0123456789", "token is [hidden]"],
      ["x".repeat(200), `${"x".repeat(79)}…`],
      ["", ""],
    ];
    for (const [raw, want] of rows) assert.equal(cleanTitle(raw), want);
  });

  test("the list is cut from the oldest end until the capabilities fit the limit Claw puts on them", () => {
    const base = { ask_mode: "default", modes: ["default", "plan"], roots: ["/work"], protocol: 1 };
    const items: Resumable[] = Array.from({ length: 40 }, (_, i) => ({
      ref: REF, title: "t".repeat(80), cwd: `/work/${"d".repeat(120)}`, updated_at: 1_700_000_000 - i, state: "idle",
    }));
    const caps = fitResumable(base, items) as { resumable: Resumable[] };
    assert.ok(new TextEncoder().encode(JSON.stringify(caps)).length <= 4096);
    assert.ok(caps.resumable.length > 0 && caps.resumable.length <= MAX_REPORTED);
    assert.deepEqual(caps.resumable, items.slice(0, caps.resumable.length), "the newest are kept, in order");
    // No room at all: the key is left out. An empty list would be the bytes that make a heartbeat invalid.
    const edge = { ...base, roots: ["/".concat("x".repeat(4010))] };
    assert.ok(new TextEncoder().encode(JSON.stringify(edge)).length <= 4096 && new TextEncoder().encode(JSON.stringify({ ...edge, resumable: [] })).length > 4096, "the case is the one that matters");
    assert.deepEqual(fitResumable(edge, items), edge);
    assert.deepEqual(fitResumable(base, []), { ...base, resumable: [] }, "nothing to offer, room to say so");
    // The flag that says a conversation in a terminal can be watched never makes a valid heartbeat invalid.
    const bare = new TextEncoder().encode(JSON.stringify({ ...base, roots: ["/"] })).length;
    const near = { ...base, roots: ["/".concat("x".repeat(4090 - bare))] };
    const flagged = { ...near, watch_live: true };
    assert.ok(new TextEncoder().encode(JSON.stringify(near)).length <= 4096 && new TextEncoder().encode(JSON.stringify(flagged)).length > 4096, "the case is the one that matters");
    assert.deepEqual(fitResumable(flagged, items), near);
    assert.deepEqual(fitResumable({ ...base, watch_live: true }, []), { ...base, watch_live: true, resumable: [] }, "with room, it is said");
  });

  test("the preset: an opaque kind, the ask mode, a default command to list with, and nothing that applies to other agents", () => {
    const cfg = parseConfig(`
[[agents]]
id = "a"
preset = "claude-attach"
roots = ["${os.tmpdir()}"]
[[agents]]
id = "b"
preset = "claude-attach"
attach_cli = "/opt/claude/bin/claude"
roots = ["${os.tmpdir()}"]
[[agents]]
id = "c"
preset = "claude"
roots = ["${os.tmpdir()}"]
`);
    assert.deepEqual(cfg.agents.map((a) => [a.kind, a.askMode, a.attach?.cli ?? null]), [["attach", "default", "claude"], ["attach", "default", "/opt/claude/bin/claude"], ["claude", "default", null]]);
    assert.throws(() => parseConfig(`[[agents]]\nid = "c"\npreset = "claude"\nattach_cli = "claude"\nroots = ["${os.tmpdir()}"]`), ConfigError);
    assert.throws(() => parseConfig(`[[agents]]\nid = "c"\npreset = "claude-attach"\nattach_cli = ""\nroots = ["${os.tmpdir()}"]`), ConfigError);
  });
});

describe("which user turns of a terminal's transcript are a person's prompt (what a phone shows as typed in the terminal)", () => {
  // The shapes Claude Code 2.1.285-2.1.319 writes (measured on real transcripts; ids, paths and words replaced).
  const base = { parentUuid: "00000000-0000-4000-8000-000000000001", isSidechain: false, userType: "external", entrypoint: "cli", version: "2.1.312", sessionId: REF, cwd: "/home/dev/repo", timestamp: "2026-11-11T08:00:00.000Z" };
  const human = { promptId: "11111111-1111-4111-8111-111111111111", origin: { kind: "human" }, promptSource: "typed", turnOrigin: "human", permissionMode: "default" };
  const line = (o: Record<string, unknown>) => JSON.stringify({ ...base, uuid: "22222222-2222-4222-8222-222222222222", ...o });
  const user = (content: unknown, o: Record<string, unknown> = {}) => line({ type: "user", message: { role: "user", content }, ...o });
  const shown = (l: string) => transcriptUpdates(l).map((u) => (u.type === "user_message_chunk" ? (u.update.content as { text: string }).text : u.type));
  const NOTIFICATION = "<task-notification>\n<task-id>a0b1c2d3e4f5a6b7c</task-id>\n<tool-use-id>toolu_01AAAAAAAAAAAAAAAAAAAAAA</tool-use-id>\n"
    + "<output-file>/tmp/claude-0/-home-dev-repo/33333333-3333-4333-8333-333333333333/tasks/a0b1c2d3e4f5a6b7c.output</output-file>\n"
    + "<status>completed</status>\n<summary>Agent \"Fix the parser\" completed</summary>\n<result>done</result>\n</task-notification>";
  const PEER = "Another Claude session sent a message:\n<cross-session-message from=\"uds:/tmp/cc-socks/1234.sock\" name=\"other\">\nplease rebase\n</cross-session-message>";

  test("a typed prompt, an accepted suggestion, a queued one and one sent through the SDK are shown", () => {
    assert.deepEqual(shown(user("fix the failing test in parser.ts", human)), ["fix the failing test in parser.ts"]);
    assert.deepEqual(shown(user("yes", { ...human, promptSource: "suggestion_accepted" })), ["yes"]);
    assert.deepEqual(shown(user("and the docs", { ...human, promptSource: "queued" })), ["and the docs"]);
    assert.deepEqual(shown(user([{ type: "text", text: "from the SDK" }], { ...human, promptSource: "sdk" })), ["from the SDK"]);
    assert.deepEqual(shown(user([{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }, { type: "text", text: "[Image #1] what is this" }], human)),
      ["[Image #1] what is this"]);
  });

  test("a prompt that mentions or even starts with a harness tag is still the person's when the entry says so", () => {
    const prose = "why does the chat show <task-notification> blocks as typed in the terminal?";
    assert.deepEqual(shown(user(prose, human)), [prose]);
    assert.deepEqual(shown(user(prose)), [prose], "an entry that says nothing: only the start of its text is looked at");
    assert.deepEqual(shown(user(`${NOTIFICATION}\nwhat does this mean?`, human)), [`${NOTIFICATION}\nwhat does this mean?`], "pasted at the terminal");
    assert.deepEqual(shown(user("/compact")), ["/compact"], "a slash command as typed, from a Claude Code that does not say where it came from");
  });

  test("a background task's notification is nothing to show: it only tells the session of the turn Claude Code takes on its own", () => {
    const notification = { promptId: "44444444-4444-4444-8444-444444444444", origin: { kind: "task-notification", producer: "session-task", runId: "0abc-def" },
      promptSource: "system", turnOrigin: "task_notification", queueSkipAttachments: true, permissionMode: "bypassPermissions" };
    assert.deepEqual(shown(user(NOTIFICATION, notification)), ["task_notified"], "never sent on (terminal-own-turn.test.ts)");
    assert.deepEqual(shown(user(NOTIFICATION, { origin: { kind: "task-notification" } })), ["task_notified"], "by origin alone");
    assert.deepEqual(shown(user(NOTIFICATION, { promptSource: "system" })), [], "by promptSource alone");
    assert.deepEqual(shown(user(NOTIFICATION)), [], "an entry that says nothing: by how it begins");
    assert.deepEqual(shown(user(`\n${NOTIFICATION}`)), [], "(leading blank lines included)");
  });

  test("a message from another session or a sub-agent, a scheduled prompt and a reminder are nothing", () => {
    const peer = { origin: { kind: "peer", from: "uds:/tmp/cc-socks/1234.sock", name: "other", body: "please rebase" }, promptSource: "system", turnOrigin: "peer", isMeta: true };
    assert.deepEqual(shown(user(PEER, peer)), []);
    assert.deepEqual(shown(user(PEER, { ...peer, isMeta: false })), [], "by origin, without isMeta");
    assert.deepEqual(shown(user(PEER)), [], "an entry that says nothing: by how it begins");
    assert.deepEqual(shown(user("<agent-message from=\"a0123456789abcdef\">\nI am done\n</agent-message>")), []);
    assert.deepEqual(shown(user("check the deploy and report", { promptSource: "system", turnOrigin: "scheduled", isMeta: true })), [], "a scheduled prompt");
    assert.deepEqual(shown(user("check the deploy and report", { promptSource: "system", turnOrigin: "scheduled" })), [], "... without isMeta");
    assert.deepEqual(shown(user("<system-reminder>\nThe date changed.\n</system-reminder>")), []);
  });

  test("a tool's result is a step's end, never words; a slash command's and a `!` command's lines and a compacted summary are nothing", () => {
    const result = user([{ tool_use_id: "toolu_01BBBBBBBBBBBBBBBBBBBBBB", type: "tool_result", content: "file contents", is_error: false }],
      { toolUseResult: { stdout: "file contents", stderr: "", interrupted: false }, sourceToolAssistantUUID: "55555555-5555-4555-8555-555555555555" });
    assert.deepEqual(transcriptUpdates(result).map((u) => u.type), ["tool_call_update"]);
    assert.deepEqual(shown(user([{ type: "text", text: "the output of a tool, as text" }], { toolUseResult: "x" })), []);
    assert.deepEqual(shown(user("<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>")), []);
    assert.deepEqual(shown(user("<local-command-stdout>Compacted</local-command-stdout>", { turnOrigin: "human" })), []);
    assert.deepEqual(shown(user("<bash-input>ls /tmp</bash-input>")), []);
    assert.deepEqual(shown(user("This session is being continued from a previous conversation that ran out of context. The summary below ...",
      { isCompactSummary: true, isVisibleInTranscriptOnly: true, turnOrigin: "human" })), []);
  });

  test("a pasted block is the text that was pasted: the phone's message of several lines matches what it typed, and shows as given", () => {
    // (Claude Code 2.1.285: a 4-line message from the phone, pasted, recorded in place of `[Pasted text #1 +3 lines]`)
    const phone = "Quoted your earlier reply:\n> the terminal said something\n\nis this expected?";
    const recorded = `\n\n<pasted_content id="1fe5">\n${phone}\n</pasted_content id="1fe5">\n`;
    assert.deepEqual(shown(user(recorded, human)), [phone]);
    assert.equal(unwrapPasted(`look at this\n\n<pasted_content id="2a">\nline a\nline b\n</pasted_content id="2a">\n\nand fix it`), "look at this\nline a\nline b\nand fix it");
    assert.equal(unwrapPasted(`<pasted_content id="1">\nx\n</pasted_content id="2">`), `<pasted_content id="1">\nx\n</pasted_content id="2">`, "ids that do not pair are left");
    assert.equal(unwrapPasted("a prompt that names <pasted_content id=\"1\"> in prose"), "a prompt that names <pasted_content id=\"1\"> in prose");
    const updates = (doc: Record<string, unknown>) => transcriptUpdates(line(doc)).map(({ type, update }) => ({ type, update }));
    assert.deepEqual(updates({ type: "queue-operation", operation: "enqueue", content: recorded }), [{ type: "queued", update: { text: phone } }]);
    assert.deepEqual(updates({ type: "attachment", attachment: { type: "queued_command", prompt: recorded, commandMode: "prompt", origin: { kind: "human" } } }),
      [{ type: "queued_taken", update: { text: phone } }]);
  });

  test("Claude Code's interrupt note is never a prompt: it ends the terminal's turn (turn_interrupted, never sent on)", () => {
    assert.deepEqual(shown(user([{ type: "text", text: "[Request interrupted by user for tool use]" }])), ["turn_interrupted"]);
    assert.deepEqual(shown(user("[Request interrupted by user]")), ["turn_interrupted"]);
    assert.deepEqual(shown(user("[Request interrupted by user] is what it printed", human)), ["[Request interrupted by user] is what it printed"]);
  });
});

describe("reading a transcript another process writes", () => {
  test("each line becomes what an adapter would have sent; what a phone has no use for is nothing", () => {
    const j = (d: unknown) => JSON.stringify(d);
    const rows: Array<[string, string, Array<[string, unknown]>]> = [
      ["the user's words", j({ type: "user", message: { role: "user", content: "hi" } }), [["user_message_chunk", "hi"]]],
      ["the agent's words", j({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }), [["agent_message_chunk", "ok"]]],
      ["a step it starts", j({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a/b.ts" } }] } }), [["tool_call", "Read: /a/b.ts"]]],
      ["how a step ended", j({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "boom" }] }] } }), [["tool_call_update", "failed"]]],
      ["thinking", j({ type: "assistant", message: { content: [{ type: "thinking", thinking: "x" }] } }), []],
      ["a sub-agent", j({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "x" }] } }), []],
      ["Claude Code's own lines", j({ type: "user", isMeta: true, message: { content: "x" } }), []],
      ["a summary", j({ type: "summary", summary: "x" }), []],
      ["not JSON", "{ half", []],
      ["empty text", j({ type: "assistant", message: { content: [{ type: "text", text: "  " }] } }), []],
    ];
    for (const [what, line, want] of rows) {
      const got = transcriptUpdates(line).map((u) => [u.type, u.type === "tool_call" ? u.update.title : u.type === "tool_call_update" ? u.update.status : (u.update.content as { text: string }).text]);
      assert.deepEqual(got, want, what);
    }
  });

  test("the tail reads only what is new, waits for a line to be whole, survives a character split across reads and a rewrite", () => {
    const file = path.join(tmpdir("cc-tail-"), "t.jsonl");
    let where: string | null = null;
    const tail = new TranscriptTail(() => where);
    assert.deepEqual(tail.backlog(), [], "no file yet");
    where = file;
    const say = (t: string) => `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t } ] } })}\n`;
    fs.writeFileSync(file, Array.from({ length: 30 }, (_, i) => say(`old ${i}`)).join(""));
    const texts = (us: ReturnType<TranscriptTail["poll"]>) => us.map((u) => (u.update.content as { text: string }).text);
    assert.deepEqual(texts(new TranscriptTail(() => file).backlog()).length, 20, "the backlog is the last twenty");
    // A backlog read that ends inside a character keeps its first bytes: the line completes on the next poll, whole.
    const cutFile = path.join(path.dirname(file), "cut.jsonl");
    const whole = Buffer.from(say("下一步"));
    const mid = whole.indexOf(Buffer.from("下")) + 2;
    fs.writeFileSync(cutFile, Buffer.concat([Buffer.from(say("before")), whole.subarray(0, mid)]));
    const cutTail = new TranscriptTail(() => cutFile);
    assert.deepEqual(texts(cutTail.backlog()), ["before"]);
    fs.appendFileSync(cutFile, whole.subarray(mid));
    assert.deepEqual(texts(cutTail.poll()), ["下一步"]);
    tail.fromEnd();
    assert.deepEqual(tail.poll(), []);
    const line = Buffer.from(say("完成了"));
    const cut = line.indexOf(Buffer.from("完")) + 1;   // inside the character
    fs.appendFileSync(file, line.subarray(0, cut));
    assert.deepEqual(tail.poll(), [], "half a line is held");
    fs.appendFileSync(file, line.subarray(cut));
    assert.deepEqual(texts(tail.poll()), ["完成了"]);
    fs.writeFileSync(file, say("rewritten"));
    assert.deepEqual(tail.poll(), [], "a rewritten file is followed from its new end");
    fs.appendFileSync(file, say("after"));
    assert.deepEqual(texts(tail.poll()), ["after"]);
  });

  test("a read that fails part way through a look keeps what the reads before it gave; the next look reads on (codex r1 on #674)", () => {
    const file = path.join(tmpdir("cc-tail-"), "t.jsonl");
    fs.writeFileSync(file, "");
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    const line = (o: Record<string, unknown>) => `${JSON.stringify({ sessionId: "s", isSidechain: false, ...o })}\n`;
    const step = (id: string) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "true" } }] } });
    fs.appendFileSync(file, step("toolu_first") + line({ type: "attachment", attachment: { type: "prompt_snapshot", text: "x".repeat(600_000) } }) + step("toolu_after"));
    const real = fs.readSync;
    let reads = 0;
    (fs as { readSync: unknown }).readSync = (...a: unknown[]) => { if (++reads === 2) throw new Error("EIO"); return (real as (...x: unknown[]) => number)(...a); };
    let got: ReturnType<TranscriptTail["poll"]>;
    try { got = tail.poll(); } finally { (fs as { readSync: unknown }).readSync = real; }
    assert.deepEqual(got.filter((u) => u.type === "tool_call").map((u) => u.update.toolCallId), ["toolu_first"], "the first read's step is kept");
    assert.deepEqual(tail.poll().filter((u) => u.type === "tool_call").map((u) => u.update.toolCallId), ["toolu_after"], "the next look reads on");
  });

  test("a step written after a large line (Claude Code's prompt_snapshot attachment) comes on the first look, not a look per 256 KB later (#505 acceptance)", () => {
    const file = path.join(tmpdir("cc-tail-"), "t.jsonl");
    fs.writeFileSync(file, "");
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    const line = (o: Record<string, unknown>) => `${JSON.stringify({ sessionId: "s", isSidechain: false, ...o })}\n`;
    for (const size of [900_000, 1_500_000]) {   // (one Claude Code reads whole, one past the line limit it skips)
      fs.appendFileSync(file, line({ type: "user", message: { role: "user", content: "run it" } })
        + line({ type: "attachment", attachment: { type: "prompt_snapshot", text: "x".repeat(size) } })
        + line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${size}`, name: "Bash", input: { command: "sleep 3" } }] } }));
      const got = tail.poll();
      assert.deepEqual(got.filter((u) => u.type === "tool_call").map((u) => u.update.toolCallId), [`toolu_${size}`], `after ${size} bytes`);
    }
  });
});

describe("a watch that starts again after a restart reads on from where the last one stopped (`mark`)", () => {
  type Updates = ReturnType<TranscriptTail["poll"]>;
  const line = (o: Record<string, unknown>) => `${JSON.stringify({ sessionId: REF, isSidechain: false, ...o })}\n`;
  const say = (text: string) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const texts = (us: Updates) => us.map((u) => (u.update.content as { text: string }).text);
  const transcript = (content: string | Buffer) => {
    const file = path.join(tmpdir("cc-mark-"), "t.jsonl");
    fs.writeFileSync(file, content);
    return file;
  };
  /** A watch of `file` that has read all that is in it, and stops. */
  const stopped = (file: string) => {
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    tail.poll();
    return tail.mark()!;
  };
  /** What the watch after it tells at its first look, `mark` handed on as the session record does (JSON). */
  const next = (file: string, mark: ReturnType<TranscriptTail["mark"]> | undefined) => {
    const tail = new TranscriptTail(() => file);
    tail.fromEnd(mark ? JSON.parse(JSON.stringify(mark)) : undefined);
    return { first: tail.poll(), tail };
  };

  test("what was written in between comes once, whatever the last look ended in: a whole line, half a line, half a character", () => {
    const half = Buffer.from(say("下一步"));
    for (const [what, cut] of [["a whole line", half.length], ["half a line", 40], ["half a character", half.indexOf(Buffer.from("下")) + 1]] as const) {
      const file = transcript(say("old"));
      const tail = new TranscriptTail(() => file);
      tail.fromEnd();
      fs.appendFileSync(file, Buffer.concat([Buffer.from(say("told")), half.subarray(0, cut)]));
      const before = texts(tail.poll());
      const mark = tail.mark();
      fs.appendFileSync(file, Buffer.concat([half.subarray(cut), Buffer.from(say("last"))]));
      const after = next(file, mark);
      assert.deepEqual([...before, ...texts(after.first)], ["told", "下一步", "last"], what);
      fs.appendFileSync(file, say("new"));
      assert.deepEqual(texts(after.tail.poll()), ["new"], `${what}: and goes on`);
    }
    // The history a watch begins with is told as well: the mark lies after it, before the half line under it.
    const file = transcript(Buffer.concat([Buffer.from(say("old")), half.subarray(0, 40)]));
    const first = new TranscriptTail(() => file);
    assert.deepEqual(texts(first.backlog()), ["old"]);
    const mark = first.mark();
    fs.appendFileSync(file, half.subarray(40));
    assert.deepEqual(texts(next(file, mark).first), ["下一步"]);
  });

  test("a line too long to hold that was being skipped is skipped whole again, and what follows it comes", () => {
    const file = transcript(say("old"));
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    const long = say("x".repeat(1_500_000));
    fs.appendFileSync(file, say("told") + long.slice(0, 1_300_000));
    assert.deepEqual(texts(tail.poll()), ["told"]);
    const inside = tail.mark();
    fs.appendFileSync(file, long.slice(1_300_000) + say("after"));
    assert.deepEqual(texts(next(file, inside).first), ["after"], "stopped inside it");
    assert.deepEqual(texts(tail.poll()), ["after"]);
    const past = tail.mark();
    fs.appendFileSync(file, say("new"));
    assert.deepEqual(texts(next(file, past).first), ["new"], "stopped after it");
  });

  test("a call told before the stop is not told again by its other line, and a prompt is taken back once, also across the stop", () => {
    const started = line({ type: "call-started", toolUseId: "toolu_1", name: "Bash", input: { command: "true" } });
    const used = line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "true" } }] } });
    const prompt = (uuid: string, text: string) => line({ type: "user", uuid, parentUuid: "root", origin: { kind: "human" }, message: { role: "user", content: text } });
    const file = transcript("");
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    const of = (us: Updates) => us.map((u) => `${u.type} ${String(u.update.toolCallId ?? u.update.messageId)}`);
    fs.appendFileSync(file, started + prompt("p1", "one"));
    assert.deepEqual(of(tail.poll()), ["tool_call toolu_1", "user_message_chunk p1"]);
    fs.appendFileSync(file, prompt("p2", "two"));
    assert.deepEqual(of(tail.poll()), ["user_message_retracted p1", "user_message_chunk p2"]);
    const mark = tail.mark();
    fs.appendFileSync(file, used + prompt("p3", "three"));
    assert.deepEqual(of(next(file, mark).first), ["user_message_retracted p2", "user_message_chunk p3"]);
    // Stopped before its first look, a watch that found prompts taken back has not told them: the next one starts from the end and does.
    const early = new TranscriptTail(() => file);
    early.fromEnd();
    assert.equal(early.mark(), null);
    early.poll();
    assert.equal(early.mark()!.offset, fs.statSync(file).size);
  });

  test("from the end, with nothing of what is there told: no mark, one too old, too much written since, another, a shorter or a rewritten file", () => {
    const MiB = 1024 * 1024;
    const filler = (bytes: number) => { const l = say("y".repeat(MiB / 2)); return l.repeat(Math.ceil(bytes / l.length)); };
    const cases: Array<[string, (file: string, mark: NonNullable<ReturnType<TranscriptTail["mark"]>>) => ReturnType<TranscriptTail["mark"]> | undefined, boolean]> = [
      ["no mark", () => undefined, false],
      ["just now", (_, m) => m, true],
      ["nine minutes", (_, m) => ({ ...m, at: m.at - 9 * 60_000 }), true],
      ["eleven minutes", (_, m) => ({ ...m, at: m.at - 11 * 60_000 }), false],
      ["3 MiB more", (f, m) => { fs.appendFileSync(f, filler(3 * MiB)); return m; }, true],
      ["5 MiB more", (f, m) => { fs.appendFileSync(f, filler(5 * MiB)); return m; }, false],
      ["another file", (_, m) => ({ ...m, file: `${m.file}.other` }), false],
      ["shorter", (f, m) => { fs.writeFileSync(f, say("s")); return m; }, false],
      ["rewritten, longer", (f, m) => { fs.writeFileSync(f, say("a rewritten line that is longer than the one before") + say("gap")); return m; }, false],
    ];
    for (const [what, change, resumes] of cases) {
      const file = transcript(say("old one"));
      const mark = stopped(file);
      fs.appendFileSync(file, say("gap"));
      const { first, tail } = next(file, change(file, mark));
      assert.equal(texts(first).includes("gap"), resumes, what);
      if (!resumes) assert.deepEqual(first, [], what);
      fs.appendFileSync(file, say("new"));
      assert.deepEqual(texts(tail.poll()), ["new"], `${what}: and goes on`);
    }
  });
});

describe("a step is told from the first line that names its call (Claude Code 2.1.358 writes a `call-started` line as a call starts)", () => {
  // The shapes measured on 2.1.358, ids and words replaced. In its auto mode the `tool_use` line comes 2.4-3.7 s after the
  // `call-started` one, for a short command together with its result; in bypass mode both come at once, in either order.
  const at = (s: number) => new Date(Date.parse("2026-12-28T04:56:00.000Z") + s * 1000).toISOString();
  const input = (n: number) => ({ command: `sleep ${n}`, description: `wait ${n} seconds` });
  const started = (id: string, n: number, s: number, o: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "call-started", sessionId: REF, timestamp: at(s), toolUseId: id, name: "Bash", input: input(n), promptUuid: "p-1", lastRowUuid: "r-1", ...o });
  const entry = (o: Record<string, unknown>) => JSON.stringify({ parentUuid: "r-1", isSidechain: false, uuid: "u-1", sessionId: REF, ...o });
  const says = (text: string, s: number) => entry({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, timestamp: at(s) });
  const call = (id: string, n: number, s: number, text?: string) => entry({
    type: "assistant", timestamp: at(s),
    message: { role: "assistant", content: [...(text ? [{ type: "text", text }] : []), { type: "tool_use", id, name: "Bash", input: input(n) }] },
  });
  const result = (id: string, s: number) => entry({ type: "user", timestamp: at(s), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, toolUseResult: {} });

  type Updates = ReturnType<TranscriptTail["poll"]>;
  /** One word per update: `start a`, `over a`, or the words said. */
  const told = (us: Updates) => us.map((u) => (u.type === "tool_call" ? `start ${String(u.update.toolCallId)}` : u.type === "tool_call_update" ? `over ${String(u.update.toolCallId)}`
    : String((u.update.content as { text?: string } | undefined)?.text ?? u.type)));
  const transcript = (...lines: string[]) => {
    const file = path.join(tmpdir("cc-tail-"), "t.jsonl");
    const add = (...more: string[]) => fs.appendFileSync(file, more.map((l) => `${l}\n`).join(""));
    fs.writeFileSync(file, "");
    add(...lines);
    return { file, add };
  };
  /** A watch of an empty transcript: what each look told, the lines of `looks[i]` written before it. */
  const watched = (...looks: string[][]) => {
    const { file, add } = transcript();
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    return looks.map((lines) => { add(...lines); return tail.poll(); });
  };

  test("call-started first: the step is told at once, as its tool_use line would have told it, dated when it started; that line then tells only its words", () => {
    const [first, late, over] = watched([started("a", 2, 19)], [call("a", 2, 18, "Waiting a moment.")], [result("a", 21), says("Done.", 22)]);
    const [, asToolUse] = transcriptUpdates(call("a", 2, 18, "Waiting a moment."));
    assert.equal(asToolUse?.type, "tool_call");
    assert.deepEqual(first, [{ ...asToolUse!, at: Date.parse(at(19)) }], "same title, input and tool name; its own time");
    assert.equal(first![0]!.update.title, "Bash: wait 2 seconds");
    assert.deepEqual(told(late!), ["Waiting a moment."]);
    assert.deepEqual(told(over!), ["over a", "Done."]);
  });

  test("tool_use first, or both in one look, in either order: one step", () => {
    assert.deepEqual(watched([call("a", 2, 18)], [started("a", 2, 19)], [result("a", 21)]).map(told), [["start a"], [], ["over a"]]);
    assert.deepEqual(watched([started("a", 2, 19), call("a", 2, 18), result("a", 21)]).map(told), [["start a", "over a"]]);
    assert.deepEqual(watched([call("a", 2, 18), started("a", 2, 19), result("a", 21)]).map(told), [["start a", "over a"]]);
  });

  test("an older Claude Code, which writes no such line: as before", () => {
    assert.deepEqual(watched([call("a", 2, 18, "First."), result("a", 21)], [call("b", 3, 22), result("b", 25)]).map(told), [["First.", "start a", "over a"], ["start b", "over b"]]);
  });

  test("several calls of one message: each told once, in the order they started, whatever ends first", () => {
    const both = entry({ type: "assistant", timestamp: at(18), message: { role: "assistant", content: ["a", "b", "c"].map((id, i) => ({ type: "tool_use", id, name: "Bash", input: input(i) })) } });
    assert.deepEqual(watched([started("a", 0, 19), started("b", 1, 19)], [says("Three at once.", 18), both], [result("b", 20), result("a", 21), started("c", 2, 21)], [result("c", 23)]).map(told),
      [["start a", "start b"], ["Three at once.", "start c"], ["over b", "over a"], ["over c"]]);
    assert.deepEqual(watched([started("a", 0, 19), started("b", 1, 19), call("a", 0, 18), call("b", 1, 18), call("c", 2, 18), result("a", 20)]).map(told), [["start a", "start b", "start c", "over a"]],
      "each call on a line of its own");
  });

  test("a call-started line that does not say its call tells nothing, and the tool_use line tells the step as before", () => {
    for (const [what, o] of Object.entries({
      "no id": { toolUseId: undefined }, "an id that is no text": { toolUseId: 7 }, "an empty id": { toolUseId: "" },
      "no name": { name: undefined }, "a name that is no text": { name: { is: "Bash" } }, "no input": { input: undefined }, "an input that is no object": { input: "sleep 2" },
      "a sub-agent's": { isSidechain: true },
    })) {
      const [first, late] = watched([started("a", 2, 19, o)], [call("a", 2, 18)]);
      assert.deepEqual(told(first!), [], what);
      assert.deepEqual(told(late!), ["start a"], what);
      assert.equal(late![0]!.update.title, "Bash: wait 2 seconds", what);
    }
    const [undated] = watched([started("a", 2, 19, { timestamp: "soon" })]);
    assert.deepEqual([told(undated!), undated![0]!.at], [["start a"], undefined], "no time: dated when it is sent");
  });

  test("the history a watch starts with has each call once, in order, and counts it once; what comes after it tells none again", () => {
    const { file, add } = transcript(...Array.from({ length: 12 }, (_, i) => [started(`c${i}`, i, i), call(`c${i}`, i, i), result(`c${i}`, i + 1)]).flat(), started("last", 2, 50));
    const tail = new TranscriptTail(() => file);
    const want = Array.from({ length: 12 }, (_, i) => [`start c${i}`, `over c${i}`]).flat();
    assert.deepEqual(told(tail.backlog()), [...want, "start last"].slice(-20), "the last twenty");
    add(call("last", 2, 49, "The last one."), result("last", 52));
    assert.deepEqual(told(tail.poll()), ["The last one.", "over last"]);
    assert.deepEqual(told(tail.backlog()), [...want, "start last", "The last one.", "over last"].slice(-20), "a history read again is whole");
  });

  test("a watch that starts again from the end tells no call twice that started before it, and reads a line still being written whole", () => {
    const { file, add } = transcript(started("a", 2, 19));
    const line = started("b", 3, 20);
    fs.appendFileSync(file, line.slice(0, 80));
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    assert.deepEqual(tail.poll(), []);
    add(line.slice(80), call("a", 2, 18, "Two at once."), call("b", 3, 18));
    assert.deepEqual(told(tail.poll()), ["start b", "Two at once."]);
  });

  test("a call-started line too long to hold is passed over; one that is only long is read", () => {
    const long = (n: number) => ({ input: { ...input(2), content: "x".repeat(n) } });
    assert.deepEqual(watched([started("a", 2, 19, long(900_000))], [call("a", 2, 18)]).map(told), [["start a"], []]);
    assert.deepEqual(watched([started("a", 2, 19, long(1_500_000)), started("b", 2, 20)], [call("a", 2, 18)]).map(told), [["start b"], ["start a"]]);
  });

  test("the calls remembered are bounded: the oldest are forgotten first", () => {
    const many = Array.from({ length: 1_001 }, (_, i) => started(`c${i}`, i, 19));
    const [first, again] = watched(many, [call("c0", 0, 18), call("c1000", 1_000, 18), call("c500", 500, 18)]);
    assert.equal(first!.length, 1_001);
    assert.deepEqual(told(again!), ["start c0"]);
  });
});

// ---- the connector, end to end ---------------------------------------------------------------------------

const hs: Harness[] = [];
after(async () => { for (const h of hs) await h.close(); });

async function attachHarness(o: { live?: Array<Record<string, unknown>>; cliMode?: string; env?: Record<string, string>; timing?: Record<string, number>; sessions?: AttachOptions["sessions"]; approval?: "ask" | "never"; askMode?: string } = {}): Promise<Harness> {
  const work = tmpdir("cc-work-");
  const h = await Harness.create({
    work, env: o.env, timing: o.timing, approval: o.approval, askMode: o.askMode,
    attach: {
      live: o.live, cliMode: o.cliMode,
      sessions: o.sessions ?? [
        { sessionId: REF, cwd: work, title: "Fix the flaky test", updatedAt: "2026-10-29T10:00:00.000Z" },
        { sessionId: REF2, cwd: work, title: "Second", updatedAt: "2026-10-29T09:00:00.000Z" },
        { sessionId: REF3, cwd: "/definitely/not/under/the/roots", title: "Elsewhere", updatedAt: "2026-10-29T11:00:00.000Z" },
      ],
    },
  });
  hs.push(h);
  return h;
}

/** What Claw sends with a takeover the person has just confirmed: the flag and until when the confirmation holds. */
const fresh = () => ({ takeover: true, takeover_until: Date.now() + 5 * 60_000 });
const closedReason = (h: Harness, sid: string) => h.claw.eventsOf(sid, "session_closed")[0]?.data.reason;
const adapterMethods = (h: Harness) => h.adapterLog().map((l) => l.method).filter(Boolean);

// The shapes Claude Code writes, as measured on 2.1.312 (claude-agent-acp 0.99.0) and 2.1.319 (a terminal), contents cut.
const jl = (...entries: Array<Record<string, unknown>>) => entries.map((e) => JSON.stringify(e) + "\n").join("");
const SDK = { entrypoint: "sdk-cli", userType: "external", isSidechain: false, sessionId: REF };
const CLI = { ...SDK, entrypoint: "cli" };
const agentTurn = (text: string) => [
  { type: "queue-operation", operation: "enqueue", sessionId: REF },
  { type: "queue-operation", operation: "dequeue", sessionId: REF },
  { ...SDK, type: "user", message: { role: "user", content: text }, promptSource: "sdk", origin: { kind: "human" } },
  { type: "api-request", sessionId: REF },
  { ...SDK, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
];
/** The agent's own turn that started a background task (`run_in_background`), which records the task's id. */
const startedTask = (id: string) => [
  ...agentTurn("run the tests in the background"),
  { ...SDK, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${id}`, name: "Bash", input: {} }] } },
  { ...SDK, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${id}`, content: "running" }] }, toolUseResult: { stdout: "", backgroundTaskId: id } },
];
/** A background task has finished: Claude Code writes the notification as its own prompt and answers it. */
const notified = (id: string) => ({ ...SDK, type: "user", message: { role: "user", content: `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_${id}</tool-use-id>\n<status>completed</status>\n</task-notification>` }, promptSource: "system", origin: { kind: "task-notification", producer: "session-task", runId: "r1" } });
const selfTurn = [
  { type: "queue-operation", operation: "enqueue", sessionId: REF },
  { type: "queue-operation", operation: "dequeue", sessionId: REF },
  notified("bktod8m08"),
  { type: "api-request-blob", message: { role: "user", content: [{ type: "text", text: "…" }] } },
  { type: "api-request", sessionId: REF },
  { ...SDK, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
  { ...SDK, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] }, toolUseResult: {} },
  { ...SDK, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "finished" }] } },
  { ...SDK, type: "system", subtype: "turn_duration", isMeta: false },
  { type: "last-prompt", sessionId: REF }, { type: "ai-title", sessionId: REF }, { type: "mode", sessionId: REF },
];
/** A person typed a prompt in a terminal: the same session, another program. */
const typedTurn = [
  { type: "file-history-snapshot", sessionId: REF },
  { ...CLI, type: "user", message: { role: "user", content: "fix it" }, promptSource: "typed", origin: { kind: "human" } },
  { ...CLI, type: "attachment" },
  { ...CLI, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "fixed" }] } },
  { ...CLI, type: "system", subtype: "turn_duration", isMeta: false },
];

describe("who wrote what a transcript gained between two prompts", () => {
  const OWN = { entrypoint: "sdk-cli", tasks: new Set(["bktod8m08"]) };
  const classify = (text: string, own: { entrypoint: string | null; tasks: ReadonlySet<string> } = OWN) => classifyAppended(text, own, Buffer.byteLength(text));

  test("the agent's own turn on a finished background task, and its own interruption note, are its own", () => {
    assert.deepEqual(classify(jl(...selfTurn)), { by: "self", size: Buffer.byteLength(jl(...selfTurn)), tasks: [] });
    const interrupted = jl({ ...SDK, type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } });
    assert.equal(classify(interrupted).by, "self");
    assert.equal(classify("").by, "self", "nothing written");
  });

  test("a person's prompt typed in a terminal is not, nor anything another program wrote", () => {
    assert.equal(classify(jl(...typedTurn)).by, "other");
    // Even one entry of a terminal among the agent's own.
    assert.equal(classify(jl(...selfTurn, { ...CLI, type: "attachment" })).by, "other");
    // A terminal's entries with no prompt in them (opened, a slash command, closed) are still a terminal's.
    assert.equal(classify(jl({ ...CLI, type: "system", subtype: "local_command" })).by, "other");
  });

  test("a notification of a task this agent did not start is another process's turn, though it is the same program", () => {
    // Another SDK process (a second adapter, a `claude -p`) that resumed the conversation, started a task and left.
    assert.deepEqual(classify(jl(notified("bzzzzzzzz"))), { by: "other", why: "a notification of a task this agent did not start" });
    assert.equal(classify(jl({ ...notified("bktod8m08"), message: { role: "user", content: "<task-notification>no id</task-notification>" } })).by, "other");
    // A task the agent's own turn on a notification started is its own too, and so is that task's notification later.
    const chained = jl(...selfTurn.slice(0, 6), { ...SDK, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "" }] }, toolUseResult: { backgroundTaskId: "b2" } });
    assert.deepEqual(classify(chained), { by: "self", size: Buffer.byteLength(chained), tasks: ["b2"] });
    assert.equal(classify(jl(notified("b2"))).by, "other", "not before it is known");
    assert.equal(classify(jl(notified("b2")), { entrypoint: "sdk-cli", tasks: new Set(["b2"]) }).by, "self");
  });

  test("a prompt the connector did not send is someone else's turn, even from the same kind of program (`claude -p`)", () => {
    assert.equal(classify(jl(...agentTurn("hello"))).by, "other");
    assert.equal(classify(jl({ ...SDK, type: "user", message: { role: "user", content: [{ type: "image" }] } })).by, "other", "an image is a prompt too");
    assert.equal(classify(jl({ ...SDK, type: "user" })).by, "other", "a user entry that says nothing about what it is: not the agent's for certain");
    assert.equal(classify(jl({ ...SDK, type: "user", message: { role: "user", content: "x" }, origin: { kind: "something-new" } })).by, "other", "an origin not known to be the agent's own");
  });

  test("while the agent's own program is not known, any entry that names one is not its own; what cannot be read is not either", () => {
    assert.equal(classify(jl(...selfTurn), { entrypoint: null, tasks: OWN.tasks }).by, "other");
    assert.equal(classify(jl({ type: "last-prompt" }), { entrypoint: null, tasks: new Set() }).by, "self", "an entry that names no program and is no prompt");
    assert.equal(classify("{not json}\n").by, "other");
    assert.equal(classify("[1]\n").by, "other");
    assert.deepEqual(classify(jl(...selfTurn).slice(0, -5)), { by: "partial" }, "an entry still being written");
  });

  test("the program that wrote a turn, and the tasks it started, are read from the turn: one program, or none when two did", () => {
    assert.deepEqual(ownTurnOf(jl(...agentTurn("hi"))), { entrypoint: "sdk-cli", tasks: [] });
    assert.deepEqual(ownTurnOf(jl(...startedTask("bktod8m08"))), { entrypoint: "sdk-cli", tasks: ["bktod8m08"] });
    assert.equal(ownTurnOf(jl(...agentTurn("hi"), ...typedTurn)).entrypoint, null);
    assert.equal(ownTurnOf(jl({ type: "mode" })).entrypoint, null);
  });
});

describe("attach end to end", () => {
  test("the heartbeat lists what can be taken over, open ones first, then the newest, inside the roots, with its state; the kind is opaque", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF2, status: "idle" }] });
    await h.online();
    const hb = await h.claw.until("a heartbeat with the list", () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.length));
    const a = hb.agents[0];
    assert.equal(a.kind, "attach");
    assert.equal(a.capabilities.watch_live, true, "it says a conversation open in a terminal can be watched");
    assert.deepEqual(a.capabilities.resumable.map((r: any) => [r.ref, r.title, r.state]), [[REF2, "Second", "live"], [REF, "Fix the flaky test", "idle"]], "REF3 is outside the roots and is not offered");
    assert.equal(a.capabilities.resumable[1].updated_at, Date.parse("2026-10-29T10:00:00.000Z") / 1000);
    assert.equal(a.capabilities.resumable[1].cwd, fs.realpathSync(h.work));
    assert.ok(!JSON.stringify(a).includes("claude") && !JSON.stringify(a).includes("Claude"), "Claw is told nothing about the product");
  });

  test("a conversation in the folder of a Claude Code whose registry row cannot be read is reported unknown, not idle", { skip: process.platform !== "linux" }, async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF2, status: "idle" }] });
    const blind = claudeNamed(fs.realpathSync(h.work));
    await new Promise((r) => setTimeout(r, 100));
    emptyRow(h.attachDir, blind.pid!);
    await h.online();
    // (the connector may have reported once before the row was written: the report after it is the one that counts)
    const hb = await h.claw.until("a heartbeat that says REF is unknown", () => h.claw.heartbeats.find((b) =>
      b.agents[0].capabilities.resumable?.some((r: any) => r.ref === REF && r.state === "unknown")));
    // REF was "idle" (offered to take over); REF2 is still the live one its own row names
    assert.deepEqual(hb.agents[0].capabilities.resumable.map((r: any) => [r.ref, r.state]), [[REF2, "live"], [REF, "unknown"]]);
  });

  test("a session is taken over in its own directory, in the ask mode, whatever mode it was left in; a write asks", async () => {
    const h = await attachHarness({ env: { FAKE_RESUME_RESETS: "bypassPermissions", FAKE_RESUME_WARN: "1" } });
    const sid = await h.attach(REF);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.equal(started.acp_session_id, REF);
    assert.equal(started.attached, true);
    assert.equal(started.title, "Fix the flaky test");
    assert.equal(started.currentMode, "default", "the mode the transcript was left in (bypassPermissions) is replaced before any prompt");
    const log = h.adapterLog();
    const methods = adapterMethods(h);
    assert.ok(!methods.includes("session/new"), "the existing session is resumed, never a new one");
    assert.deepEqual(log.find((l) => l.method === "session/resume").params.sessionId, REF);
    assert.equal(log.find((l) => l.method === "session/resume").params.cwd, fs.realpathSync(h.work));
    assert.ok(methods.indexOf("session/set_mode") > methods.indexOf("session/resume"));
    h.prompt(sid, "write out.txt hi");
    const p = await h.permission(sid);
    assert.ok(p.data.options.length > 0, "the write is asked about, not silently allowed");
    assert.ok(!fs.existsSync(path.join(h.work, "out.txt")));
    assert.ok(h.audit().some((a) => a.kind === "permission_callback_warning_inherited"), "the inherited-mode warning is recorded, not lost");
    assert.ok(h.audit().some((a) => a.kind === "session_attached" && a.acp_session_id === REF));
    assert.ok(!methods.includes("session/delete"), "the conversation is never deleted");
  });

  test("a taken-over session says whether it asks: it does by default, and with approval = never it is unattended, in the agent's own mode", async () => {
    const asks = await attachHarness({ env: { FAKE_RESUME_RESETS: "bypassPermissions" } });
    const sid1 = await asks.attach(REF);
    const a = asks.claw.eventsOf(sid1, "session_started")[0]!.data;
    assert.deepEqual([a.currentMode, a.unattended], ["default", false]);
    assert.equal(asks.audit().find((x) => x.kind === "session_attached")?.unattended, false);
    await asks.online();
    const hb1 = await asks.claw.until("a heartbeat", () => asks.claw.heartbeats.at(-1));
    assert.deepEqual([hb1.agents[0].capabilities.unattended, hb1.agents[0].capabilities.unattended_allowed], [false, false]);

    const never = await attachHarness({ approval: "never", askMode: "bypassPermissions", env: { FAKE_RESUME_RESETS: "default" } });
    const sid2 = await never.attach(REF);
    const n = never.claw.eventsOf(sid2, "session_started")[0]!.data;
    assert.deepEqual([n.currentMode, n.unattended, n.attached], ["bypassPermissions", true, true], "the mode the transcript was left in is replaced by the agent's own, and the phone is told it does not ask");
    assert.equal(never.audit().find((x) => x.kind === "session_attached")?.unattended, true);
    assert.ok(n.modes.every((m: { unattended: boolean }) => typeof m.unattended === "boolean"), "every mode offered says whether it asks");
    await never.online();
    const hb2 = await never.claw.until("a heartbeat", () => never.claw.heartbeats.at(-1));
    assert.deepEqual([hb2.agents[0].capabilities.unattended, hb2.agents[0].capabilities.unattended_allowed], [true, true]);
  });

  test("a warning about the permission callback that comes after the mode is locked still closes the session", async () => {
    const h = await attachHarness({ env: { FAKE_RESUME_WARN: "1", FAKE_WARN_AFTER_LOCK: "1" } });
    const sid = await h.attach(REF);
    await h.claw.until("the session to be closed", () => closedReason(h, sid) !== undefined);
    assert.equal(closedReason(h, sid), "mode_not_enforced");
  });

  test("a mode that is not confirmed after the resume closes the session instead of opening it", async () => {
    const h = await attachHarness({ env: { FAKE_RESUME_RESETS: "bypassPermissions", FAKE_IGNORE_SET_MODE: "1" } });
    const sid = await h.attach(REF);
    assert.match(String(closedReason(h, sid)), /^mode_/);
    assert.equal(h.claw.eventsOf(sid, "session_started").length, 0);
  });

  test("a conversation open in a terminal is watched read-only: its output arrives, nothing typed reaches it, and the watch ends with the terminal", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing: { spectateMs: 20, spectateCheckMs: 100 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (doc: Record<string, unknown>) => fs.appendFileSync(file, `${JSON.stringify({ sessionId: REF, isSidechain: false, ...doc })}\n`);
    line({ type: "user", message: { role: "user", content: "run the tests" } });
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Running them now." }] } });
    const sid = await h.attach(REF);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.deepEqual([started.read_only, started.read_only_reason, started.attached, started.acp_session_id], [true, "session_live", true, REF]);
    assert.equal(closedReason(h, sid), undefined, "not refused: watched");
    assert.deepEqual(adapterMethods(h).filter((m) => m !== "initialize" && m !== "session/list"), [], "nothing was resumed or started");
    assert.ok(h.audit().some((a) => a.kind === "session_spectating"));
    // What was there before: sent once, marked as history, right after session_started. The connector posts events in
    // batches as their lines reach its outbox on disk, so session_started can be posted (and `attach` return) one batch
    // ahead of the history: it is waited for, not assumed to have come in the same request.
    const history = () => h.claw.eventsOf(sid).filter((e) => e.data.replay === true)
      .map((e) => [e.type, e.data.update.content.text, e.data.read_only]);
    const shown: unknown[][] = [["user_message_chunk", "run the tests", true], ["agent_message_chunk", "Running them now.", true]];
    await h.claw.until("the history", () => history().length >= shown.length);
    assert.deepEqual(history(), shown);
    assert.deepEqual(h.claw.eventsOf(sid).slice(0, 3).map((e) => e.type), ["session_started", "user_message_chunk", "agent_message_chunk"], "the history follows session_started, before anything new");
    // The terminal goes on: each new line arrives, scrubbed, as the update an adapter would have sent.
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "a private musing" }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] } });
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "12 passed, token ghp_abcdefghijklmnopqrstuvwxyz0123 seen" }] } });
    line({ type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "a sub-agent's aside" }] } });
    fs.appendFileSync(file, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "全部通过。" }] } }).slice(0, 40));
    const call = await h.claw.until("the tool call", () => h.claw.eventsOf(sid, "tool_call")[0]);
    assert.deepEqual([call.data.update.toolCallId, call.data.update.title, call.data.read_only, call.data.replay], ["toolu_1", "Bash: npm test", true, undefined]);
    const result = await h.claw.until("its result", () => h.claw.eventsOf(sid, "tool_call_update")[0]);
    assert.equal(result.data.update.status, "completed");
    assert.ok(!JSON.stringify(result.data).includes("ghp_abcdef"), "a credential in the output is masked before it leaves");
    assert.match(JSON.stringify(result.data), /12 passed/);
    // A line written in two pieces is read once it is whole.
    fs.appendFileSync(file, `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "全部通过。" }] } }).slice(40)}\n`);
    await h.claw.until("the last line", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "全部通过。"));
    assert.ok(!h.claw.eventsOf(sid).some((e) => JSON.stringify(e.data).includes("private musing") || JSON.stringify(e.data).includes("sub-agent")), "thinking and sub-agents are not shown");
    assert.deepEqual(history(), shown, "the history was sent once, and nothing new is marked as history");

    // Typing into it is refused, by name, and not one byte reaches the transcript.
    const bytes = fs.readFileSync(file);
    const seq = h.prompt(sid, "say do something else");
    const rejected = await h.claw.until("the prompt to be refused", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.deepEqual([rejected.data.type, rejected.data.reason, rejected.data.cmd_seq], ["prompt", "read_only_live_session", seq]);
    const end = await h.turnEnd(sid);
    assert.deepEqual([end.data.stopReason, end.data.error, end.data.cmd_seq], ["error", "read_only_live_session", seq]);
    h.claw.issue("set_mode", sid, { mode_id: "plan" });
    await h.claw.until("the mode change to be refused", () => h.claw.eventsOf(sid, "command_rejected")[1]);
    assert.equal(h.claw.eventsOf(sid, "command_rejected")[1]!.data.reason, "read_only_live_session");
    h.claw.issue("resume", sid, {});
    const resumed = await h.claw.until("the resume to answer", () => h.claw.eventsOf(sid, "session_resumed")[0]);
    assert.equal(resumed.data.read_only, true);
    assert.deepEqual(h.adapterLog().filter((l) => l.prompt), [], "no prompt reached any agent");
    assert.ok(!adapterMethods(h).some((m) => m === "session/resume" || m === "session/prompt" || m === "session/set_mode"), "no agent was started");
    assert.ok(fs.readFileSync(file).equals(bytes), "the transcript is exactly as the terminal left it");
    // The list still says the terminal has it: watching is not holding.
    await h.claw.until("a heartbeat that says live", () => [...h.claw.heartbeats].reverse().find((b) => b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.state === "live"));

    // The terminal is closed: the watch ends, and the conversation can now be taken over through the full check.
    h.setLive([]);
    await h.claw.until("the watch to end", () => closedReason(h, sid) !== undefined);
    assert.equal(closedReason(h, sid), "terminal_closed");
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    const again = await h.attach(REF);
    const taken = h.claw.eventsOf(again, "session_started")[0]!.data;
    assert.equal(taken.read_only, undefined);
    assert.equal(adapterMethods(h).filter((m) => m === "session/resume").length, 1);
  });

  test("a prompt Claude Code put back into the terminal's box is taken back on its way to Claw when the person sends another, and one Claude Code went on with is not", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    // (ids and links as Claude Code writes them: a prompt hangs from the entry before it)
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const entry = (doc: Record<string, unknown>) => fs.appendFileSync(file, `${JSON.stringify({ sessionId: REF, isSidechain: false, ...doc })}\n`);
    const prompt = (n: number, parent: number | null, text: string) => entry({
      type: "user", uuid: id(n), parentUuid: parent === null ? null : id(parent), origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: text },
    });
    const sid = await h.attach(REF);
    const kinds = ["user_message_chunk", "user_message_retracted", "agent_message_chunk"];
    const seen = () => h.claw.eventsOf(sid).filter((e) => kinds.includes(e.type) && e.data.replay !== true)
      .map((e) => [e.type, e.type === "user_message_retracted" ? e.data.update.messageId : e.data.update.content.text, e.data.read_only]);

    // Esc before anything came back, and the same prompt again: the first is shown, then taken back before the second.
    prompt(1, null, "run the tests");
    await h.claw.until("the first prompt", () => seen().length >= 1);
    assert.equal(h.claw.eventsOf(sid, "user_message_chunk").find((e) => e.data.update.content.text === "run the tests")?.data.update.messageId, id(1), "the prompt carries the entry's id");
    prompt(2, null, "run the tests in the api package");
    await h.claw.until("the second prompt", () => seen().length >= 3);
    assert.deepEqual(seen(), [
      ["user_message_chunk", "run the tests", true],
      ["user_message_retracted", id(1), true],
      ["user_message_chunk", "run the tests in the api package", true],
    ]);

    // An answer comes: the prompt is gone on with, and a later prompt hanging from the same entry (a rewind of the terminal's own) takes nothing back.
    entry({ type: "assistant", uuid: id(3), parentUuid: id(2), message: { role: "assistant", content: [{ type: "text", text: "Running them now." }] } });
    prompt(4, null, "never mind, stop");
    await h.claw.until("the last prompt", () => seen().length >= 5);
    assert.deepEqual(seen().slice(3), [["agent_message_chunk", "Running them now.", true], ["user_message_chunk", "never mind, stop", true]]);
    assert.equal(h.claw.eventsOf(sid, "user_message_retracted").length, 1, "only the prompt that was put back is taken back");
  });

  test("a watch that starts when a prompt was put back already tells it as taken back, and not as history", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const prompt = (n: number, text: string) => `${JSON.stringify({
      sessionId: REF, isSidechain: false, type: "user", uuid: id(n), parentUuid: null, origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: text },
    })}\n`;
    // (a prompt put back and the one sent in its place, both there before the watch starts)
    fs.writeFileSync(file, prompt(1, "run the tests") + prompt(2, "run the tests in the api package"));
    const sid = await h.attach(REF);
    await h.claw.until("the history", () => h.claw.eventsOf(sid).filter((e) => e.type === "user_message_chunk").length >= 1);
    await h.claw.until("the retraction", () => h.claw.eventsOf(sid, "user_message_retracted")[0]);
    const retraction = h.claw.eventsOf(sid, "user_message_retracted")[0]!;
    assert.deepEqual([retraction.data.update.messageId, retraction.data.replay], [id(1), undefined], "told as taken back, not as history");
    const chunks = h.claw.eventsOf(sid, "user_message_chunk");
    assert.deepEqual(chunks.map((e) => [e.data.update.content.text, e.data.replay]), [["run the tests in the api package", true]], "only the prompt that stayed is history");
  });

  test("a watched terminal's steps reach Claw dated when Claude Code wrote them, each its own, however many one read takes", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (doc: Record<string, unknown>) => `${JSON.stringify({ sessionId: REF, isSidechain: false, ...doc })}\n`;
    fs.writeFileSync(file, line({ type: "user", timestamp: new Date(Date.now() - 600_000).toISOString(), message: { role: "user", content: "earlier" } }));
    const sid = await h.attach(REF);
    await h.claw.until("the history", () => h.claw.eventsOf(sid).some((e) => e.data.replay === true));
    // Four steps of one turn, a few seconds apart as Claude Code wrote them, all reaching the file before the next read.
    const t0 = Date.now() - 40_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    fs.appendFileSync(file, [
      line({ type: "assistant", timestamp: iso(t0), message: { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "toolu_a", name: "Read", input: { file_path: "/w/a.ts" } }] } }),
      line({ type: "user", timestamp: iso(t0 + 3_000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "x" }] } }),
      line({ type: "assistant", timestamp: iso(t0 + 9_000), message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "npm test" } }] } }),
      // (one with no time, and one dated ahead of this machine's clock: dated when sent)
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "undated" }] } }),
      line({ type: "assistant", timestamp: iso(Date.now() + 3_600_000), message: { role: "assistant", content: [{ type: "text", text: "ahead" }] } }),
    ].join(""));
    const sentFrom = Date.now();
    await h.claw.until("the last step", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "ahead"));
    const live = h.claw.eventsOf(sid).filter((e) => e.data.replay !== true && e.type !== "session_started");
    const ts = (type: string, pick: (e: (typeof live)[number]) => boolean) => live.find((e) => e.type === type && pick(e))?.ts;
    assert.equal(ts("agent_message_chunk", (e) => e.data.update.content.text === "Looking."), t0);
    assert.equal(ts("tool_call", (e) => e.data.update.toolCallId === "toolu_a"), t0);
    assert.equal(ts("tool_call_update", (e) => e.data.update.toolCallId === "toolu_a"), t0 + 3_000);
    assert.equal(ts("tool_call", (e) => e.data.update.toolCallId === "toolu_b"), t0 + 9_000);
    assert.deepEqual(live.find((e) => e.type === "tool_call" && e.data.update.toolCallId === "toolu_b")?.data.update._meta, { claudeCode: { toolName: "Bash" } });
    for (const text of ["undated", "ahead"]) {
      const at = ts("agent_message_chunk", (e) => e.data.update.content.text === text)!;
      assert.ok(at >= sentFrom - 1_000 && at <= Date.now(), `${text}: ${at - sentFrom}`);
    }
  });

  test("a watched terminal's step reaches Claw while its command still runs, from the line Claude Code writes as it starts, and only once", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (doc: Record<string, unknown>) => fs.appendFileSync(file, `${JSON.stringify({ sessionId: REF, ...doc })}\n`);
    line({ type: "user", message: { role: "user", content: "wait a bit" } });
    const sid = await h.attach(REF);
    const t0 = Date.now() - 1_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const input = { command: "sleep 2 && echo ghp_abcdefghijklmnopqrstuvwxyz0123", description: "wait two seconds" };
    line({ type: "call-started", timestamp: iso(t0), toolUseId: "toolu_1", name: "Bash", input, promptUuid: "p", lastRowUuid: "p" });
    const step = await h.claw.until("the step", () => h.claw.eventsOf(sid, "tool_call")[0]);
    assert.deepEqual([step.data.update.toolCallId, step.data.update.title, step.data.update._meta, step.data.read_only, step.data.replay, step.ts],
      ["toolu_1", "Bash: wait two seconds", { claudeCode: { toolName: "Bash" } }, true, undefined, t0]);
    assert.ok(!JSON.stringify(step.data).includes("ghp_abcdef"), "scrubbed as every event is");
    // (Claude Code's auto mode writes the assistant's entry seconds later, with the words before the call)
    line({ type: "assistant", timestamp: iso(t0 - 300), message: { role: "assistant", content: [{ type: "text", text: "Waiting." }, { type: "tool_use", id: "toolu_1", name: "Bash", input }] } });
    line({ type: "user", timestamp: iso(t0 + 900), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } });
    line({ type: "assistant", timestamp: iso(t0 + 950), message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
    const live = () => h.claw.eventsOf(sid).filter((e) => e.type !== "session_started" && e.data.replay !== true).map((e) => [e.type, e.data.update.content?.text ?? e.data.update.status]);
    await h.claw.until("the last words", () => live().some(([, what]) => what === "Done."));
    assert.deepEqual(live(), [["tool_call", "in_progress"], ["agent_message_chunk", "Waiting."], ["tool_call_update", "completed"], ["agent_message_chunk", "Done."]]);
  });

  test("a takeover the person confirmed ends the terminal that has the conversation open, then resumes it; without it, the same request is only watched", async () => {
    const h = await attachHarness({ timing: { spectateMs: 20, spectateCheckMs: 60_000, recentWriteMs: 300, takeoverWaitMs: 8_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ type: "user", sessionId: REF, message: { role: "user", content: "hello" } })}\n`);
    // The terminal: a real process that, like Claude Code on SIGTERM, writes the end of its transcript, drops its row and exits.
    const liveFile = (h as unknown as { liveFile: string }).liveFile;
    // (the paths reach it through its environment, never through the code it runs)
    const script = 'process.on("SIGTERM", () => { const fs = require("fs"); fs.appendFileSync(process.env.T_FILE, JSON.stringify({ type: "system", subtype: "end" }) + "\\n"); fs.writeFileSync(process.env.T_LIVE, "[]"); process.exit(0); }); setInterval(() => {}, 1000);';
    const term = spawn(process.execPath, ["-e", script], { stdio: "ignore", cwd: h.work, env: { ...process.env, T_FILE: file, T_LIVE: liveFile } });
    children.push(term);
    await new Promise((r) => setTimeout(r, 300));   // (its handler is in place)
    h.setLive([{ pid: term.pid, sessionId: REF, status: "busy" }]);

    const watched = await h.attach(REF);
    assert.equal(h.claw.eventsOf(watched, "session_started")[0]!.data.read_only, true, "no takeover asked for: watched");
    assert.equal(term.exitCode, null, "the terminal is untouched by a request that did not ask to take it over");
    h.claw.issue("close", watched, {});
    await h.claw.until("the watch to close", () => closedReason(h, watched) !== undefined);

    const exited = new Promise<number | null>((r) => term.once("exit", (code) => r(code)));
    const sid = await h.attach(REF, h.work, fresh());
    assert.equal(closedReason(h, sid), undefined, `taken over, not refused (${closedReason(h, sid)})`);
    const started = h.claw.eventsOf(sid, "session_started")[0]!.data;
    assert.deepEqual([started.read_only, started.took_over, started.acp_session_id], [undefined, true, REF]);
    assert.equal(await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running"), 5_000))]), 0, "the terminal was asked to end and ended by itself");
    assert.equal(adapterMethods(h).filter((m) => m === "session/resume").length, 1, "resumed once, after the terminal was gone");
    assert.match(fs.readFileSync(file, "utf8"), /"subtype":"end"/, "what the terminal wrote on its way out is kept");
    const ended = h.audit().find((a) => a.kind === "terminal_ended");
    assert.deepEqual(ended?.pids, [term.pid]);
    await h.online();
    const hb = await h.claw.until("a heartbeat", () => h.claw.heartbeats.at(-1));
    assert.equal(hb.agents[0].capabilities.takeover, true, "the phone is told a takeover can be asked for");
  });

  test("a holder proven by its registry row (this machine's pid domain, the same process start) is ended too, without the command's word", async () => {
    const h = await attachHarness({ live: [], cliMode: "fail", timing: { recentWriteMs: 100, takeoverWaitMs: 5_000, spectateMs: 20, spectateCheckMs: 60_000 } });
    const term = openTerminal(h.attachDir, REF, h.work);
    const sid = await h.attach(REF, h.work, fresh());
    assert.equal(closedReason(h, sid), undefined, `taken over (${closedReason(h, sid)})`);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.took_over, true);
    assert.ok(!(await import("../src/children.js")).isAlive(term.pid), "the terminal's process was ended");
  });

  test("a takeover that reaches the machine after its confirmation lapsed, or names no deadline, ends nothing and resumes nothing", async () => {
    for (const [label, extra] of [["late", { takeover: true, takeover_until: Date.now() - 1 }], ["no deadline", { takeover: true }]] as const) {
      const h = await attachHarness({ timing: { recentWriteMs: 100, takeoverWaitMs: 2_000 } });
      const term = sleeper({ cwd: h.work });
      await new Promise((r) => setTimeout(r, 200));
      h.setLive([{ pid: term.pid, sessionId: REF, status: "busy" }]);
      const sid = await h.attach(REF, h.work, extra);
      await h.claw.until("refused", () => closedReason(h, sid) !== undefined);
      assert.equal(closedReason(h, sid), "takeover_expired", label);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual([term.exitCode, term.signalCode], [null, null], `${label}: the terminal is untouched`);
      assert.ok(!adapterMethods(h).includes("session/resume"), label);
      assert.equal(h.claw.eventsOf(sid, "session_started").length, 0, `${label}: not even watched`);
    }
  });

  test("a takeover is refused, and nothing is resumed, when the terminal cannot be ended", async () => {
    // Another host shares the config directory: its process cannot be ended from here.
    const far = await attachHarness({ live: [], timing: { recentWriteMs: 100, takeoverWaitMs: 2_000 } });
    fs.mkdirSync(path.join(far.attachDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(far.attachDir, "sessions", "424242.json"), JSON.stringify({ pid: 424242, sessionId: REF, status: "busy", kind: "interactive", pidDomain: "another-host:0" }));
    const sid1 = await far.attach(REF, far.work, fresh());
    await far.claw.until("refused", () => closedReason(far, sid1) !== undefined);
    assert.equal(closedReason(far, sid1), "session_live_elsewhere");
    assert.ok(!adapterMethods(far).includes("session/resume"));

    // A row that names a live local pid but not this machine's pid domain proves nothing: that pid is not signalled.
    const unproven = await attachHarness({ live: [], timing: { recentWriteMs: 100, takeoverWaitMs: 2_000 } });
    const bystander = sleeper();
    fs.mkdirSync(path.join(unproven.attachDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(unproven.attachDir, "sessions", `${bystander.pid}.json`), JSON.stringify({ pid: bystander.pid, sessionId: REF, status: "busy", kind: "interactive" }));
    const sid0 = await unproven.attach(REF, unproven.work, fresh());
    await unproven.claw.until("refused", () => closedReason(unproven, sid0) !== undefined);
    assert.equal(closedReason(unproven, sid0), "takeover_failed");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(bystander.exitCode, null, "a process that is not proven to hold it is never signalled");
    assert.equal(bystander.signalCode, null);
    assert.ok(!adapterMethods(unproven).includes("session/resume"));

    // A proven holder whose working directory is outside the agent's roots is not this agent's to end.
    const outside = await attachHarness({ live: [], cliMode: "fail", timing: { recentWriteMs: 100, takeoverWaitMs: 2_000 } });
    const far2 = openTerminal(outside.attachDir, REF, os.tmpdir());
    const sid3 = await outside.attach(REF, outside.work, fresh());
    await outside.claw.until("refused", () => closedReason(outside, sid3) !== undefined);
    assert.equal(closedReason(outside, sid3), "takeover_failed");
    assert.ok((await import("../src/children.js")).isAlive(far2.pid), "a process outside the roots is never signalled");
    assert.ok(!adapterMethods(outside).includes("session/resume"));

    // A terminal that does not exit when asked: refused once the wait is over; it is not killed harder.
    const stubborn = await attachHarness({ timing: { recentWriteMs: 100, takeoverWaitMs: 1_000 } });
    const term = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore", cwd: stubborn.work });
    children.push(term);
    await new Promise((r) => setTimeout(r, 300));
    stubborn.setLive([{ pid: term.pid, sessionId: REF, status: "busy" }]);
    const sid2 = await stubborn.attach(REF, stubborn.work, fresh());
    await stubborn.claw.until("refused", () => closedReason(stubborn, sid2) !== undefined);
    assert.equal(closedReason(stubborn, sid2), "terminal_did_not_exit");
    assert.equal(term.exitCode, null, "still running: only asked, never killed");
    assert.ok(!adapterMethods(stubborn).includes("session/resume"));
    assert.ok(stubborn.audit().some((a) => a.kind === "takeover_refused" && a.reason === "terminal_did_not_exit"));
  });

  test("a read-only session stays read-only after the connector restarts", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    const sid = await h.attach(REF);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.read_only, true);
    await h.stop();
    h.connect({ timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    h.start();
    await h.online();
    h.setLive([]);   // even with the terminal gone, a prompt after the restart is not a takeover by surprise
    h.prompt(sid, "say hi");
    const rejected = await h.claw.until("the prompt to be refused", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.equal(rejected.data.reason, "read_only_live_session");
    assert.ok(!adapterMethods(h).includes("session/resume"));
  });

  test("a read-only session stays read-only after a restart even when its agent can no longer attach", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    const sid = await h.attach(REF);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.read_only, true);
    await h.stop();
    // The machine's config dropped the agent's attach support before the restart.
    (h.config.agents.find((a) => a.id === "fake") as { attach: unknown }).attach = null;
    h.connect({ timing: { spectateMs: 20, spectateCheckMs: 60_000 } });
    h.start();
    await h.online();
    h.prompt(sid, "say hi");
    const rejected = await h.claw.until("the prompt to be refused", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.equal(rejected.data.reason, "read_only_live_session");
    assert.ok(!adapterMethods(h).includes("session/resume"), "no adapter was launched on the terminal's conversation");
  });

  test("after a restart a watch goes on by itself, a replayed request to open it stays read-only, and it ends with the terminal", async () => {
    const timing = { spectateMs: 20, spectateCheckMs: 100 };
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    const sid = await h.attach(REF);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.read_only, true);
    await h.stop();
    h.connect({ timing });
    h.start();
    await h.claw.until("the restarted connector to be up", () => h.audit().filter((a) => a.kind === "connector_online").length === 2);
    // Followed again without any command: what the terminal writes now arrives.
    fs.appendFileSync(file, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "after the restart" }] } })}\n`);
    await h.claw.until("output after the restart", () => h.claw.eventsOf(sid, "agent_message_chunk").find((e) => e.data.update.content.text === "after the restart"));
    // The terminal closes and the transcript is old: a replay of the very request that opened the watch is still not a takeover.
    h.setLive([]);
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    h.claw.issue("session.new", sid, { agent_id: "fake", cwd: h.work, mode: null, resume_ref: REF });
    await h.claw.until("the watch to end", () => closedReason(h, sid) !== undefined);
    assert.equal(closedReason(h, sid), "terminal_closed");
    assert.ok(h.claw.eventsOf(sid, "session_started").every((e) => e.data.read_only === true), "never opened as a takeover");
    assert.ok(!adapterMethods(h).includes("session/resume"));
  });

  /**
   * A watched conversation: what its terminal writes, what the chat was told of it, and the connector's restarts. Its connector ends with
   * the test, not with the file: each one left running looks at every process of the machine with each heartbeat, beside the tests after it.
   */
  const watchedTerminal = async (t: TestContext, spectateCheckMs = 60_000) => {
    const timing = { spectateMs: 20, spectateCheckMs };
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing });
    t.after(() => h.close());
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    const sid = await h.attach(REF);
    const records = path.join(h.dirs.state, "sessions.json");
    return {
      h, sid, records,
      writes: (text: string) => fs.appendFileSync(file, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`),
      told: (text: string) => h.claw.until(`"${text}"`, () => h.messages(sid).includes(text)),
      mark: () => JSON.parse(fs.readFileSync(records, "utf8"))[sid].tail,
      start: () => { h.connect({ timing }); h.start(); },
    };
  };

  test("what the terminal writes while the connector restarts is sent once it is back, once, over one restart after another", async (t) => {
    const w = await watchedTerminal(t);
    w.writes("one");
    await w.told("one");
    await w.h.stop();
    assert.equal(w.mark().offset > 0, true, "how far it read is on disk");
    w.writes("two");
    w.start();
    await w.told("two");
    assert.equal(w.mark(), undefined, "taken by the start that read on from it");
    await w.h.stop();
    w.start();
    w.writes("three");
    await w.told("three");
    assert.deepEqual(w.h.messages(w.sid), ["one", "two", "three"]);
  });

  test("what was read and not delivered yet when the connector stopped is delivered by the next run, before what came in between", async (t) => {
    const w = await watchedTerminal(t);
    w.h.claw.failAllPosts = true;
    w.writes("one");
    await w.h.claw.until("a refused post of it", () => w.h.claw.posts.some((p) => p.status === 500 && p.events.some((e) => e.type === "agent_message_chunk")));
    await w.h.stop();
    w.writes("two");
    w.h.claw.failAllPosts = false;
    w.start();
    await w.told("two");
    assert.deepEqual(w.h.messages(w.sid), ["one", "two"]);
  });

  test("after a kill, which leaves no word of how far it read, a watch goes on from the end", async (t) => {
    const w = await watchedTerminal(t);
    w.writes("one");
    await w.told("one");
    await w.h.stop();
    w.start();
    await w.h.claw.until("the start to take the record", () => w.mark() === undefined);
    const running = fs.readFileSync(w.records);
    await w.h.stop();
    fs.writeFileSync(w.records, running);   // (what a kill leaves: the records as they were while it ran)
    w.writes("two");
    w.start();
    await w.h.claw.until("the connector to be up", () => w.h.audit().filter((a) => a.kind === "connector_online").length === 3);
    w.writes("three");
    await w.told("three");
    assert.deepEqual(w.h.messages(w.sid), ["one", "three"]);
  });

  test("what the terminal writes while the connector is paused is not sent, by the next start either", async (t) => {
    const w = await watchedTerminal(t);
    w.writes("one");
    await w.told("one");
    const paused = path.join(w.h.dirs.state, "paused");
    fs.writeFileSync(paused, "");
    await w.h.claw.until("the pause", () => w.h.audit().some((a) => a.kind === "session_killed" && a.reason === "paused"));
    w.writes("two");
    await w.h.stop();
    assert.equal(w.mark(), undefined);
    fs.rmSync(paused);
    w.start();
    await w.h.claw.until("the connector to be up", () => w.h.audit().filter((a) => a.kind === "connector_online").length === 2);
    w.writes("three");
    await w.told("three");
    assert.deepEqual(w.h.messages(w.sid), ["one", "three"]);
  });

  test("a connector started while paused watches nothing; after resume a watch goes on from there", async (t) => {
    const w = await watchedTerminal(t);
    w.writes("one");
    await w.told("one");
    await w.h.stop();
    w.writes("two");
    const paused = path.join(w.h.dirs.state, "paused");
    fs.writeFileSync(paused, "");
    w.start();
    await w.h.claw.until("the connector to be up", () => w.h.audit().filter((a) => a.kind === "connector_online").length === 2);
    w.writes("three");
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(paused);
    await w.h.claw.until("the resume", () => w.h.audit().some((a) => a.kind === "resumed"));
    await new Promise((r) => setTimeout(r, 200));
    w.writes("four");
    await w.told("four");
    assert.deepEqual(w.h.messages(w.sid), ["one", "four"]);
  });

  test("after a pause and a resume of a running connector a watch goes on, without what was written meanwhile", async (t) => {
    const w = await watchedTerminal(t);
    const paused = path.join(w.h.dirs.state, "paused");
    fs.writeFileSync(paused, "");
    await w.h.claw.until("the pause", () => w.h.audit().some((a) => a.kind === "session_killed" && a.reason === "paused"));
    w.writes("one");
    fs.rmSync(paused);
    await w.h.claw.until("the resume", () => w.h.audit().some((a) => a.kind === "resumed"));
    await new Promise((r) => setTimeout(r, 200));
    w.writes("two");
    await w.told("two");
    assert.deepEqual(w.h.messages(w.sid), ["two"]);
  });

  // `resolve`: the pause comes before the connector has made anything of the chat; `check`: while it asks who has the conversation open.
  for (const step of ["resolve", "check"] as const) for (const over of [false, true]) {
    test(`a pause while a chat is being attached (at ${step}, done ${over ? "after the resume" : "during the pause"}): followed once`, async (t) => {
      const timing = { spectateMs: 20, spectateCheckMs: 60_000 };
      const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF, status: "busy" }], timing });
      t.after(() => h.close());
      const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      const writes = (text: string) => fs.appendFileSync(file, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`);
      const support = (h.connector.manager as unknown as { env: { attach: Map<string, AttachSupport> } }).env.attach.get("fake")!;
      let release = (): void => undefined;
      const held = new Promise<void>((r) => { release = r; });
      let looking = false;
      const hold = async () => { looking = true; await held; };
      const { check, resolve } = { check: support.check.bind(support), resolve: support.resolve.bind(support) };
      if (step === "check") support.check = async (...args) => { await hold(); return check(...args); };
      else support.resolve = async (...args) => { const found = await resolve(...args); await hold(); return found; };
      const recorded = () => h.claw.until("the chat to be recorded", () => h.audit().some((a) => a.kind === "session_spectating"));
      const attached = h.attach(REF);
      await h.claw.until("the look", () => looking);
      const chat = () => [h.connector.manager.followsRef(REF), h.connector.manager.showsRef(REF)];
      assert.deepEqual(chat(), [true, false], "an attach under way can still be refused: nothing is shown yet");
      const paused = path.join(h.dirs.state, "paused");
      fs.writeFileSync(paused, "");
      await h.claw.until("the pause", () => h.audit().some((a) => a.kind === "paused"));
      await new Promise((r) => setTimeout(r, 100));
      writes("one");
      if (!over) { release(); await recorded(); }
      assert.equal(h.connector.manager.showsRef(REF), false, "nor is anything while paused");
      writes("two");
      await new Promise((r) => setTimeout(r, 200));
      fs.rmSync(paused);
      await h.claw.until("the resume", () => h.audit().some((a) => a.kind === "resumed"));
      if (over) { release(); await recorded(); }
      const sid = await attached;
      await new Promise((r) => setTimeout(r, 200));
      writes("three");
      await h.claw.until("three", () => h.messages(sid).includes("three"));
      assert.deepEqual(chat(), [true, true]);
      await new Promise((r) => setTimeout(r, 200));
      // One the connector only made something of after the resume is an attach like any other: the recent past is shown first.
      assert.deepEqual(h.messages(sid), step === "resolve" && over ? ["one", "two", "three"] : ["three"]);
    });
  }

  test("a command under way when the pause comes, for a chat not brought back yet, follows nothing during the pause", async (t) => {
    const w = await watchedTerminal(t);
    // As after a start at which the folder's disk did not answer: the chat is on record alone, and the next command for it brings it back.
    const m = w.h.connector.manager as unknown as { sessions: Map<string, { stopTail(): void }>; where: (...a: unknown[]) => Promise<unknown> };
    m.sessions.get(w.sid)!.stopTail();
    m.sessions.delete(w.sid);
    const where = m.where.bind(m);
    let release = (): void => undefined;
    const held = new Promise<void>((r) => { release = r; });
    let looking = false;
    m.where = async (...a) => { looking = true; await held; return where(...a); };
    w.h.prompt(w.sid, "say hello");
    await w.h.claw.until("the look at the folder", () => looking);
    const paused = path.join(w.h.dirs.state, "paused");
    fs.writeFileSync(paused, "");
    await w.h.claw.until("the pause", () => w.h.audit().some((a) => a.kind === "paused"));
    await new Promise((r) => setTimeout(r, 100));
    release();
    await w.h.claw.until("the refusal", () => w.h.audit().some((a) => a.kind === "command_rejected"));
    w.writes("one");
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(paused);
    await w.h.claw.until("the resume", () => w.h.audit().some((a) => a.kind === "resumed"));
    await new Promise((r) => setTimeout(r, 200));
    w.writes("two");
    await w.told("two");
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(w.h.messages(w.sid), ["two"]);
  });

  test("nothing read from the record on is sent before the disk has it that the record was used", async (t) => {
    const w = await watchedTerminal(t);
    await w.h.stop();
    w.writes("one");
    const real = fsp.rename;
    let release = (): void => undefined;
    const held = new Promise<void>((r) => { release = r; });
    (fsp as { rename: unknown }).rename = async (from: string, to: string) => { if (to === w.records) await held; return real(from, to); };
    try {
      w.start();
      await w.h.claw.until("the connector to be up", () => w.h.audit().filter((a) => a.kind === "connector_online").length === 2);
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(w.mark(), "the record is still there");
      assert.deepEqual(w.h.messages(w.sid), [], "a connector killed now would send it from the record again");
    } finally { release(); (fsp as { rename: unknown }).rename = real; }
    await w.told("one");
  });

  test("when the disk refuses to have the record taken off, the watch goes on from the end, so that no later run tells it twice", async (t) => {
    const w = await watchedTerminal(t);
    await w.h.stop();
    w.writes("one");
    const real = fsp.rename;
    let refused = 0;
    (fsp as { rename: unknown }).rename = async (from: string, to: string) => {
      if (to === w.records) { refused += 1; throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); }
      return real(from, to);
    };
    try {
      w.start();
      await w.h.claw.until("the connector to be up", () => w.h.audit().filter((e) => e.kind === "connector_online").length === 2);
      await w.h.claw.until("the refused write", () => refused > 0);
      await new Promise((r) => setTimeout(r, 200));
      w.writes("two");
      await w.told("two");
      assert.ok(w.mark(), "the record is still there");
      assert.deepEqual(w.h.messages(w.sid), ["two"]);
    } finally { (fsp as { rename: unknown }).rename = real; }
  });

  test("a terminal that closes as the connector stops: the next run tells what it wrote last, then ends the watch", async (t) => {
    // The look that finds nobody holding the conversation is under way as the connector stops, and answers after it has.
    const real = AttachSupport.prototype.check;
    let answer = (): void => undefined;
    const held = new Promise<void>((r) => { answer = r; });
    let nobody = false;
    AttachSupport.prototype.check = async function (this: AttachSupport, ...a: Parameters<typeof real>) {
      const v = await real.apply(this, a);
      if (v.ok) { nobody = true; await held; }
      return v;
    };
    let w: Awaited<ReturnType<typeof watchedTerminal>>;
    try {
      w = await watchedTerminal(t, 20);
      w.h.setLive([]);
      await w.h.claw.until("a look that finds nobody", () => nobody);
      await w.h.stop();
      w.writes("its last words");
    } finally { answer(); AttachSupport.prototype.check = real; }
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(JSON.parse(fs.readFileSync(w.records, "utf8"))[w.sid].status, "active");
    w.start();
    await w.h.claw.until("the watch to end", () => closedReason(w.h, w.sid) !== undefined);
    assert.equal(closedReason(w.h, w.sid), "terminal_closed");
    assert.deepEqual(w.h.messages(w.sid), ["its last words"]);
  });

  test("a transcript reached through a link that leaves the config directory is not read", () => {
    const dir = configDir();
    const outside = path.join(tmpdir("cc-outside-"), "secret.jsonl");
    fs.writeFileSync(outside, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "not yours" }] } })}\n`);
    fs.mkdirSync(path.join(dir, "projects", "-x"), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, "projects", "-x", `${REF}.jsonl`));
    const s = support(dir);
    assert.equal(s.transcriptPath(REF), null);
    fs.writeFileSync(path.join(dir, "projects", "-x", `${REF2}.jsonl`), "");
    assert.equal(s.transcriptPath(REF2), fs.realpathSync(path.join(dir, "projects", "-x", `${REF2}.jsonl`)));
  });

  test("the requests that must be refused, each with its own reason and none starting a resume", async () => {
    const rows: Array<{ name: string; ref: string | undefined; cwd?: string; extra?: Record<string, unknown>; cliMode?: string; live?: Array<Record<string, unknown>>; reason: string }> = [
      { name: "no reference", ref: undefined, reason: "resume_ref_required" },
      { name: "a reference that is not a session id", ref: "../../etc/passwd", reason: "invalid_resume_ref" },
      { name: "a well-formed id that is not on this machine", ref: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", reason: "unknown_session" },
      { name: "a session outside the roots is not even listed", ref: REF3, reason: "unknown_session" },
      { name: "a directory inside the roots that is not the session's own", ref: REF, cwd: "SUB", reason: "cwd_mismatch" },
      { name: "a directory outside the roots", ref: REF, cwd: "/etc", reason: "cwd_outside_roots" },
      { name: "the check cannot be made", ref: REF, cliMode: "fail", live: undefined, reason: "twin_check_failed" },
      { name: "a mode that never asks, asked for from the phone", ref: REF, extra: { mode: "bypassPermissions" }, reason: "mode_not_allowed" },
    ];
    for (const r of rows) {
      const h = await attachHarness({ cliMode: r.cliMode });
      let cwd = r.cwd;
      if (cwd === "SUB") { cwd = path.join(h.work, "sub"); fs.mkdirSync(cwd); }
      const sid = await h.attach(r.ref, cwd, r.extra);
      assert.equal(closedReason(h, sid), r.reason, r.name);
      assert.ok(!adapterMethods(h).includes("session/resume"), `${r.name}: no resume`);
      assert.equal(h.claw.eventsOf(sid, "session_started").length, 0, r.name);
    }
  });

  test("a session cannot be taken over twice by the same connector", async () => {
    const h = await attachHarness();
    const first = await h.attach(REF);
    assert.equal(h.claw.eventsOf(first, "session_started").length, 1);
    const second = await h.attach(REF);
    assert.equal(closedReason(h, second), "already_attached");
    assert.equal(adapterMethods(h).filter((m) => m === "session/resume").length, 1);
    const hb = await h.claw.until("a heartbeat that says so", () => [...h.claw.heartbeats].reverse().find((b) => b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.state === "attached"));
    assert.ok(hb);
  });

  test("two requests for the same conversation, made at once, are not both taken: one session, one resume", async () => {
    // catalogMs 0: each takeover looks the conversation up afresh (a process start), so the two overlap for certain.
    const h = await attachHarness({ timing: { catalogMs: 0 } });
    await h.online();
    const a = h.claw.newSession("fake", h.work, undefined, { resume_ref: REF });
    const b = h.claw.newSession("fake", h.work, undefined, { resume_ref: REF });
    await h.claw.until("both to be answered", () => [a, b].every((s) => h.claw.eventsOf(s).some((e) => e.type === "session_started" || e.type === "session_closed")));
    const outcomes = [a, b].map((s) => (h.claw.eventsOf(s, "session_started").length ? "started" : closedReason(h, s))).sort();
    assert.deepEqual(outcomes, ["already_attached", "started"]);
    assert.equal(adapterMethods(h).filter((m) => m === "session/resume").length, 1, "one writer");
    // The claim does not outlive a refusal: once the first session is closed the conversation can be taken again.
    const first = [a, b].find((s) => h.claw.eventsOf(s, "session_started").length)!;
    h.claw.issue("close", first, {});
    await h.claw.until("the first to close", () => closedReason(h, first) !== undefined);
    const again = await h.attach(REF);
    assert.equal(h.claw.eventsOf(again, "session_started").length, 1);
  });

  test("a twin that appears while it is attached stops the next prompt, and that prompt never reaches the agent", async () => {
    const h = await attachHarness();
    const sid = await h.attach(REF);
    h.prompt(sid, "say first");
    await h.turnEnd(sid, 1);
    // A terminal opens the same conversation.
    h.setLive([{ pid: process.pid, sessionId: REF, status: "idle" }]);
    h.prompt(sid, "say second");
    const rejected = await h.claw.until("the prompt to be rejected", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.equal(rejected.data.reason, "session_live");
    assert.equal((await h.turnEnd(sid, 2)).data.stopReason, "error");
    assert.deepEqual(h.adapterLog().filter((l) => l.prompt).map((l) => l.prompt), ["say first"]);
    // The terminal is closed again: the session was kept and takes the next prompt.
    h.setLive([]);
    h.prompt(sid, "say third");
    await h.turnEnd(sid, 3);
    assert.deepEqual(h.adapterLog().filter((l) => l.prompt).map((l) => l.prompt), ["say first", "say third"]);
    // The adapter that was running while the terminal had the conversation is not reused: what the terminal wrote
    // is not in its memory. The prompt went to a fresh one, started from the transcript, with the mode locked again.
    assert.equal(adapterMethods(h).filter((m) => m === "session/resume").length, 2);
    assert.equal(adapterMethods(h).filter((m) => m === "session/set_mode").length, 2);
    assert.equal(h.connector.registry.list().length, 1, "and only one adapter is left running");
  });

  test("the agent's own process is listed by the command too and is not mistaken for a twin", async () => {
    const h = await attachHarness();
    const sid = await h.attach(REF);
    // The adapter this connector started is what `claude agents --json` would show for the session.
    const adapters = h.connector.registry.list();
    assert.equal(adapters.length, 1);
    h.setLive([{ pid: adapters[0]!.pid, sessionId: REF, status: "idle" }]);
    h.prompt(sid, "say hi");
    await h.turnEnd(sid);
    assert.deepEqual(h.messages(sid), ["hi"]);
    assert.equal(h.claw.eventsOf(sid, "command_rejected").length, 0);
  });

  test("an adapter that was recycled is brought back only if no terminal took the session meanwhile; the session is kept", async () => {
    const h = await attachHarness({ timing: { idleMs: 80 } });
    const sid = await h.attach(REF);
    await h.claw.until("the adapter to be recycled", () => h.audit().some((a) => a.kind === "adapter_recycled"));
    h.setLive([{ pid: process.pid, sessionId: REF, status: "idle" }]);
    h.prompt(sid, "say hi");
    const rejected = await h.claw.until("the prompt to be rejected", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.equal(rejected.data.reason, "session_live");
    assert.equal(h.claw.eventsOf(sid, "session_closed").length, 0, "the conversation is not closed because a terminal has it");
    assert.deepEqual(h.adapterLog().filter((l) => l.prompt), []);
    h.setLive([]);
    h.prompt(sid, "say hi");
    await h.turnEnd(sid, 2);
    assert.deepEqual(h.messages(sid), ["hi"]);
  });

  test("a terminal that came and went between two prompts is noticed from the transcript: the next prompt starts a fresh adapter", async () => {
    // The window must outlast the time the check itself takes on a loaded machine (it starts a process): a 300 ms one was
    // only a test that depended on a fast runner. The write is made old again by hand below instead of waiting for it.
    const h = await attachHarness({ timing: { recentWriteMs: 5_000 } });
    const sid = await h.attach(REF);
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    // The connector marks the transcript when a turn ends; this one ends after the file exists.
    h.prompt(sid, "say one");
    await h.turnEnd(sid, 1);
    const resumes = () => adapterMethods(h).filter((m) => m === "session/resume").length;
    // Nothing wrote to it: the same adapter goes on.
    h.prompt(sid, "say two");
    await h.turnEnd(sid, 2);
    assert.equal(resumes(), 1, "an untouched transcript does not cost a restart");
    // A terminal opened the conversation, said something and closed: nothing holds it open now.
    fs.appendFileSync(file, '{"type":"user","from":"the terminal"}\n');
    const seq = h.prompt(sid, "say three");
    const rejected = await h.claw.until("the prompt to be held back while the terminal's last write is fresh", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.equal(rejected.data.reason, "recently_written");
    // The refusal says how long the write has still to be quiet (the window is 5 s here), in the event and in what ends the turn.
    assert.ok(Number.isInteger(rejected.data.wait_s) && rejected.data.wait_s >= 1 && rejected.data.wait_s <= 5, `wait_s ${rejected.data.wait_s}`);
    const n = Number(rejected.data.wait_s);
    assert.equal(rejected.data.hint, `that conversation was written to a moment ago: wait ${n} second${n === 1 ? "" : "s"}, then try again`);
    // (this prompt's own end: the outbox posts an event once it is on disk, so it can reach Claw after the refusal, in a later batch)
    const end = await h.claw.until("this prompt's turn to end", () => h.claw.eventsOf(sid, "turn_end").find((e) => e.data.cmd_seq === seq));
    assert.equal(end.data.wait_s, rejected.data.wait_s);
    assert.equal(h.claw.eventsOf(sid, "session_closed").length, 0);
    assert.ok(h.audit().some((a) => a.kind === "transcript_changed"));
    assert.deepEqual(h.adapterLog().filter((l) => l.prompt).map((l) => l.prompt), ["say one", "say two"], "not sent on to the stale adapter");
    // Once it has settled, the prompt goes to an adapter that reads the transcript afresh.
    fs.utimesSync(file, old, old);
    h.prompt(sid, "say four");
    await h.turnEnd(sid, 4);
    assert.equal(resumes(), 2);
    assert.deepEqual(h.adapterLog().filter((l) => l.prompt).map((l) => l.prompt), ["say one", "say two", "say four"]);
    assert.equal(h.connector.registry.list().length, 1);
  });

  for (const [how, crash] of [["its connection seen to close first", "hangup 5000"], ["its process seen to exit", "crash"]] as const) {
    test(`an agent that died a moment ago does not send the next prompt back as recently_written: it wrote that itself (${how})`, async () => {
      const h = await attachHarness({ env: { FAKE_TRANSCRIPT: "1" }, timing: { recentWriteMs: 2_000 } });
      const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, jl(...typedTurn));
      const old = (Date.now() - 3_600_000) / 1000;
      fs.utimesSync(file, old, old);
      const sid = await h.attach(REF);
      h.prompt(sid, crash);
      h.prompt(sid, "say after");
      assert.equal((await h.turnEnd(sid, 1)).data.stopReason, "error");
      const end = await h.turnEnd(sid, 2);
      assert.equal(end.data.stopReason, "end_turn", JSON.stringify(end.data));
      assert.equal(h.claw.eventsOf(sid, "command_rejected").length, 0);
      assert.deepEqual(h.messages(sid), ["after"]);
      assert.equal(h.connector.registry.list().length, 1);
      // A terminal that wrote since is still a reason to hold the next one back.
      h.prompt(sid, crash);
      await h.turnEnd(sid, 3);
      fs.appendFileSync(file, jl(...typedTurn));
      h.prompt(sid, "say more");
      assert.equal((await h.turnEnd(sid, 4)).data.error, "recently_written");
      assert.equal(h.claw.eventsOf(sid, "session_closed").length, 0);
    });
  }

  test("what the agent writes on its own between turns (a background task it started finishing) neither refuses the next prompt nor discards the agent", async () => {
    // A window far longer than the test: a check of the transcript's age would refuse every prompt below.
    const h = await attachHarness({ env: { FAKE_TRANSCRIPT: "1" }, timing: { recentWriteMs: 600_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, jl(...typedTurn));
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    const sid = await h.attach(REF);
    const resumes = () => adapterMethods(h).filter((m) => m === "session/resume").length;
    // Each task finishes when the test says so, after its turn's end has reached Claw. The connector takes the transcript's
    // size when a turn ends: a notification written before that (a timer that beat a slow connector) is part of the turn,
    // and there is no growth between turns left to see.
    const finished = (n: number) => path.join(h.attachDir, `task-${n}-finished`);
    h.prompt(sid, `background ${finished(1)}`);
    assert.equal((await h.turnEnd(sid, 1)).data.stopReason, "end_turn");
    fs.writeFileSync(finished(1), "");
    await h.claw.until("the agent to answer the finished task by itself", () => fs.readFileSync(file, "utf8").includes("task-notification"));
    assert.ok(Date.now() - fs.statSync(file).mtimeMs < 600_000, "the transcript was written a moment ago");
    h.prompt(sid, "say two");
    assert.equal((await h.turnEnd(sid, 2)).data.stopReason, "end_turn");
    assert.equal(h.claw.eventsOf(sid, "command_rejected").length, 0, "not refused as recently_written");
    assert.deepEqual(h.messages(sid), ["started", "two"]);
    assert.equal(resumes(), 1, "the same agent goes on: it wrote what was added, so it is in its memory");
    assert.ok(h.audit().some((a) => a.kind === "transcript_grew_by_agent"));
    assert.ok(!h.audit().some((a) => a.kind === "transcript_changed"));
    // And again, once more on its own: the agent's program is known from each of its turns.
    h.prompt(sid, `background ${finished(2)}`);
    assert.equal((await h.turnEnd(sid, 3)).data.stopReason, "end_turn");
    fs.writeFileSync(finished(2), "");
    await h.claw.until("the second notification", () => fs.readFileSync(file, "utf8").split('"kind":"task-notification"').length === 3);
    h.prompt(sid, "say four");
    assert.equal((await h.turnEnd(sid, 4)).data.stopReason, "end_turn");
    assert.equal(h.claw.eventsOf(sid, "command_rejected").length, 0);
    assert.equal(resumes(), 1);
  });

  test("a person who typed in a terminal between two prompts still holds the next one back, though the agent wrote on its own too", async () => {
    const h = await attachHarness({ env: { FAKE_TRANSCRIPT: "1" }, timing: { recentWriteMs: 5_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, jl(...typedTurn));
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    const sid = await h.attach(REF);
    const finished = path.join(h.attachDir, "task-finished");
    h.prompt(sid, `background ${finished}`);
    assert.equal((await h.turnEnd(sid, 1)).data.stopReason, "end_turn");
    fs.writeFileSync(finished, "");
    await h.claw.until("the agent's own turn", () => fs.readFileSync(file, "utf8").includes("task-notification"));
    // A terminal opened the conversation, the person typed a prompt, it was answered, and the terminal closed.
    fs.appendFileSync(file, jl(...typedTurn));
    h.prompt(sid, "say two");
    const rejected = await h.claw.until("the prompt to be held back", () => h.claw.eventsOf(sid, "command_rejected")[0]);
    assert.equal(rejected.data.reason, "recently_written");
    const changed = h.audit().find((a) => a.kind === "transcript_changed");
    assert.equal(changed?.why, "entries written by another program");
    assert.ok(!h.audit().some((a) => a.kind === "transcript_grew_by_agent"));
    assert.deepEqual(h.adapterLog().filter((l) => l.prompt).map((l) => l.prompt), [`background ${finished}`], "not sent to the agent that has not read the terminal's turn");
    // Once it has settled, a fresh agent that reads the transcript takes it.
    fs.utimesSync(file, old, old);
    h.prompt(sid, "say three");
    await h.turnEnd(sid, 3);
    assert.equal(adapterMethods(h).filter((m) => m === "session/resume").length, 2);
  });

  test("a terminal that opens the conversation during a turn, takes a turn of its own and exits is noticed: the next prompt does not go to the agent that was running", async () => {
    const h = await attachHarness({ timing: { twinWatchMs: 20 } });
    const sid = await h.attach(REF);
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    h.prompt(sid, "say one");
    await h.turnEnd(sid, 1);
    const resumes = () => adapterMethods(h).filter((m) => m === "session/resume").length;
    // A long turn. While it runs, a terminal resumes the conversation, takes its turn (the transcript grows) and exits.
    const release = path.join(h.attachDir, "release");
    h.prompt(sid, `wait ${release}`);
    await h.claw.until("the turn to be running", () => h.adapterLog().some((l) => String(l.prompt).startsWith("wait ")));
    const terminal = openTerminal(h.attachDir);
    await h.claw.until("the connector to see the terminal", () => h.audit().some((a) => a.kind === "twin_seen" && a.pid === terminal.pid));
    fs.appendFileSync(file, '{"type":"user","from":"the terminal"}\n');
    await terminal.leave();
    fs.utimesSync(file, old, old); // it left a while ago: the transcript is no longer being written
    fs.writeFileSync(release, "");
    await h.turnEnd(sid, 2);
    // Nothing holds the conversation open now, and the transcript's size is what it was when the turn ended. The agent
    // that ran the turn has not read what the terminal wrote, so it must not be the one to take the next prompt.
    h.prompt(sid, "say three");
    await h.turnEnd(sid, 3);
    assert.equal(h.claw.eventsOf(sid, "command_rejected").length, 0);
    assert.equal(resumes(), 2, "the next prompt went to an agent that was started afresh, from the transcript");
    assert.equal(adapterMethods(h).filter((m) => m === "session/set_mode").length, 2, "and its mode was locked again");
    assert.ok(h.audit().some((a) => a.kind === "adapter_discarded"));
    assert.equal(h.connector.registry.list().length, 1, "only one agent is left running");
    // That fresh agent has seen it all: the next prompt goes on to it without another restart.
    h.prompt(sid, "say four");
    await h.turnEnd(sid, 4);
    assert.equal(resumes(), 2);
  });

  test("a terminal still open when a turn ends is noticed by the check made then, even if it is gone by the next prompt", async () => {
    const h = await attachHarness();
    const sid = await h.attach(REF);
    const resumes = () => adapterMethods(h).filter((m) => m === "session/resume").length;
    const release = path.join(h.attachDir, "release");
    h.prompt(sid, `wait ${release}`);
    await h.claw.until("the turn to be running", () => h.adapterLog().some((l) => String(l.prompt).startsWith("wait ")));
    // Only the command shows it (the registry has no row), and only at the end of the turn.
    h.setLive([{ pid: process.pid, sessionId: REF, status: "busy" }]);
    fs.writeFileSync(release, "");
    await h.turnEnd(sid, 1);
    await h.claw.until("the check at the end of the turn", () => h.audit().some((a) => a.kind === "twin_seen" && a.reason === "session_live"));
    h.setLive([]);
    h.prompt(sid, "say two");
    await h.turnEnd(sid, 2);
    assert.equal(resumes(), 2, "the agent that ran that turn is not reused");
    assert.equal(h.claw.eventsOf(sid, "command_rejected").length, 0);
  });

  test("a terminal that opens the conversation while the agent is being started is not missed: still there, or already gone", async () => {
    const variants: Array<{ name: string; during: (h: Harness) => Promise<void>; refused: boolean }> = [
      { name: "nobody", during: async () => {}, refused: false },
      { name: "the command lists it when the start ends", during: async (h) => h.setLive([{ pid: process.pid, sessionId: REF, status: "idle" }]), refused: true },
      {
        name: "the registry showed it for a moment, and it is gone when the start ends",
        during: async (h) => {
          const terminal = openTerminal(h.attachDir);
          await h.claw.until("the connector to see the terminal", () => h.audit().some((a) => a.kind === "twin_seen" && a.pid === terminal.pid));
          assert.ok(!adapterMethods(h).includes("session/set_mode"), "it was seen while the agent was still starting, not when the start was over");
          await terminal.leave();
        },
        refused: true,
      },
    ];
    for (const v of variants) {
      // The agent takes a while to read the transcript: the terminal appears after the check that let the takeover begin.
      const h = await attachHarness({ env: { FAKE_RESUME_DELAY_MS: "800" }, timing: { twinWatchMs: 20 } });
      await h.online();
      const sid = h.claw.newSession("fake", h.work, undefined, { resume_ref: REF });
      await h.claw.until("the agent to be resuming", () => adapterMethods(h).includes("session/resume"));
      await v.during(h);
      await h.claw.until("an answer", () => h.claw.eventsOf(sid).some((e) => e.type === "session_started" || e.type === "session_closed"), 15_000);
      assert.equal(closedReason(h, sid), v.refused ? "session_live" : undefined, v.name);
      assert.equal(h.claw.eventsOf(sid, "session_started").length, v.refused ? 0 : 1, v.name);
      assert.equal(h.connector.registry.list().length, v.refused ? 0 : 1, `${v.name}: the agent that was started is not left running`);
    }
  });

  test("an agent that is not an attach agent never turns a resume request into a new conversation", async () => {
    const h = await Harness.create({});
    hs.push(h);
    await h.online();
    const sid = h.claw.newSession("fake", h.work, undefined, { resume_ref: REF });
    await h.claw.until("a refusal", () => h.claw.eventsOf(sid, "session_closed")[0]);
    assert.equal(closedReason(h, sid), "resume_not_supported");
    assert.ok(!adapterMethods(h).includes("session/new"));
  });

  test("the list is read in pages and stays within the heartbeat's limit however many sessions exist", async () => {
    const work = tmpdir("cc-work-");
    const many = Array.from({ length: 60 }, (_, i) => ({
      sessionId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, cwd: work, title: `Session ${i} ${"t".repeat(70)}`,
      updatedAt: new Date(Date.UTC(2026, 9, 29, 10, 0, 60 - i)).toISOString(),
    }));
    const h = await Harness.create({ work, env: { FAKE_PAGE_SIZE: "7" }, attach: { sessions: many } });
    hs.push(h);
    const hb = await h.claw.until("a heartbeat with the list", () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.length));
    const list = hb.agents[0].capabilities.resumable;
    assert.ok(list.length > 0 && list.length <= MAX_REPORTED);
    assert.equal(list[0].ref, many[0]!.sessionId, "newest first, though the adapter answered in pages");
    assert.ok(Buffer.byteLength(JSON.stringify(hb.agents[0].capabilities)) <= 4096);
  });

  test("the stand-in command is run with the config directory of the agent", async () => {
    const h = await attachHarness();
    await h.attach(REF);
    const runs = fs.readFileSync(h.cliLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(runs.length > 0 && runs.every((r) => r.args === "agents --json" && r.config === h.attachDir));
  });
});

describe("the conversations already on the machine show up by themselves", () => {
  const root = os.tmpdir();
  const ids = (toml: string) => parseConfig(toml).agents.map((a) => [a.id, a.kind, a.attach?.cli ?? null]);

  test("a claude agent brings one that lists its existing conversations, unless told not to or one already does", () => {
    const claude = (extra = "", id = "cc") => `[[agents]]\nid = "${id}"\npreset = "claude"\nroots = ["${root}"]\n${extra}`;
    assert.deepEqual(ids(claude()), [["cc", "claude", null], ["cc-sessions", "attach", "claude"]]);
    const got = parseConfig(claude(`approval = "never"\nname = "Claude on my box"\n[agents.env]\nCLAUDE_CONFIG_DIR = "/x/cfg"\n`)).agents;
    const [src, derived] = [got[0]!, got[1]!];
    assert.deepEqual([derived.roots, derived.env, derived.askMode, derived.unattended, derived.allowUnsafeModes, derived.command, derived.args],
      [src.roots, src.env, src.askMode, src.unattended, src.allowUnsafeModes, src.command, src.args], "the same roots, environment, adapter and approval");
    assert.equal(derived.name, "Claude on my box (existing sessions)");
    assert.notEqual(derived.env, src.env, "not the same object: editing one does not change the other");
    assert.deepEqual(ids(claude(`existing_sessions = false\n`)), [["cc", "claude", null]], "the owner can turn it off");
    assert.deepEqual(ids(`${claude()}\n[[agents]]\nid = "mine"\npreset = "claude-attach"\nroots = ["${root}"]\n`), [["cc", "claude", null], ["mine", "attach", "claude"]],
      "a claude-attach agent on the same config directory already lists them");
    assert.deepEqual(ids(`${claude(`[agents.env]\nCLAUDE_CONFIG_DIR = "/other"\n`)}\n[[agents]]\nid = "mine"\npreset = "claude-attach"\nroots = ["${root}"]\n`).map((r) => r[0]),
      ["cc", "mine", "cc-sessions"], "one on another config directory does not");
    assert.deepEqual(ids(`${claude()}\n[[agents]]\nid = "cc-sessions"\npreset = "codex"\nroots = ["${root}"]\n`).map((r) => r[0]), ["cc", "cc-sessions"],
      "an agent of the owner's with that id wins");
    assert.deepEqual(ids(`[[agents]]\nid = "x"\npreset = "codex"\nroots = ["${root}"]\n`), [["x", "codex", null]], "only Claude");
    assert.throws(() => parseConfig(`[[agents]]\nid = "x"\npreset = "codex"\nexisting_sessions = true\nroots = ["${root}"]\n`), /existing_sessions only applies/);
    assert.throws(() => parseConfig(claude(`existing_sessions = "no"\n`)), /existing_sessions must be true or false/);
    const same = path.join(os.homedir(), ".claude-same-test");
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = same;
    try {
      assert.deepEqual(ids(`${claude()}\n[[agents]]\nid = "mine"\npreset = "claude-attach"\nroots = ["${root}"]\n[agents.env]\nCLAUDE_CONFIG_DIR = "${same}/"\n`).map((r) => r[0]),
        ["cc", "mine"], "the same directory spelled differently (the connector's default here, written out there) is the same directory");
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
    assert.ok(parseConfig(claude("", "a".repeat(64))).agents[1]!.id.length <= 64);
  });

  test("what a terminal says it is doing: waiting for its person wins, then working, then idle", () => {
    const rows = parseAgentsJson(JSON.stringify([
      { pid: 1, sessionId: REF, status: "waiting", waitingFor: "input needed", cwd: "/w" }, { pid: 2, sessionId: REF, status: "busy" },
    ]));
    assert.deepEqual([rows[0]!.waitingFor, rows[0]!.cwd, rows[1]!.waitingFor], ["input needed", "/w", null]);
    assert.deepEqual(liveActivity(rows), { activity: "waiting", waiting_for: "input needed" });
    assert.deepEqual(liveActivity([rows[1]!]), { activity: "working" });
    assert.deepEqual(liveActivity(parseAgentsJson(JSON.stringify([{ pid: 3, sessionId: REF, status: "idle" }]))), { activity: "idle" });
    // `shell` (Claude Code 2.1.32x): idle at its prompt with background shells running; it was read as a status it does not know.
    assert.deepEqual(liveActivity(parseAgentsJson(JSON.stringify([{ pid: 3, sessionId: REF, status: "shell" }]))), { activity: "idle" });
    assert.deepEqual(liveActivity(parseAgentsJson(JSON.stringify([{ pid: 3, sessionId: REF, status: "compacting" }]))), {}, "a status it does not know says nothing");
    assert.deepEqual(liveActivity([{ pid: 4, sessionId: REF, status: "waiting", waitingFor: `token sk-ant-api03-${"x".repeat(40)}\nnext`, foreign: false }]).waiting_for?.includes("sk-ant"), false, "scrubbed");
  });

  test("the heartbeat says a conversation open in a terminal is waiting for its person, and what for", async () => {
    const h = await attachHarness({ live: [{ pid: process.pid, sessionId: REF2, status: "waiting", waitingFor: "input needed" }, { pid: process.pid, sessionId: REF, status: "busy" }] });
    await h.online();
    const hb = await h.claw.until("a heartbeat with the list", () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.length));
    assert.deepEqual(hb.agents[0].capabilities.resumable.map((r: any) => [r.ref, r.state, r.activity ?? null, r.waiting_for ?? null]),
      [[REF, "live", "working", null], [REF2, "live", "waiting", "input needed"]]);
  });

  test("a terminal waiting on a tool call says which one (waiting_on), read from the end of its transcript; one waiting on nothing says none", async () => {
    const work = tmpdir("cc-work-");
    const real = fs.realpathSync(work);
    const h = await Harness.create({
      work,
      attach: {
        sessions: [
          { sessionId: REF, cwd: work, title: "Fix the flaky test", updatedAt: "2026-10-29T10:00:00.000Z" },
          { sessionId: REF2, cwd: work, title: "Second", updatedAt: "2026-10-29T09:00:00.000Z" },
          { sessionId: REF3, cwd: work, title: "Third", updatedAt: "2026-10-29T08:00:00.000Z" },
        ],
        live: [
          { pid: process.pid, sessionId: REF, status: "waiting", waitingFor: "permission prompt" },
          { pid: process.pid, sessionId: REF2, status: "waiting", waitingFor: "input needed" },
          { pid: process.pid, sessionId: REF3, status: "busy" },
        ],
      },
    });
    hs.push(h);
    const project = path.join(h.attachDir, "projects", real.replace(/[^A-Za-z0-9]/g, "-"));
    fs.mkdirSync(project, { recursive: true });
    const call = (name: string, input: Record<string, unknown>) =>
      ({ ...CLI, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name, input }] } });
    // The first asks about a command (bypass mode's safety check looks like this), the second has only words, the third is working.
    fs.writeFileSync(path.join(project, `${REF}.jsonl`), jl(...agentTurn("clean up"), call("Bash", { command: `rm -rf $VICTIM/* # token sk-ant-api03-${"x".repeat(40)}` })));
    fs.writeFileSync(path.join(project, `${REF2}.jsonl`), jl(...agentTurn("hello")));
    fs.writeFileSync(path.join(project, `${REF3}.jsonl`), jl(...agentTurn("go"), call("Bash", { command: "make" })));
    const hb = await h.claw.until("a heartbeat that names what the first one waits on",
      () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.some((r: any) => r.ref === REF && r.waiting_on)));
    const rows = Object.fromEntries(hb.agents[0].capabilities.resumable.map((r: any) => [r.ref, r]));
    assert.match(rows[REF].waiting_on, /^Run: rm -rf \$VICTIM\/\*/);
    assert.equal(rows[REF].waiting_on.includes("sk-ant"), false, "scrubbed like every title");
    assert.ok(rows[REF].waiting_on.length <= 80);
    assert.equal(rows[REF].waiting_for, "permission prompt", "Claude Code's own words stay");
    assert.equal("waiting_on" in rows[REF2], false, "waiting on no call: none");
    assert.equal("waiting_on" in rows[REF3], false, "only a conversation that waits has one");
  });

  test("a conversation a terminal has just opened is reported within seconds, not at the next heartbeat", async () => {
    const work = tmpdir("cc-work-");
    const real = fs.realpathSync(work);
    const listFile = path.join(tmpdir("cc-list-"), "sessions.json");
    fs.writeFileSync(listFile, JSON.stringify([{ sessionId: REF, cwd: work, title: "Old one", updatedAt: "2026-10-29T10:00:00.000Z" }]));
    const h = await Harness.create({
      work, env: { FAKE_SESSIONS_FILE: listFile }, attach: { sessions: [] },
      // The heartbeat is a minute away: only the watcher can bring the new conversation in time.
      timing: { heartbeatMs: 60_000, sessionsWatchMs: 100, catalogMs: 600_000 },
    });
    hs.push(h);
    await h.claw.until("the first heartbeat", () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.length));
    const before = h.claw.heartbeats.length;
    await new Promise((r) => setTimeout(r, 400));   // (the watcher has taken its first look)
    // A terminal opens a new conversation in the roots: Claude Code writes its transcript and its registry row.
    const project = path.join(h.attachDir, "projects", real.replace(/[^A-Za-z0-9]/g, "-"));
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${REF2}.jsonl`), "{}\n");
    fs.writeFileSync(listFile, JSON.stringify([
      { sessionId: REF2, cwd: work, title: "Just opened", updatedAt: "2026-10-29T11:00:00.000Z" },
      { sessionId: REF, cwd: work, title: "Old one", updatedAt: "2026-10-29T10:00:00.000Z" },
    ]));
    const term = sleeper();
    fs.mkdirSync(path.join(h.attachDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(h.attachDir, "sessions", `${term.pid}.json`), JSON.stringify({
      pid: term.pid, sessionId: REF2, cwd: real, status: "waiting", waitingFor: "input needed", kind: "interactive",
      procStart: processStart(term.pid!), pidDomain: localPidDomain(),
    }));
    const hb = await h.claw.until("a heartbeat with the new conversation", () => h.claw.heartbeats.slice(before)
      .find((b) => b.agents[0].capabilities.resumable?.some((r: any) => r.ref === REF2)), 5_000);
    const row = hb.agents[0].capabilities.resumable.find((r: any) => r.ref === REF2);
    assert.deepEqual([row.title, row.state, row.activity, row.waiting_for], ["Just opened", "live", "waiting", "input needed"]);
    await stop(term);
  });

  test("so is one a terminal ran and already ended (claude -p): a new transcript in a project folder inside the roots", async () => {
    const work = tmpdir("cc-work-");
    const real = fs.realpathSync(work);
    const listFile = path.join(tmpdir("cc-list-"), "sessions.json");
    const old = { sessionId: REF, cwd: work, title: "Old one", updatedAt: "2026-10-29T10:00:00.000Z" };
    fs.writeFileSync(listFile, JSON.stringify([old]));
    const h = await Harness.create({
      work, env: { FAKE_SESSIONS_FILE: listFile }, attach: { sessions: [] }, start: false,
      // Only the watcher may wake a heartbeat here: the timer is a minute away, and so is the stream's watchdog. With the
      // tests' 700 ms watchdog a stalled event loop (a busy runner; this process is the stand-in Claw too) reopened the
      // stream, and its `ready` frame woke a heartbeat the watcher was blamed for (seen in CI: 3 where 2 were taken).
      timing: { heartbeatMs: 60_000, watchdogMs: 60_000, sessionsWatchMs: 100, catalogMs: 600_000 },
    });
    hs.push(h);
    const project = path.join(h.attachDir, "projects", real.replace(/[^A-Za-z0-9]/g, "-"));
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${REF}.jsonl`), "{}\n");
    h.start();
    await h.claw.until("the first heartbeat", () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.length));
    // The command stream's `ready` frame wakes one more heartbeat; on a slow runner the stream opens after any fixed wait, so
    // the count is taken once that heartbeat is in (seen in CI: counted 2 where 1 was taken as the baseline).
    await h.online();
    await h.claw.until("the heartbeat the stream's ready frame wakes", () => h.claw.heartbeats.length >= 2);
    await new Promise((r) => setTimeout(r, 400));
    const before = h.claw.heartbeats.length;
    // Appending to a transcript is no new conversation and lists nothing again.
    fs.appendFileSync(path.join(project, `${REF}.jsonl`), "{}\n");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(h.claw.streamHeaders.length, 1, "the stream was never reopened (its ready frame wakes a heartbeat too)");
    assert.equal(h.claw.heartbeats.length, before, "nothing changed that the phone is shown");
    fs.writeFileSync(listFile, JSON.stringify([{ sessionId: REF2, cwd: work, title: "Ran and ended", updatedAt: "2026-10-29T11:00:00.000Z" }, old]));
    fs.writeFileSync(path.join(project, `${REF2}.jsonl`), "{}\n");
    const hb = await h.claw.until("a heartbeat with the ended conversation", () => h.claw.heartbeats.slice(before)
      .find((b) => b.agents[0].capabilities.resumable?.some((r: any) => r.ref === REF2)), 5_000);
    assert.deepEqual(hb.agents[0].capabilities.resumable.map((r: any) => [r.title, r.state]), [["Ran and ended", "idle"], ["Old one", "idle"]]);
  });
});

describe("a conversation that has just ended is not refused for a write the terminal made on its way out", () => {
  /** A transcript in a config directory, last written `ageMs` before `at`. */
  function transcriptIn(dir: string, ageMs = 0, at = Date.now()): string {
    const file = path.join(dir, "projects", "-some-dir", `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const t = (at - ageMs) / 1000;
    fs.utimesSync(file, t, t);
    return file;
  }
  /** A check on a clock the test owns: `sleep` moves it, so the waits cost nothing and do not depend on how fast the runner is. */
  function onClock(dir: string, recentWriteMs: number, start = 1_800_000_000_000) {
    const clock = { now: start, slept: [] as number[], onSleep: (_ms: number) => {} };
    const cfgText = `
[[agents]]
id = "a"
preset = "claude-attach"
roots = [${JSON.stringify(os.tmpdir())}]
attach_cli = "/nonexistent/claude-for-tests"
[agents.env]
CLAUDE_CONFIG_DIR = ${JSON.stringify(dir)}
`;
    const s = new AttachSupport(parseConfig(cfgText).agents[0]!, {
      registry: new ChildRegistry(path.join(tmpdir(), "children.json")), audit: memoryAudit(), log: silentLogger, logDir: tmpdir(), version: "test",
      env: process.env, catalogMs: 60_000, cliTimeoutMs: 1500, recentWriteMs, attachedRefs: () => new Set(), now: () => clock.now,
    });
    const sleep = async (ms: number) => { clock.slept.push(ms); clock.now += ms; clock.onSleep(ms); };
    return { clock, check: (o: { transcript: boolean; waitQuiet?: boolean }) => s.check(REF, { ...o, sleep }) };
  }

  test("a refusal without a wait says how long the transcript still has to be quiet, and it is the same number the check waits for", async () => {
    const dir = configDir();
    const c = onClock(dir, 10_000);
    transcriptIn(dir, 2_000, c.clock.now);
    const v = await c.check({ transcript: true });
    assert.equal(v.ok ? "ok" : v.reason, "recently_written");
    assert.equal(v.ok || v.reason !== "recently_written" ? NaN : v.waitMs, 8_000, "written 2 s ago, quiet for 10 s: 8 s to go");
    assert.deepEqual(c.clock.slept, [], "it did not wait");
  });

  test("with waitQuiet the check waits the rest of the quiet out and then says yes (the tap came 2 s after the end)", async () => {
    const dir = configDir();
    const c = onClock(dir, 10_000);
    transcriptIn(dir, 2_000, c.clock.now);
    const v = await c.check({ transcript: true, waitQuiet: true });
    assert.equal(v.ok ? "ok" : `${v.reason}: ${v.detail}`, "ok");
    assert.deepEqual(c.clock.slept, [8_050], "one wait: the 8 s still to go, and a hair for the clock");
    assert.equal(v.ok ? v.waitedMs : null, 8_050);
  });

  test("a transcript that is quiet already is not waited for", async () => {
    const dir = configDir();
    const c = onClock(dir, 10_000);
    transcriptIn(dir, 3_600_000, c.clock.now);
    const v = await c.check({ transcript: true, waitQuiet: true });
    assert.deepEqual(v, { ok: true });
    assert.deepEqual(c.clock.slept, []);
  });

  test("a writer that never stops is waited for once, not for ever: the refusal comes after the quiet and its slack, with the wait still to go", async () => {
    const dir = configDir();
    const c = onClock(dir, 10_000);
    const file = transcriptIn(dir, 0, c.clock.now);
    // The writer writes again whenever time passes.
    c.clock.onSleep = () => { const t = c.clock.now / 1000; fs.utimesSync(file, t, t); };
    const v = await c.check({ transcript: true, waitQuiet: true });
    assert.equal(v.ok ? "ok" : v.reason, "recently_written");
    assert.equal(v.ok || v.reason !== "recently_written" ? NaN : v.waitMs, 10_000, "written just now: the whole quiet is still to come");
    const total = c.clock.slept.reduce((a, b) => a + b, 0);
    assert.ok(total >= 12_000 - 50 && total <= 12_000, `waited ${total} ms in all: the quiet (10 s) and 2 s of slack, no more`);
  });

  test("the check is made again after the wait: a terminal that opened the conversation meanwhile is a twin, not a free conversation", async () => {
    const dir = configDir();
    const c = onClock(dir, 10_000);
    transcriptIn(dir, 1_000, c.clock.now);
    let term: { pid: number; leave(): Promise<void> } | null = null;
    c.clock.onSleep = () => { term ??= openTerminal(dir, REF, os.tmpdir()); };
    try {
      const v = await c.check({ transcript: true, waitQuiet: true });
      assert.equal(v.ok ? "ok" : v.reason, "session_live");
    } finally { await (term as { leave(): Promise<void> } | null)?.leave(); }
  });

  test("end to end: the card offers the conversation and the tap, a moment after the terminal's last write, takes it over once it is quiet", async () => {
    const h = await attachHarness({ live: [], timing: { recentWriteMs: 4_000 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    await h.online();
    // What the phone is shown: the conversation is free (offered for takeover), as it is for any conversation no process holds.
    await h.claw.until("a heartbeat that offers it", () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF)?.state === "idle"));
    // The terminal's last write, then the tap.
    fs.appendFileSync(file, '{"type":"system","subtype":"end"}\n');
    const t0 = Date.now();
    const sid = await h.attach(REF);
    const took = Date.now() - t0;
    assert.equal(closedReason(h, sid), undefined, `taken over, not refused (${closedReason(h, sid)})`);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.attached, true);
    const waited = h.audit().find((a) => a.kind === "attach_quiet_wait");
    assert.ok(waited, "the wait is in the audit trail");
    assert.ok(Number(waited.waited_ms) >= 1_000 && took >= 1_000, `the start waited for the transcript's quiet (${waited.waited_ms} ms of ${took})`);
    assert.ok(!h.audit().some((a) => a.kind === "attach_refused"));
    assert.equal(adapterMethods(h).filter((m) => m === "session/resume").length, 1);
  });

  test("end to end: a writer that does not stop closes the session recently_written, naming the seconds to wait, in the event and in its hint", async () => {
    const h = await attachHarness({ live: [], timing: { recentWriteMs: 500 } });
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const writer = setInterval(() => fs.appendFileSync(file, "{}\n"), 100);
    try {
      const sid = await h.attach(REF);
      assert.equal(closedReason(h, sid), "recently_written");
      const data = h.claw.eventsOf(sid, "session_closed")[0]!.data;
      assert.ok(Number.isInteger(data.wait_s) && data.wait_s >= 1 && data.wait_s <= 1, `wait_s ${data.wait_s}`);
      assert.equal(data.hint, "that conversation was written to a moment ago: wait 1 second, then try again");
      assert.ok(!adapterMethods(h).includes("session/resume"), "nothing was resumed under a writer");
    } finally { clearInterval(writer); }
  });

  test("a prompt that finds the transcript fresh only when its agent is started again ends its turn with the same seconds the session closes with", async () => {
    // The check before a prompt passes, and the guarded check that starts the agent a moment later finds a write (a terminal that came and went).
    const h = await attachHarness({ timing: { recentWriteMs: 5_000 } });
    const sid = await h.attach(REF);
    const file = path.join(h.attachDir, "projects", fs.realpathSync(h.work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    h.prompt(sid, "say one");
    await h.turnEnd(sid, 1);
    fs.appendFileSync(file, '{"type":"user","from":"the terminal"}\n');
    fs.utimesSync(file, old, old);   // (the write has settled: the check before the prompt passes)
    const real = AttachSupport.prototype.check;
    AttachSupport.prototype.check = async function (this: AttachSupport, ref, o) {
      return o.waitQuiet ? { ok: false, reason: "recently_written", detail: "its transcript was written 1 s ago", waitMs: 4_000 } : real.call(this, ref, o);
    };
    try {
      h.prompt(sid, "say two");
      const end = await h.claw.until("the prompt's turn to end", () => h.turnEnds(sid)[1]);
      assert.equal(end.data.error, "recently_written");
      assert.equal(end.data.wait_s, 4, "the turn's end names the seconds, as the session's closing does");
      assert.equal(end.data.hint, "that conversation was written to a moment ago: wait 4 seconds, then try again");
      const closed = await h.claw.until("the session to close", () => h.claw.eventsOf(sid, "session_closed")[0]);
      assert.deepEqual([closed.data.reason, closed.data.wait_s], ["recently_written", 4]);
    } finally { AttachSupport.prototype.check = real; }
  });

  test("no heartbeat is sent just because the quiet runs out: the conversation was offered all along", async () => {
    const work = tmpdir("cc-work-");
    const h = await Harness.create({
      work, attach: { live: [], sessions: [{ sessionId: REF, cwd: work, title: "Just ended", updatedAt: "2026-10-29T10:00:00.000Z" }] }, start: false,
      timing: { heartbeatMs: 60_000, watchdogMs: 60_000, sessionsWatchMs: 100, catalogMs: 600_000, recentWriteMs: 1_000 },
    });
    hs.push(h);
    const file = path.join(h.attachDir, "projects", fs.realpathSync(work).replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    h.start();
    await h.claw.until("the first heartbeat", () => h.claw.heartbeats.find((b) => b.agents[0].capabilities.resumable?.length));
    await h.online();
    await h.claw.until("the heartbeat the stream's ready frame wakes", () => h.claw.heartbeats.length >= 2);
    await new Promise((r) => setTimeout(r, 400));
    const before = h.claw.heartbeats.length;
    await new Promise((r) => setTimeout(r, 1_800));   // (the transcript's quiet runs out in between)
    assert.equal(h.claw.heartbeats.length, before, "nothing the phone is shown changed");
    assert.equal(h.claw.heartbeats.at(-1)!.agents[0].capabilities.resumable[0].state, "idle");
  });
});

// A Claude config directory on a shared disk (CephFS) is read by several pods, and a pod that is deleted leaves the rows of its Claude
// Code processes behind: Claude Code never got to remove them. Measured on a dev machine (2026-12-03): 49 rows, 41 older than a day, 21
// of them `busy`, in 11 pid domains. A conversation open in a terminal here, idle, was reported as `working` for two days because two
// such rows (10-12, 10-14) said busy, and everything Claw hands to that terminal waited for a turn that was not running.
describe("which conversations the heartbeat reports, and how it names them", { skip: process.platform !== "linux" }, () => {
  const work = fs.realpathSync(tmpdir("cc-work-"));
  const refOf = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;

  function row(dir: string, proc: ChildProcess, ref: string, extra: Record<string, unknown> = {}): void {
    registryRow(dir, proc.pid!, { sessionId: ref, procStart: processStart(proc.pid!), pidDomain: localPidDomain(), entrypoint: "cli", ...extra });
  }
  /** What the heartbeat says, of a list with conversation `n` written `n` hours ago. */
  async function reported(s: AttachSupport, count: number): Promise<Resumable[]> {
    const any = s as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = Array.from({ length: count }, (_, n) => ({ ref: refOf(n), title: `conversation ${n}`, cwd: work, updatedAt: Date.now() - n * 3_600_000 }));
    any.waitedOnce = true;
    any.listedAt = Date.now();
    return s.resumable(20_000);
  }

  test("a terminal left alone for a day is reported before the conversations written since", async () => {
    const dir = configDir();
    const term = sleeper();
    row(dir, term, refOf(30));
    const items = await reported(support(dir), 40);
    assert.equal(items.length, MAX_REPORTED);
    assert.deepEqual([items[0]!.ref, items[0]!.state], [refOf(30), "live"]);
    assert.deepEqual(items.slice(1).map((r) => r.ref), Array.from({ length: MAX_REPORTED - 1 }, (_, n) => refOf(n)), "then the newest");
    await stop(term);
  });

  test("a terminal carries the name its person gave it, not the generated title", async () => {
    const dir = configDir();
    const [named, unnamed] = [sleeper(), sleeper()];
    row(dir, named, refOf(0), { name: "api", nameSource: "user" });
    row(dir, unnamed, refOf(1), { name: "work-5f", nameSource: "derived" });
    // The command lists the first too, without its name: the row of the registry still says it.
    const fake = fakeCli("ok", [{ pid: named.pid, sessionId: refOf(0), status: "busy", kind: "interactive" }]);
    const items = await reported(support(dir, { cli: fake.cli, cliEnv: fake.env }), 3);
    assert.deepEqual(items.map((r) => [r.title, r.state]), [["api", "live"], ["conversation 1", "live"], ["conversation 2", "idle"]]);
    await stop(named);
    await stop(unnamed);
  });

  test("a run no terminal has is marked, reported last and never typed into; one a terminal has too is that terminal's", async () => {
    const dir = configDir();
    const [sdk, background, both, term] = [sleeper(), sleeper(), sleeper(), sleeper()];
    // Started by a session of a tmux pane, whose variables it inherits.
    const run = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: { ...process.env, TMUX: "/tmp/claw-test-tmux.sock,1,0", TMUX_PANE: "%5" } });
    children.push(run);
    row(dir, run, refOf(0), { entrypoint: "sdk-cli", status: "busy" });
    row(dir, sdk, refOf(1), { entrypoint: "sdk-ts" });
    row(dir, background, refOf(2), { kind: "bg" });
    row(dir, both, refOf(3), { entrypoint: "sdk-cli" });
    row(dir, term, refOf(3));
    const items = await reported(support(dir), 5);
    assert.deepEqual(items.map((r) => [r.title, r.state, r.one_shot]), [
      ["conversation 3", "live", undefined], ["conversation 4", "idle", undefined],
      ["conversation 0", "live", true], ["conversation 1", "live", true], ["conversation 2", "live", true],
    ]);
    assert.equal(items[2]!.input, undefined, "a message for the run would land in the pane of the session that started it");
    for (const p of [run, sdk, background, both, term]) await stop(p);
  });

  test("the rows terminals left behind when they ended hold nothing open, whatever they say", async () => {
    const dir = configDir();
    const gone = Array.from({ length: 20 }, () => sleeper());
    gone.forEach((p, n) => { row(dir, p, refOf(n % 4), { status: "busy", name: "api", nameSource: "user" }); });
    for (const p of gone) await stop(p);
    const items = await reported(support(dir), 4);
    assert.deepEqual(items.map((r) => [r.title, r.state]), [0, 1, 2, 3].map((n) => [`conversation ${n}`, "idle"]));
  });
});

describe("rows of other pid domains in a shared config directory (S25Y)", { skip: process.platform !== "linux" }, () => {
  const HOUR = 3_600_000;
  const work = fs.realpathSync(tmpdir("cc-work-"));

  /** The row of a process of a pod that is gone (a pid domain this machine is not in), as Claude Code wrote it `ageMs` ago. */
  function foreignRow(dir: string, pid: number, status: string, ageMs: number, extra: Record<string, unknown> = {}): void {
    const at = Date.now() - ageMs;
    const file = path.join(dir, "sessions", `${pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ pid, sessionId: REF, status, kind: "interactive", procStart: "1", pidDomain: `linux:old-pod-${pid}:pid:[4026531836]`, updatedAt: at, ...extra }));
    fs.utimesSync(file, at / 1000, at / 1000);
  }
  /** The row of a terminal of this machine (a real process). */
  function ownRow(dir: string, proc: ChildProcess, status: string, extra: Record<string, unknown> = {}): void {
    const pid = proc.pid!;
    fs.writeFileSync(path.join(dir, "sessions", `${pid}.json`), JSON.stringify({
      pid, sessionId: REF, status, kind: "interactive", procStart: processStart(pid), pidDomain: localPidDomain(), updatedAt: Date.now(), ...extra,
    }));
  }
  /** The conversation's transcript, last written `ageMs` ago. */
  function transcript(dir: string, ageMs: number): string {
    const file = path.join(dir, "projects", work.replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(file, t, t);
    return file;
  }
  /** What the heartbeat says of the conversation. */
  async function reported(s: AttachSupport): Promise<Resumable> {
    const any = s as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = [{ ref: REF, title: "the terminal", cwd: work, updatedAt: Date.now() }];
    any.waitedOnce = true;
    any.listedAt = Date.now();
    // (a generous cap: a slow runner's first look at the processes would otherwise answer "unknown" for everything)
    return (await s.resumable(20_000))[0]!;
  }

  test("an idle terminal is idle whatever the rows left by other pods say (a task queued behind it for two days)", async () => {
    const dir = configDir();
    const term = sleeper();
    ownRow(dir, term, "idle");
    // What the shared directory held: busy rows of pods that are gone, from three weeks to two hours old, and one that waits.
    foreignRow(dir, 2629190, "busy", 50 * 24 * HOUR);
    foreignRow(dir, 3618647, "busy", 52 * 24 * HOUR);
    foreignRow(dir, 3830609, "busy", 26 * 24 * HOUR);
    foreignRow(dir, 3731985, "waiting", 20 * 24 * HOUR, { waitingFor: "permission prompt" });
    foreignRow(dir, 657539, "busy", 2 * HOUR);
    const r = await reported(support(dir));
    assert.deepEqual([r.state, r.activity, r.waiting_for], ["live", "idle", undefined]);
    await stop(term);
  });

  test("when a terminal of this machine has it open, only its row says what it is doing, in both directions", async () => {
    const dir = configDir();
    const term = sleeper();
    foreignRow(dir, 2629190, "idle", 60_000);
    foreignRow(dir, 3618647, "waiting", 60_000, { waitingFor: "input needed" });
    const s = support(dir);
    ownRow(dir, term, "busy");
    assert.equal((await reported(s)).activity, "working", "not 'waiting' (another pod's row) and not idle");
    ownRow(dir, term, "waiting", { waitingFor: "permission prompt" });
    const waiting = await reported(s);
    assert.deepEqual([waiting.activity, waiting.waiting_for], ["waiting", "permission prompt"], "its own words");
    ownRow(dir, term, "idle");
    foreignRow(dir, 3830609, "busy", 60_000);
    assert.equal((await reported(s)).activity, "idle", "a fresh busy row of another domain does not make it busy either: this machine's row is the one it can check");
    await stop(term);
  });

  test("with nobody of this machine, a row of another pid domain counts only while it can be a process still there", async () => {
    const cases: Array<{ name: string; rows: Array<[string, number]>; transcriptAge: number | null; expect: [Resumable["state"], Resumable["activity"]] }> = [
      { name: "written an hour ago, the transcript is older: a terminal of another pod, working", rows: [["busy", HOUR]], transcriptAge: 2 * HOUR, expect: ["live", "working"] },
      { name: "written an hour ago, no transcript to compare with: counts", rows: [["busy", HOUR]], transcriptAge: null, expect: ["live", "working"] },
      { name: "more than 6 h old: its pod is long gone", rows: [["busy", 6 * HOUR + 60_000]], transcriptAge: null, expect: ["idle", undefined] },
      { name: "more than 6 h old, though the transcript is older still", rows: [["busy", 7 * HOUR]], transcriptAge: 30 * HOUR, expect: ["idle", undefined] },
      { name: "an idle row older than the transcript's last write: someone else wrote to the conversation after that terminal was done", rows: [["idle", HOUR]], transcriptAge: 10 * 60_000, expect: ["idle", undefined] },
      { name: "so is a row of a terminal that is idle with background shells running", rows: [["shell", HOUR]], transcriptAge: 10 * 60_000, expect: ["idle", undefined] },
      { name: "a busy row is not: a terminal that works writes its transcript all through its turn, which started when the row was written", rows: [["busy", HOUR]], transcriptAge: 10 * 60_000, expect: ["live", "working"] },
      { name: "a turn that has run for five minutes, its transcript written seconds ago: working", rows: [["busy", 5 * 60_000]], transcriptAge: 5_000, expect: ["live", "working"] },
      { name: "nor is a row of a terminal that waits for its person", rows: [["waiting", HOUR]], transcriptAge: 10 * 60_000, expect: ["live", "waiting"] },
      { name: "the transcript's last lines come right after the row (the end of a turn): still there", rows: [["idle", 20_000]], transcriptAge: 10_000, expect: ["live", "idle"] },
      { name: "one stale busy row and one that counts: the one that counts says it", rows: [["busy", 7 * HOUR], ["idle", HOUR]], transcriptAge: 2 * HOUR, expect: ["live", "idle"] },
    ];
    for (const c of cases) {
      const dir = configDir();
      c.rows.forEach(([status, age], i) => foreignRow(dir, 900_000 + i, status, age));
      if (c.transcriptAge !== null) transcript(dir, c.transcriptAge);
      const r = await reported(support(dir));
      assert.deepEqual([r.state, r.activity], c.expect, c.name);
    }
  });

  test("the transcript is found where Claude Code put it, not only where the listed folder says (a folder reached by another path)", async () => {
    const dir = configDir();
    foreignRow(dir, 2629190, "idle", HOUR);
    // The transcript is in a project folder that is not named after the listed folder (its working directory was reached through a link).
    const other = path.join(dir, "projects", "-some-other-slug", `${REF}.jsonl`);
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, '{"type":"user"}\n');
    const t = (Date.now() - 10 * 60_000) / 1000;
    fs.utimesSync(other, t, t);
    const s = support(dir);
    assert.equal((await reported(s)).state, "idle", "written 10 minutes ago, after the row: the row is nobody's word");
    transcript(dir, 3 * HOUR);   // (the same conversation, also under the folder the list names, older than the row)
    fs.rmSync(other);
    const older = await reported(s);
    assert.deepEqual([older.state, older.activity], ["live", "idle"], "older than the row: it may be a terminal of another pod");
  });

  test("two looks at the transcripts at once, for different rows, each get the transcripts of their own conversations", async () => {
    const dir = configDir();
    const s = support(dir);
    const any = s as unknown as { listed: unknown[]; foreignWrites(live: unknown[] | null): Promise<Map<string, number>> };
    any.listed = [REF, REF2].map((ref) => ({ ref, title: ref, cwd: work, updatedAt: Date.now() }));
    for (const ref of [REF, REF2]) {
      const file = path.join(dir, "projects", work.replace(/[^A-Za-z0-9]/g, "-"), `${ref}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"type":"user"}\n');
    }
    const row = (sessionId: string) => ({ pid: 7, sessionId, status: "idle", foreign: true, at: Date.now() - HOUR });
    // (the poll of the registry and the heartbeat's report overlap, each with the rows it read)
    const [a, b] = await Promise.all([any.foreignWrites([row(REF)]), any.foreignWrites([row(REF2)])]);
    assert.deepEqual([...a.keys()], [REF]);
    assert.deepEqual([...b.keys()], [REF2], "not the first look's answer, which has no word of this conversation");
  });

  test("a conversation held by this connector's own adapter stays attached when the only other row is one that has aged out", { skip: process.platform !== "linux" }, async () => {
    const dir = configDir();
    const mine = sleeper({ detached: true });   // (an adapter of another agent of this connector: it leads its own group)
    await new Promise((r) => setTimeout(r, 100));
    const registry = new ChildRegistry(path.join(tmpdir(), "children.json"));
    registry.add({ pid: mine.pid!, pgid: mine.pid!, agent_id: "claude", session_id: "s-phone" });
    ownRow(dir, mine, "waiting", { waitingFor: "permission prompt" });
    foreignRow(dir, 2629190, "busy", 50 * 24 * HOUR);
    const cfg = parseConfig(`
[[agents]]
id = "a"
preset = "claude-attach"
roots = [${JSON.stringify(os.tmpdir())}]
attach_cli = "/nonexistent/claude-for-tests"
[agents.env]
CLAUDE_CONFIG_DIR = ${JSON.stringify(dir)}
`);
    const s = new AttachSupport(cfg.agents[0]!, {
      registry, audit: memoryAudit(), log: silentLogger, logDir: tmpdir(), version: "test", env: process.env, catalogMs: 60_000,
      cliTimeoutMs: 1500, recentWriteMs: 10_000, attachedRefs: () => new Set(),
    });
    const r = await reported(s);
    assert.deepEqual([r.state, r.activity], ["attached", undefined], "not 'idle' (which a phone offers to take over), and not a terminal that waits");
    foreignRow(dir, 2629190, "busy", 60_000);
    const live = await reported(s);
    assert.deepEqual([live.state, live.activity], ["live", "working"], "a row that can still be a terminal of another pod is one, as before");
    await stop(mine);
  });

  test("a row the terminal hooks keep for another pid domain says nothing of its age (it is written once, when the session starts): it counts until a terminal of this machine has the conversation", async () => {
    const dir = configDir();
    const row = (pid: number, ageMs: number) => hookRow(dir, pid, { procStart: null, pidDomain: `linux:old-pod-${pid}:pid:[4026531836]`, at: Date.now() - ageMs });
    row(5001, 8 * HOUR);
    transcript(dir, 60_000);   // (a terminal that was opened 8 hours ago and works now: its row is as old as its start, the transcript is not)
    const s = support(dir);
    const alone = await reported(s);
    assert.deepEqual([alone.state, alone.activity], ["live", undefined], "not dropped for being old, or older than the transcript's last write");
    const term = sleeper();
    ownRow(dir, term, "idle");
    const withTerminal = await reported(s);
    assert.deepEqual([withTerminal.state, withTerminal.activity], ["live", "idle"], "with a terminal of this machine, only its row says what it is doing");
    await stop(term);
  });

  test("a row is dated by what Claude Code wrote in it, else by when the file was written", () => {
    const dir = configDir();
    const at = Date.now() - 3 * HOUR;
    fs.writeFileSync(path.join(dir, "sessions", "1.json"), JSON.stringify({ pid: 1, sessionId: REF, status: "busy", pidDomain: "linux:old-pod-1:pid:[1]", updatedAt: at }));
    fs.writeFileSync(path.join(dir, "sessions", "2.json"), JSON.stringify({ pid: 2, sessionId: REF2, status: "busy", pidDomain: "linux:old-pod-2:pid:[1]" }));
    const mtime = (Date.now() - 9 * HOUR) / 1000;
    fs.utimesSync(path.join(dir, "sessions", "2.json"), mtime, mtime);
    const rows = Object.fromEntries(readRegistry(dir, "linux:this-pod:pid:[2]").map((e) => [e.pid, e.at]));
    assert.equal(rows[1], at);
    assert.ok(Math.abs(rows[2]! - mtime * 1000) < 2_000, "an old Claude Code that writes no updatedAt: the file's modification time");
  });

  test("taking a conversation over is still refused by such a row, however old: only the report is relaxed", async () => {
    const dir = configDir();
    foreignRow(dir, 2629190, "busy", 50 * 24 * HOUR);
    const v = await support(dir).check(REF, { ownPgid: null, transcript: false });
    assert.equal(v.ok ? "ok" : v.reason, "session_live", "it may be a terminal of another machine that has been idle for weeks: no second writer");
    assert.match(v.ok ? "" : v.detail, /cannot see/);
  });

  test("end to end: a terminal that ends its turn is typed into at once, and one that works is waited for, with rows of dead pods in the directory", async () => {
    const work2 = tmpdir("cc-work-");
    const real = fs.realpathSync(work2);
    const h = await Harness.create({
      work: work2, attach: { sessions: [{ sessionId: REF, cwd: work2, title: "dispatron", updatedAt: "2026-12-03T10:00:00.000Z" }] },
      // Which rows say what the terminal does is the subject, not how long the look at the processes takes (tested below): on a runner that
      // needs seconds to start the stand-in `claude`, a heartbeat that waited only `lookCapMs` would say `unknown`, and a stream quiet for
      // `watchdogMs` would be opened again and send one more heartbeat. Here a heartbeat waits for its look and the stream is left alone.
      timing: { heartbeatMs: 60_000, watchdogMs: 60_000, sessionsWatchMs: 100, catalogMs: 600_000, lookCapMs: 60_000 },
    });
    hs.push(h);
    // The shared config directory as it was found: rows of pods that are gone, busy, in several pid domains.
    fs.mkdirSync(path.join(h.attachDir, "sessions"), { recursive: true });
    foreignRow(h.attachDir, 2629190, "busy", 50 * 24 * HOUR);
    foreignRow(h.attachDir, 3618647, "busy", 52 * 24 * HOUR);
    foreignRow(h.attachDir, 3830609, "waiting", 26 * 24 * HOUR);
    const term = sleeper();
    const say = (status: string) => ownRow(h.attachDir, term, status, { cwd: real });
    const stateNow = () => h.claw.heartbeats.at(-1)?.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF);
    const until = (what: string, want: string) => h.claw.until(`${what}: ${want}`, () => (stateNow()?.activity === want ? stateNow() : undefined), 60_000);
    say("idle");
    await h.online();
    assert.equal((await until("the terminal is at its prompt", "idle")).state, "live", "free to type into at once, not 'working' for as long as those rows are there");
    say("busy");
    await until("a turn starts", "working");
    await new Promise((r) => setTimeout(r, 600));   // (a turn lasts longer than the look that tells its start: seconds, not a moment)
    say("idle");
    await until("the turn ends", "idle");
    await stop(term);
  });
});

// A heartbeat waits only so long (`lookCapMs`) for the look at what holds the conversations (`claude agents --json`, the registry, the
// scan for rows that cannot be read), and says `unknown` of them when the look is slower: on a machine that is loaded or whose disk
// stalls, starting that command can take seconds. `poll` compares what the registry says with what the last heartbeat described, and
// that heartbeat's description stands for the registry (a look that is slow every time must not make a heartbeat for every poll), so
// the phone was left with `unknown` until the next heartbeat, however soon the look answered.
describe("a look at what holds the conversations that is slower than a heartbeat waits for", { skip: process.platform !== "linux" }, () => {
  /** A `claude` whose `agents --json` takes `ms` longer while the file `slow` exists, and that counts how often it was asked. */
  function slowCli(ms: number): { cli: string; slow: string; calls(): number } {
    const bin = tmpdir("cc-bin-");
    const slow = path.join(bin, "slow");
    const calls = path.join(bin, "calls");
    const cli = path.join(bin, "claude");
    fs.writeFileSync(cli, `#!/bin/sh\necho x >> ${JSON.stringify(calls)}\nif [ -e ${JSON.stringify(slow)} ]; then sleep ${ms / 1000}; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CLAUDE)} "$@"\n`, { mode: 0o755 });
    return { cli, slow, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0) };
  }
  /** A `claude` whose `agents --json` does not answer while the file `hold` exists: a look slower than a heartbeat waits for, however long a runner takes. */
  function heldCli(): { cli: string; hold: string } {
    const bin = tmpdir("cc-bin-");
    const hold = path.join(bin, "hold");
    const cli = path.join(bin, "claude");
    fs.writeFileSync(cli, `#!/bin/sh\nwhile [ -e ${JSON.stringify(hold)} ]; do sleep 0.05; done\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CLAUDE)} "$@"\n`, { mode: 0o755 });
    return { cli, hold };
  }
  const eventually = async (what: string, ok: () => boolean, ms = 30_000) => {
    for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  };
  /** The heartbeat's word on the conversation, the list being the one the adapter gave. */
  function shown(s: AttachSupport, capMs?: number): Promise<Resumable | undefined> {
    const any = s as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = [{ ref: REF, title: "the terminal", cwd: os.tmpdir(), updatedAt: Date.now() }];
    any.waitedOnce = true;
    any.listedAt = Date.now();
    return s.resumable(capMs).then((list) => list[0]);
  }
  function idleTerminal(dir: string): ChildProcess {
    const term = sleeper();
    registryRow(dir, term.pid!, { status: "idle", cwd: os.tmpdir() });
    return term;
  }

  test("a heartbeat that waits for the look it gave up on once is told what it found itself: nothing is asked for again", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    const k = slowCli(1_500);
    fs.writeFileSync(k.slow, "");
    let late = 0;
    const s = support(dir, { cli: k.cli, cliTimeoutMs: 60_000, lookCapMs: 200, onLateLook: () => { late++; } });
    assert.equal((await shown(s))?.state, "unknown", "the look is slower than the heartbeat waits");
    const second = await shown(s, 20_000);
    assert.deepEqual([second?.state, second?.activity], ["live", "idle"], "this heartbeat waits for the same look, and has its answer");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(late, 0, "no heartbeat is asked for: the one that waited has told the phone");
    assert.equal(k.calls(), 1, "one look, shared");
    await stop(term);
  });

  test("a look that answers when no heartbeat waits for it is reported by one more heartbeat, with what it found", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    const k = slowCli(1_500);
    fs.writeFileSync(k.slow, "");
    let late = 0;
    const s = support(dir, { cli: k.cli, cliTimeoutMs: 60_000, lookCapMs: 200, onLateLook: () => { late++; } });
    assert.equal((await shown(s))?.state, "unknown");
    await eventually("the look to answer", () => late > 0);
    assert.equal(late, 1);
    const next = await shown(s);
    assert.deepEqual([next?.state, next?.activity], ["live", "idle"], "what the look found, though this heartbeat would not have waited for one");
    assert.equal(k.calls(), 1, "the answer was kept, not asked for again");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(late, 1, "once");
    // (what was kept is used once: the next heartbeat looks again, and gives up again, as the command is still slow)
    assert.equal((await shown(s))?.state, "unknown");
    await eventually("the look the heartbeat started", () => k.calls() === 2);
    await stop(term);
  });

  test("a look that stays slow makes no heartbeat for every poll: what the heartbeat that gave up on it described is what the registry says", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    const k = heldCli();
    let late = 0;
    const s = support(dir, { cli: k.cli, cliTimeoutMs: 60_000, lookCapMs: 1_500, onLateLook: () => { late++; } });
    assert.equal((await shown(s, 20_000))?.activity, "idle", "a heartbeat whose look answers describes the terminal");
    fs.writeFileSync(k.hold, "");
    registryRow(dir, term.pid!, { status: "busy", cwd: os.tmpdir() });
    assert.equal(await s.poll(), true, "the terminal changed since that heartbeat described it: one more is worth sending");
    assert.equal((await shown(s))?.state, "unknown", "the look is held: that heartbeat gives up on it");
    for (let n = 1; n <= 20; n++) assert.equal(await s.poll(), false, `poll ${n}: the registry says what the last heartbeat described`);
    fs.rmSync(k.hold);
    await eventually("the look to answer", () => late > 0);
    await stop(term);
  });

  /** Make the look at the processes fail while `fails()` says so (what a registry row torn by a writer, or a stalled scan, does to it). */
  function failingLooks(s: AttachSupport, fails: () => boolean, gate: () => Promise<void> = async () => undefined): void {
    const any = s as unknown as { liveEntries(blind?: boolean): Promise<unknown[]> };
    const real = any.liveEntries.bind(s);
    any.liveEntries = async (blind) => { await gate(); if (fails()) throw new Error("the processes could not be looked at"); return real(blind); };
  }
  const pollsUntilAsked = async (s: AttachSupport, ms = 30_000): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await s.poll()) return true;
    return false;
  };

  test("a look that failed is made again by the next poll: the phone is not left with `unknown` until the periodic heartbeat", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    let failing = true;
    const s = support(dir);
    failingLooks(s, () => failing);
    assert.equal((await shown(s))?.state, "unknown", "the look failed");
    failing = false;
    assert.equal(await s.poll(), true, "what the registry says is not what that heartbeat described: one more is worth sending");
    const next = await shown(s);
    assert.deepEqual([next?.state, next?.activity], ["live", "idle"], "the look made again");
    assert.equal(await s.poll(), false, "and that heartbeat described what the registry says");
    await stop(term);
  });

  test("so is a look that outran its heartbeat and then failed", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    const s = support(dir, { lookCapMs: 200 });
    failingLooks(s, () => true, () => held);
    assert.equal((await shown(s))?.state, "unknown", "the look is held");
    assert.equal(await s.poll(), false, "nothing changed, and the look has not ended");
    release();
    assert.equal(await pollsUntilAsked(s), true, "its failure is a reason for one more heartbeat, as its answer would have been");
    await stop(term);
  });

  test("a look that keeps failing is made again once, not by every poll: the heartbeat rate is the periodic one on a machine too loaded to make it", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    let failing = true;
    const s = support(dir);
    failingLooks(s, () => failing);
    assert.equal((await shown(s))?.state, "unknown", "the look failed");
    assert.equal(await s.poll(), true, "the first failure is a reason for one more heartbeat");
    for (let n = 1; n <= 4; n++) {
      assert.equal((await shown(s))?.state, "unknown", `heartbeat ${n}: the look failed again`);
      for (let k = 1; k <= 3; k++) assert.equal(await s.poll(), false, `heartbeat ${n}, poll ${k}: the look before it failed too: nothing more is asked for until the periodic heartbeat`);
    }
    failing = false;
    assert.equal((await shown(s))?.state, "live", "a look that answers ends the run");
    assert.equal(await s.poll(), false, "and that heartbeat described what the registry says");
    failing = true;
    assert.equal((await shown(s))?.state, "unknown", "a new failure after it");
    assert.equal(await s.poll(), true, "is a new run, made again once");
    await stop(term);
  });

  test("a look that stays slow and then fails, with a registry summary that is as slow, is made again once: what the first failure left does not stay for the polls after it", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    const s = support(dir, { lookCapMs: 150 });
    // The stalled disk: the look at the processes fails after the heartbeat gave up on it, and the heartbeat's own take of the registry does not
    // answer within its cap either (`poll`'s take, with the rows it has read, does).
    const any = s as unknown as { lookAtLive(): Promise<unknown>; summarize(rows?: unknown): Promise<string> };
    const real = any.summarize.bind(s);
    any.summarize = (rows) => (rows === undefined ? new Promise<string>(() => {}) : real(rows));
    let fail = () => {};
    let gate = Promise.resolve();
    any.lookAtLive = async () => { await gate; throw new Error("the processes could not be looked at"); };
    for (let n = 1; n <= 4; n++) {
      gate = new Promise<void>((r) => { fail = r; });
      assert.equal((await shown(s))?.state, "unknown", `heartbeat ${n}: the look is held`);
      fail();
      await new Promise((r) => setTimeout(r, 30));   // (the failure is seen by the watch of the late look)
      assert.equal(await s.poll(), n === 1, n === 1 ? "the first failure is a reason for one more heartbeat" : `heartbeat ${n}: the look before it failed too: nothing more is asked for until the periodic heartbeat`);
      if (n > 1) assert.equal(await s.poll(), false, `heartbeat ${n}: and not by the poll after it`);
    }
    await stop(term);
  });

  test("a look that outran its heartbeat and failed meanwhile the heartbeat took the registry's summary is still made again: that summary does not replace what the failure left", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    const s = support(dir, { lookCapMs: 200 });
    // The look fails while the heartbeat that gave up on it takes the registry's summary. The look takes no summary of its own here, so the
    // only one taken without rows is that heartbeat's (how far a real look gets before the heartbeat gives up depends on the machine).
    const any = s as unknown as { looking: Promise<unknown> | null; lookAtLive(): Promise<unknown>; summarize(rows?: unknown): Promise<string> };
    const real = any.summarize.bind(s);
    any.lookAtLive = async () => { await held; throw new Error("the processes could not be looked at"); };
    any.summarize = async (rows) => {
      // (`looking` settles after the watch of the late look has seen the failure, which was registered on it first)
      if (rows === undefined) { release(); await any.looking; }
      return real(rows);
    };
    assert.equal((await shown(s))?.state, "unknown", "the look is held until the heartbeat has given up on it");
    assert.equal(await s.poll(), true, "the look failed while that heartbeat took the summary: one more heartbeat, as if it had failed before");
    await stop(term);
  });

  test("rows written while every look is made ask for one more heartbeat, not for one after each", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    const s = support(dir);
    const row = path.join(dir, "sessions", `${term.pid}.json`);
    let n = 0;
    // (the same word in the row, written at a new time during each look: other terminals of a shared directory do that all the time)
    failingLooks(s, () => false, async () => { const at = new Date(Date.now() + 1000 * ++n); fs.utimesSync(row, at, at); });
    assert.equal((await shown(s))?.activity, "idle");
    assert.equal(await s.poll(), true, "a row was written while that look was made: one more heartbeat");
    for (let k = 1; k <= 3; k++) {
      assert.equal((await shown(s))?.activity, "idle");
      assert.equal(await s.poll(), false, `heartbeat ${k}: the look before it was not trusted either, and the registry says what it described`);
    }
    await stop(term);
  });

  test("a look written to is made again once even after looks that failed: the two runs are counted apart", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    const s = support(dir);
    const row = path.join(dir, "sessions", `${term.pid}.json`);
    let failing = true;
    let writing = false;
    let n = 0;
    failingLooks(s, () => failing, async () => { if (writing) { const at = new Date(Date.now() + 1000 * ++n); fs.utimesSync(row, at, at); } });
    assert.equal((await shown(s))?.state, "unknown", "the look failed");
    assert.equal(await s.poll(), true, "once");
    assert.equal((await shown(s))?.state, "unknown", "and failed again");
    assert.equal(await s.poll(), false, "not again");
    failing = false;
    writing = true;
    assert.equal((await shown(s))?.activity, "idle", "the look answered, while a row was written");
    assert.equal(await s.poll(), true, "that look is made again: the run of failures did not use up its one more heartbeat");
    assert.equal((await shown(s))?.activity, "idle");
    assert.equal(await s.poll(), false, "and once only");
    writing = false;
    assert.equal((await shown(s))?.activity, "idle", "a look that answers with nothing written ends both runs");
    assert.equal(await s.poll(), false);
    failing = true;
    assert.equal((await shown(s))?.state, "unknown");
    assert.equal(await s.poll(), true, "so a new failure is made again once");
    await stop(term);
  });

  test("a turn that began and ended while the processes were being listed is reported once it has ended: that heartbeat said `working`", async () => {
    const dir = configDir();
    const term = idleTerminal(dir);
    const s = support(dir);
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    let entered = () => {};
    const inside = new Promise<void>((r) => { entered = r; });
    failingLooks(s, () => false, async () => { entered(); await held; });
    const heartbeat = shown(s, 20_000);
    await inside;   // (the summary of the registry is taken, idle; the list of the processes is not)
    registryRow(dir, term.pid!, { status: "busy", cwd: os.tmpdir() });
    release();
    assert.equal((await heartbeat)?.activity, "working", "the list was made while the turn ran");
    registryRow(dir, term.pid!, { status: "idle", cwd: os.tmpdir() });
    assert.equal(await s.poll(), true, "the registry is as it was when the heartbeat began, but the phone was told `working`: one more heartbeat");
    assert.equal((await shown(s))?.activity, "idle");
    assert.equal(await s.poll(), false, "and that heartbeat described what the registry says");
    await stop(term);
  });

  test("end to end: a turn that starts while the look is slow is shown once the look has answered, not at the next heartbeat", async () => {
    const work = tmpdir("cc-work-");
    const k = slowCli(2_000);
    const h = await Harness.create({
      work, attach: { cli: k.cli, sessions: [{ sessionId: REF, cwd: work, title: "the terminal", updatedAt: "2026-12-03T10:00:00.000Z" }] },
      // The heartbeat is a minute away, and one waits 300 ms for a look of 2 s: only what follows a look that answers late can tell the phone.
      timing: { heartbeatMs: 60_000, watchdogMs: 60_000, sessionsWatchMs: 100, catalogMs: 600_000, lookCapMs: 300 },
    });
    hs.push(h);
    const term = sleeper();
    fs.mkdirSync(path.join(h.attachDir, "sessions"), { recursive: true });
    const say = (status: string) => registryRow(h.attachDir, term.pid!, { status, cwd: fs.realpathSync(work) });
    const word = (b: any) => b.agents[0].capabilities.resumable?.find((r: any) => r.ref === REF);
    say("idle");
    await h.online();
    await eventually("the terminal to be idle", () => word(h.claw.heartbeats.at(-1))?.activity === "idle");
    // (the heartbeats the stream's ready frame and the first look wake are in)
    for (let n = -1; n !== h.claw.heartbeats.length; await new Promise((r) => setTimeout(r, 300))) n = h.claw.heartbeats.length;
    fs.writeFileSync(k.slow, "");   // from now on every look takes seven times what a heartbeat waits
    const before = h.claw.heartbeats.length;
    say("busy");
    await eventually("a heartbeat that could not tell", () => h.claw.heartbeats.slice(before).some((b) => word(b)?.state === "unknown"));
    await eventually("the turn to be shown", () => word(h.claw.heartbeats.at(-1))?.activity === "working");
    assert.equal(word(h.claw.heartbeats.at(-1)).state, "live");
    await stop(term);
  });
});

// A dialog left on a terminal's screen after its card on the phone ended (a card's hour is up, the hook was stopped): Claude Code reports
// nothing of it, the registry row of a process in `busy` says `busy` while a background subagent's dialog stands (and one whose row cannot be
// read says nothing at all), so the screen is read (screen-wait.ts) and the conversation is reported as waiting: Claw tells its owner once
// that has lasted a minute. One such dialog stood on a terminal for 41 hours with nobody told.
describe("a question left on a terminal's screen once its card is gone", { skip: process.platform !== "linux" }, () => {
  const DIALOG: PaneLook = { kind: "dialog", summary: "Bash command · from the general-purpose agent: rm -rf …/build", permission: true };
  const NONE: PaneLook = { kind: "none" };
  const UNREADABLE: PaneLook = { kind: "unreadable" };

  /** The conversation's terminal in a tmux pane (the pane's screen is what the test's `screenLook` says), its registry row as given. */
  function tmuxTerminal(dir: string, status: string): ChildProcess {
    const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore", env: { ...process.env, TMUX: "/tmp/claw-test-tmux.sock,1,0", TMUX_PANE: "%3" },
    });
    children.push(c);
    fs.writeFileSync(path.join(dir, "sessions", `${c.pid}.json`), JSON.stringify({
      pid: c.pid, sessionId: REF, status, kind: "interactive", procStart: processStart(c.pid!), pidDomain: localPidDomain(), updatedAt: Date.now(),
    }));
    return c;
  }

  /** A support whose clock, screen and card the test moves, and what its heartbeat says of the conversation. */
  function rig(dir: string) {
    const st = { now: Date.now(), screen: NONE as PaneLook, card: false, reads: 0 };
    const s = support(dir, {
      now: () => st.now, cardOut: (ref) => st.card && ref === REF, screenLook: async () => { st.reads++; return st.screen; },
    });
    const any = s as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = [{ ref: REF, title: "the terminal", cwd: os.tmpdir(), updatedAt: Date.now() }];
    any.waitedOnce = true;
    any.listedAt = Date.now();
    const shown = async (): Promise<Resumable> => (await s.resumable(20_000))[0]!;
    const pass = (ms: number) => { st.now += ms; };
    return { st, s, shown, pass };
  }
  const says = (r: Resumable) => [r.state, r.activity, r.waiting_for, r.waiting_on];

  test("reported as waiting once its card is gone and it has stood a while, with what it asks; and as before once it is gone", async () => {
    const dir = configDir();
    const term = tmuxTerminal(dir, "busy");
    const { st, shown, pass } = rig(dir);
    assert.deepEqual(says(await shown()), ["live", "working", undefined, undefined], "nothing on the screen: what its row says");
    // The dialog comes up with its card out: the card is the news, and Claw would count a wait told while it lasts as told for good.
    st.screen = DIALOG;
    st.card = true;
    pass(6_000);
    await shown();   // (the dialog is seen)
    pass(11_000);
    assert.deepEqual(says(await shown()), ["live", "working", undefined, undefined], "a card waits on the phone for it: not a wait");
    // Its card ends (the hour is up, or its hook was stopped) and the dialog is still there.
    st.card = false;
    assert.deepEqual(says(await shown()), ["live", "waiting", "permission prompt", "Bash command · from the general-purpose agent: rm -rf …/build"]);
    // It is answered at the terminal.
    st.screen = NONE;
    pass(6_000);
    assert.deepEqual(says(await shown()), ["live", "working", undefined, undefined], "gone: the report is what it was");
    await stop(term);
  });

  test("a question that has just come up, or one answered within seconds, is not reported", async () => {
    const dir = configDir();
    const term = tmuxTerminal(dir, "idle");
    const { st, shown, pass } = rig(dir);
    await shown();
    st.screen = DIALOG;
    pass(6_000);
    assert.equal((await shown()).activity, "idle", "seen for the first time");
    pass(6_000);
    assert.equal((await shown()).activity, "idle", "6 seconds");
    st.screen = NONE;
    pass(6_000);
    assert.equal((await shown()).activity, "idle", "answered at the terminal before the wait counted");
    // Another question after it starts the time again.
    st.screen = DIALOG;
    pass(6_000);
    assert.equal((await shown()).activity, "idle");
    pass(11_000);
    assert.equal((await shown()).activity, "waiting");
    await stop(term);
  });

  test("a registry row that already says it waits is its own word: the screen is not read for it", async () => {
    const dir = configDir();
    const term = tmuxTerminal(dir, "waiting");
    const { st, shown, pass } = rig(dir);
    st.screen = DIALOG;
    pass(60_000);
    const r = await shown();
    assert.deepEqual([r.activity, r.waiting_on], ["waiting", undefined], "Claude Code's own word, not the screen's summary");
    assert.equal(st.reads, 0);
    await stop(term);
  });

  test("the panes are read at most every few seconds, however often the phone is told, and not at all when typing into terminals is off", async () => {
    const dir = configDir();
    const term = tmuxTerminal(dir, "busy");
    const { st, shown, pass, s } = rig(dir);
    st.screen = DIALOG;
    for (let n = 0; n < 5; n++) await shown();
    assert.equal(st.reads, 1, "five reports within a moment: one read");
    pass(5_000);
    await shown();
    assert.equal(st.reads, 2);
    await Promise.all([shown(), shown(), s.poll()]);
    assert.equal(st.reads, 2, "overlapping looks share the read");
    // `terminal_input = false` for the agent: its panes are left alone.
    const off = parseConfig(`
[[agents]]
id = "a"
preset = "claude-attach"
roots = [${JSON.stringify(os.tmpdir())}]
terminal_input = false
[agents.env]
CLAUDE_CONFIG_DIR = ${JSON.stringify(dir)}
`);
    assert.equal(off.agents[0]!.attach!.tmux, null);
    let looked = 0;
    const quiet = new AttachSupport(off.agents[0]!, {
      registry: new ChildRegistry(path.join(tmpdir(), "children.json")), audit: memoryAudit(), log: silentLogger, logDir: tmpdir(), version: "test",
      env: process.env, catalogMs: 60_000, cliTimeoutMs: 1500, recentWriteMs: 10_000, attachedRefs: () => new Set(),
      screenLook: async () => { looked++; return DIALOG; },
    });
    const any = quiet as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = [{ ref: REF, title: "the terminal", cwd: os.tmpdir(), updatedAt: Date.now() }];
    any.waitedOnce = true;
    any.listedAt = Date.now();
    await quiet.resumable(20_000);
    assert.equal(looked, 0);
    await stop(term);
  });

  test("the poll asks for a report when the question has stood long enough, when its card ended, and when it is gone; and for none in between", async () => {
    const dir = configDir();
    const term = tmuxTerminal(dir, "busy");
    const { st, s, shown, pass } = rig(dir);
    await shown();
    assert.equal(await s.poll(), false, "nothing on the screen");
    st.screen = DIALOG;
    st.card = true;
    pass(6_000);
    assert.equal(await s.poll(), false, "just seen");
    pass(11_000);
    assert.equal(await s.poll(), false, "a card is out for it");
    st.card = false;
    assert.equal(await s.poll(), true, "its card ended: the conversation waits");
    assert.equal((await shown()).activity, "waiting");
    for (let n = 0; n < 3; n++) { pass(6_000); assert.equal(await s.poll(), false, `told once (${n})`); }
    st.screen = NONE;
    pass(6_000);
    assert.equal(await s.poll(), true, "gone");
    assert.equal((await shown()).activity, "working");
    pass(6_000);
    assert.equal(await s.poll(), false);
    await stop(term);
  });

  test("a screen that cannot be read changes nothing for a minute, and is then no wait", async () => {
    const dir = configDir();
    const term = tmuxTerminal(dir, "busy");
    const { st, shown, pass } = rig(dir);
    st.screen = DIALOG;
    await shown();
    pass(11_000);
    assert.equal((await shown()).activity, "waiting");
    st.screen = UNREADABLE;
    pass(30_000);
    assert.equal((await shown()).activity, "waiting", "tmux did not answer: what was seen stands");
    pass(40_000);
    assert.equal((await shown()).activity, "working", "nothing known of it for over a minute");
    await stop(term);
  });

  test("a process whose registry row cannot be read, proven to hold the conversation by its task folder and its screen: the wait is reported for it too", async () => {
    const dir = configDir();
    const work = fs.realpathSync(tmpdir("cc-blind-"));
    const project = work.replace(/[^A-Za-z0-9]/g, "-");
    const tasks = path.join(tmpdir("cc-tmp-"), `claude-${process.getuid!()}`, project, REF, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const blind = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); setInterval(() => {}, 1000)", tasks], {
      stdio: "ignore", cwd: work, argv0: "claude", env: { ...process.env, TMUX: "/tmp/claw-test-tmux.sock,1,0", TMUX_PANE: "%4" },
    });
    children.push(blind);
    await new Promise((r) => setTimeout(r, 300));
    emptyRow(dir, blind.pid!);
    const transcripts = path.join(dir, "projects", project);
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, `${REF}.jsonl`), `${JSON.stringify({ type: "user", sessionId: REF, entrypoint: "cli" })}\n${JSON.stringify({ type: "custom-title", customTitle: "autopilot", sessionId: REF })}\n`);
    let reads = 0;
    let screen: PaneLook = DIALOG;
    let now = Date.now();
    const s = support(dir, { now: () => now, screenName: async () => "autopilot", cardOut: () => false, screenLook: async () => { reads++; return screen; } });
    const any = s as unknown as { listed: unknown[]; waitedOnce: boolean; listedAt: number };
    any.listed = [{ ref: REF, title: "autopilot", cwd: work, updatedAt: Date.now() }];
    any.waitedOnce = true;
    any.listedAt = Date.now();
    const shown = async () => (await s.resumable(20_000))[0]!;
    const first = await shown();
    assert.deepEqual([first.state, first.activity, first.input], ["live", undefined, "terminal"], "what the phone saw of it: live, typed into, saying nothing of what it does");
    now += 11_000;
    const later = await shown();
    assert.deepEqual([later.state, later.activity, later.waiting_for, later.waiting_on, later.input], ["live", "waiting", "permission prompt", DIALOG.kind === "dialog" ? DIALOG.summary : null, "terminal"]);
    assert.ok(reads >= 1);
    screen = NONE;
    now += 6_000;
    assert.equal((await shown()).activity, undefined, "gone");
    await stop(blind);
  });
});
