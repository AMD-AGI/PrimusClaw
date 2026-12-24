// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A real tmux server of the test's own, a stand-in for Claude Code's interface in its pane, for the tests that type into a terminal. They
 * are several files because node runs files side by side and the tests of one file one after another.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localPidDomain } from "../../src/attach.js";
import { processStart } from "../../src/children.js";
import { Harness, onCleanup, onExitSync, tmpdir } from "./harness.js";

export const REF = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const FAKE_TERMINAL = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-terminal.mjs");
export const RULE = "─".repeat(40);

// ---- a real tmux server of the test's own -------------------------------------------------------------------

let hasTmux = false;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); hasTmux = true; } catch { /* not installed */ }
// In CI a missing tmux is a failure, not a skip: these are the only tests that type into a real terminal.
const needTmux = process.env.CI === "true";
/** Why the tests that type into a real terminal are skipped; false: they run. */
export const NO_TMUX = !hasTmux && !needTmux ? "tmux is not installed" : false;

const servers: string[] = [];
export const hs: Harness[] = [];
// Before the temporary directories go (onCleanup runs ahead of their removal): a server whose socket was removed first can no longer
// be told to stop, and its pane's stand-in outlived the run.
onCleanup(async () => {
  for (const h of hs) { try { await h.close(); } catch { /* the servers below still go */ } }
  // Only the servers this test file started, by their own sockets.
  killServers();
});
// And when the file ends without its hooks (a crash, or an interrupted run whose cleanup ran out of time).
onExitSync(killServers);
function killServers(): void {
  for (const s of servers.splice(0)) { try { execFileSync("tmux", ["-S", s, "kill-server"], { stdio: "ignore", timeout: 5_000 }); } catch { /* gone */ } }
}

/** A tmux server on a socket of its own, with the stand-in interface in its one pane, working in `work`. */
export function terminal(work: string, claudeDir: string, workMs = 300, extraEnv: Record<string, string> = {}, asClaude = false): {
  socket: string; pid: number; row: string; transcript: string; tmux: (...a: string[]) => string; setMode: (m: string) => void;
} {
  const dir = tmpdir("cc-tmux-");
  const socket = path.join(dir, "sock");
  const modeFile = path.join(dir, "mode");
  fs.writeFileSync(modeFile, "default");
  servers.push(socket);
  const transcript = path.join(claudeDir, "projects", work.replace(/[^A-Za-z0-9]/g, "-"), `${REF}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: REF, message: { role: "user", content: "earlier" } })}\n`);
  const row = path.join(claudeDir, "sessions", "pending.json");
  fs.mkdirSync(path.dirname(row), { recursive: true });
  const tmux = (...a: string[]) => execFileSync("tmux", ["-S", socket, ...a], { encoding: "utf8" });
  // The pane's own environment is what the connector reads: the test's own TMUX (if any) is not passed on.
  const env = { ...process.env, FAKE_TRANSCRIPT: transcript, FAKE_ROW: row, FAKE_SESSION: REF, FAKE_WORK_MS: String(workMs), FAKE_MODE_FILE: modeFile, ...extraEnv } as Record<string, string>;
  delete env.TMUX; delete env.TMUX_PANE;
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-x", "120", "-y", "30", "-c", work,
    // (`asClaude`: its arguments name the program `claude`, as a process the connector looks at for an unreadable row must)
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_TERMINAL)}${asClaude ? " claude" : ""}`], { env });
  const pid = Number(tmux("display-message", "-p", "-t", "%0", "#{pane_pid}").trim());
  // The registry row Claude Code keeps for its process, named by its pid, which the stand-in updates.
  const named = path.join(claudeDir, "sessions", `${pid}.json`);
  fs.writeFileSync(named, JSON.stringify({ pid, sessionId: REF, status: extraEnv.FAKE_IDLE_STATUS ?? "idle", kind: "interactive", cwd: work, procStart: processStart(pid), pidDomain: localPidDomain(), version: extraEnv.FAKE_VERSION ?? "2.1.321" }));
  fs.symlinkSync(named, row);
  return { socket, pid, row: named, transcript, tmux, setMode: (m) => fs.writeFileSync(modeFile, m) };
}

export const until = async <T>(what: string, f: () => T | undefined | false, ms = 15_000): Promise<T> => {
  const by = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > by) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
/** The messages Claude Code queued (submitted while a turn ran), as its transcript says. */
export const queuedIn = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((d) => d.type === "queue-operation" && d.operation === "enqueue").map((d) => d.content);
export const typed = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((d) => d.type === "user" && (d.promptSource === "typed" || d.promptSource === "queued")).map((d) => d.message.content);
