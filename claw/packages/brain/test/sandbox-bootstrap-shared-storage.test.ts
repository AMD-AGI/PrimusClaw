// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The shared_storage source runs the Hands binary from CLAW_DEPLOY_ROOT, and
// that mount can be written by more than Brain: on an NFS export without root
// squash, any sandbox on it can replace the file, and the replacement would
// start in every sandbox -- including the ones that hold credentials. These pin
// the rule that closes that: the source runs a sandbox-local COPY, and only
// after the copy hashes to the sha256 of the binary this Brain carries. The
// shared path itself is never executed, so nothing can swap it between the check
// and the start; a file that does not match (a replaced one, or a stale one left
// by an older release) fails the source and the search falls through to the next.
//
// CLAW_DEPLOY_ROOT is read once, when config.ts loads, so it is set before the
// modules under test are imported (dynamically, for that reason). Each test
// file has its own process, so nothing else sees it.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpDir } from "../../utils/test/tmp-dirs.js";

process.env.CLAW_DEPLOY_ROOT = "/mnt/shared-test";
process.env.POD_NAMESPACE = "claw-test";
process.env.BRAIN_HTTP_URL = "http://brain.test:8100";

const {
  bootstrapHandsInSandbox, handsBinarySources, handsBaseEnv, sharedStorageStartCmd,
  HANDS_DOWNLOADED_BINARY, HANDS_IN_IMAGE_BINARY, HANDS_SHARED_COPY_BINARY, HANDS_STATE_DIR,
} = await import("../src/sandbox/bootstrap.js");
const { primeBundledHandsSha256, bundledHandsSha256 } = await import("../src/sandbox/hands-digest.js");
const { stopStaleHandsCmd } = await import("../src/sandbox/hands-restart.js");
const { LOCAL_MODE_HANDS_BINARY } = await import("../src/config.js");
type SandboxExecFn = import("../src/sandbox/bootstrap.js").SandboxExecFn;

const SESSION = "sess-shared";
const PORT = "9100";
const TOKEN = "tok-shared";
const SHARED = LOCAL_MODE_HANDS_BINARY;

const ok = { exitCode: 0, stdout: "started_pid=42", stderr: "" };
const fail = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

function recorder(replies: Array<{ exitCode: number; stdout: string; stderr: string }>) {
  const cmds: string[] = [];
  const exec: SandboxExecFn = async (cmd) => {
    cmds.push(cmd);
    return replies[cmds.length - 1] ?? ok;
  };
  return { cmds, exec };
}

/** The start attempts, without the mkdir that opens the run. */
const attempts = (cmds: string[]): string[] => cmds.slice(1).filter((c) => !c.startsWith("rm -f "));

/** A Brain whose own Hands binary hashes to `content`'s digest. */
async function brainCarrying(content: string): Promise<string> {
  const f = path.join(tmpDir("brain-hands-"), "hands-binary");
  await writeFile(f, content);
  const digest = await primeBundledHandsSha256(f);
  assert.equal(digest, sha256(content), "precondition: the digest is the file's sha256");
  return digest!;
}

// --- Brain's digest ---------------------------------------------------------

test("Brain's digest is the sha256 of its own bundled Hands binary", async () => {
  const digest = await brainCarrying("brain-bundled-bytes");
  assert.equal(bundledHandsSha256(), digest);
  assert.match(digest, /^[0-9a-f]{64}$/);
});

test("a Brain that cannot hash its binary has no digest, and drops a stale one", async () => {
  await brainCarrying("first");
  const missing = path.join(tmpDir("brain-hands-missing-"), "hands-binary");
  assert.equal(await primeBundledHandsSha256(missing), undefined);
  assert.equal(bundledHandsSha256(), undefined,
    "an earlier success must not outlive a failure: it would vouch for a file this Brain no longer has");
});

// --- Which sources are offered ---------------------------------------------

test("with no digest the shared_storage source is not offered", async () => {
  await primeBundledHandsSha256(path.join(tmpDir("brain-hands-missing-"), "hands-binary"));
  const names = handsBinarySources(handsBaseEnv(SESSION, PORT)).map((s) => s.name);
  assert.deepEqual(names, ["in_image", "brain_http"],
    "a source that cannot be verified must not be attempted at all");
});

test("with a digest the shared_storage source sits between the image and the download", async () => {
  await brainCarrying("brain-bundled-bytes");
  const names = handsBinarySources(handsBaseEnv(SESSION, PORT)).map((s) => s.name);
  assert.deepEqual(names, ["in_image", "shared_storage", "brain_http"]);
});

// --- What the sandbox is told to run ----------------------------------------

test("the sandbox copies the shared file, verifies the copy, and runs only the copy", async () => {
  const digest = await brainCarrying("brain-bundled-bytes");
  const r = recorder([ok, fail("no usable hands-binary"), ok]);
  await bootstrapHandsInSandbox(r.exec, SESSION, PORT, TOKEN);

  const shared = attempts(r.cmds)[1]!;
  assert.ok(shared.includes(digest), "the expected digest is Brain's, not read from the shared mount");

  // The shared path may be named only to test for it and to copy from it.
  assert.equal(shared.split(SHARED).length - 1, 2, `unexpected mentions of ${SHARED}:\n${shared}`);
  assert.ok(shared.includes(`test -f ${SHARED} `));
  assert.ok(shared.includes(`cp ${SHARED} ${HANDS_SHARED_COPY_BINARY}`));
  assert.ok(shared.includes(`setsid ${HANDS_SHARED_COPY_BINARY} `),
    "what starts is the sandbox-local copy");
  assert.ok(!shared.includes(`setsid ${SHARED}`), "the shared path is never what gets executed");

  // Check, then start: a start that came first would run the bytes it is checking.
  assert.ok(shared.indexOf("sha256sum") < shared.indexOf("setsid"));
  assert.ok(shared.indexOf(digest) < shared.indexOf("setsid"));
  // And nothing in any other command names the shared file either.
  for (const cmd of r.cmds.filter((c) => c !== shared)) {
    assert.ok(!cmd.includes(SHARED), `only the shared source may name the shared path:\n${cmd}`);
  }
});

test("a copy that does not match falls through to the download", async () => {
  await brainCarrying("brain-bundled-bytes");
  const r = recorder([
    ok,
    fail("no usable hands-binary at /app/hands-binary"),
    fail("shared hands-binary sha256 deadbeef does not match this Brain's"),
    ok,
  ]);
  await bootstrapHandsInSandbox(r.exec, SESSION, PORT, TOKEN);

  const tried = attempts(r.cmds);
  assert.equal(tried.length, 3, "in_image, shared_storage, then brain_http");
  assert.match(tried[2]!, /\/internal\/assets\/hands-binary/);
});

test("with no digest the shared file is never touched, and the download comes straight after the image", async () => {
  await primeBundledHandsSha256(path.join(tmpDir("brain-hands-missing-"), "hands-binary"));
  const r = recorder([ok, fail("no usable hands-binary at /app/hands-binary"), ok]);
  await bootstrapHandsInSandbox(r.exec, SESSION, PORT, TOKEN);

  assert.equal(attempts(r.cmds).length, 2);
  assert.match(attempts(r.cmds)[1]!, /\/internal\/assets\/hands-binary/);
  for (const cmd of r.cmds) assert.ok(!cmd.includes(SHARED), `the shared path must not appear:\n${cmd}`);
});

test("a digest that is not 64 hex characters is refused before it reaches a shell", () => {
  for (const bad of ["", "abc", `${"a".repeat(63)};`, "A".repeat(64), `${"a".repeat(64)} `]) {
    assert.throws(() => sharedStorageStartCmd("ENV=1", bad), /sha256/, JSON.stringify(bad));
  }
});

// --- The generated command, run by a real shell ----------------------------------

const SHELLS = ["/bin/sh", "/bin/bash"].filter((s) => existsSync(s));

/** A PATH holding only the tools the command needs, so one can be left out. */
async function toolPath(names: string[]): Promise<string> {
  const dir = tmpDir("tools-");
  for (const name of names) {
    for (const d of (process.env.PATH ?? "").split(":")) {
      const found = path.join(d, name);
      if (d && existsSync(found)) { await symlink(found, path.join(dir, name)); break; }
    }
  }
  return dir;
}
const BASE_TOOLS = ["cp", "rm", "chmod", "mkdir", "sleep", "setsid", "cat", "timeout", "test"];

interface Fixture { src: string; copy: string; ranFrom: string; pidFile: string; log: string; digest: string }

/** What a binary that stays up does; `@@` is where it records where it ran from. */
const STAYS_UP = "#!/bin/sh\n@@\nexec sleep 60\n";

/** A shared mount holding STAYS_UP, and the sha256 of exactly those bytes. */
async function fixture(mode = 0o644): Promise<Fixture> {
  const dir = tmpDir("shared-source-");
  await mkdir(path.join(dir, "mnt"), { recursive: true });
  const src = path.join(dir, "mnt", "hands-binary");
  // In a directory of its own, as the production copy is in the state directory.
  const copy = path.join(dir, "state", "hands-binary");
  const ranFrom = path.join(dir, "ran-from");
  const pidFile = path.join(dir, "pid");
  const log = path.join(dir, "state", "hands.log");
  const bytes = STAYS_UP.replace("@@", `echo "$0" > ${ranFrom}; echo $$ > ${pidFile}`);
  await writeFile(src, bytes);
  await chmod(src, mode);
  return { src, copy, ranFrom, pidFile, log, digest: sha256(bytes) };
}

const cmdFor = (f: Fixture, digest: string, src: string = f.src, mountTimeoutSec?: number): string =>
  sharedStorageStartCmd("ENV=1", digest, undefined, src, f.copy, f.log, mountTimeoutSec);

/** A tool dir where `hang` is a stand-in that never returns, as a tool touching a dead mount does. */
async function toolPathWithHang(hang: "test" | "cp"): Promise<string> {
  const dir = await toolPath([...BASE_TOOLS.filter((t) => t !== hang), "sha256sum"]);
  await writeFile(path.join(dir, hang), "#!/bin/sh\nexec sleep 60\n");
  await chmod(path.join(dir, hang), 0o755);
  return dir;
}

/** Run a shell snippet from a file under `shell`'s own interpreter line: the snippet is not a process argument. */
async function run(shell: string, cmd: string, toolDir: string): Promise<{ code: number; stderr: string }> {
  const script = path.join(tmpDir("shared-source-script-"), "snippet.sh");
  await writeFile(script, `#!${shell}\n${cmd}\n`);
  await chmod(script, 0o755);
  return new Promise((resolve) => {
    // HOME is empty so bash, which reads ~/.bashrc when its stdin is a socket, runs nothing of the host's.
    execFile(script, [], { env: { PATH: toolDir, HOME: toolDir } }, (err, _out, stderr) => {
      resolve({ code: err ? Number(err.code ?? -1) : 0, stderr });
    });
  });
}

async function killStarted(pidFile: string): Promise<void> {
  if (!existsSync(pidFile)) return;
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  if (Number.isFinite(pid) && pid > 0) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

for (const shell of SHELLS) {
  test(`a matching copy is what runs, and the shared file is only read (${shell})`, async () => {
    const f = await fixture();
    try {
      const { code, stderr } = await run(shell, cmdFor(f, f.digest), await toolPath([...BASE_TOOLS, "sha256sum"]));
      assert.equal(code, 0, stderr);
      assert.equal((await readFile(f.ranFrom, "utf8")).trim(), f.copy,
        "the process started is the copy, not the file on the shared mount");
      assert.equal(await readFile(f.copy, "utf8"), await readFile(f.src, "utf8"));
      // Nobody but the owner can write the copy, or the directory it sits in, between the check and the start.
      assert.equal((await stat(f.copy)).mode & 0o777, 0o700);
      assert.equal((await stat(path.dirname(f.copy))).mode & 0o777, 0o700);
    } finally {
      await killStarted(f.pidFile);
    }
  });

  test(`a link left at the copy's path is replaced, not written through (${shell})`, async () => {
    const f = await fixture();
    const victim = path.join(tmpDir("victim-"), "victim");
    await writeFile(victim, "keep");
    await mkdir(path.dirname(f.copy), { recursive: true });
    await symlink(victim, f.copy);
    try {
      const { code, stderr } = await run(shell, cmdFor(f, f.digest), await toolPath([...BASE_TOOLS, "sha256sum"]));
      assert.equal(code, 0, stderr);
      assert.equal(await readFile(victim, "utf8"), "keep", "cp must not follow the old link");
      assert.ok(!(await lstat(f.copy)).isSymbolicLink(), "what runs is a regular file the command made");
    } finally {
      await killStarted(f.pidFile);
    }
  });

  test(`a file that is not executable on the mount still starts, as a copy (${shell})`, async () => {
    const f = await fixture(0o600);
    try {
      const { code, stderr } = await run(shell, cmdFor(f, f.digest), await toolPath([...BASE_TOOLS, "sha256sum"]));
      assert.equal(code, 0, stderr);
    } finally {
      await killStarted(f.pidFile);
    }
  });

  test(`a replaced or stale file fails the source and is never started (${shell})`, async () => {
    // Brain expects the digest of the binary it carries; the mount holds other bytes.
    const f = await fixture();
    try {
      const { code, stderr } = await run(
        shell, cmdFor(f, sha256("the binary this Brain carries")), await toolPath([...BASE_TOOLS, "sha256sum"]),
      );
      assert.notEqual(code, 0, "a non-zero exit is what lets the next source run");
      assert.match(stderr, /does not match/);
      assert.ok(!existsSync(f.ranFrom), "the unverified bytes must never have executed");
      assert.ok(!existsSync(f.copy), "and must not be left in the sandbox for a later source to find");
    } finally {
      await killStarted(f.pidFile);
    }
  });

  test(`a sandbox without sha256sum cannot verify, so the source fails (${shell})`, async () => {
    const f = await fixture();
    try {
      const { code, stderr } = await run(shell, cmdFor(f, f.digest), await toolPath(BASE_TOOLS));
      assert.notEqual(code, 0);
      assert.match(stderr, /sha256sum/);
      assert.ok(!existsSync(f.ranFrom), "no tool to check with means nothing runs");
      assert.ok(!existsSync(f.copy));
    } finally {
      await killStarted(f.pidFile);
    }
  });

  for (const hang of ["test", "cp"] as const) {
    test(`a mount that stops answering at \`${hang}\` costs the source its bound, not the exec budget (${shell})`, async (t) => {
      const f = await fixture();
      const tools = await toolPathWithHang(hang);
      if (!existsSync(path.join(tools, "timeout"))) { t.skip("no timeout(1) on this host"); return; }
      const started = Date.now();
      const { code, stderr } = await run(shell, cmdFor(f, f.digest, f.src, 1), tools);
      assert.notEqual(code, 0, "a non-zero exit is what lets the next source run");
      const took = Date.now() - started;
      assert.ok(took >= 900, `the bound is what ended it, not an early failure: ${took}ms`);
      assert.ok(took < 20_000, `the stand-in sleeps 60s; the source took ${took}ms`);
      assert.match(stderr, /did not (answer|finish) in time|failed or did not finish/);
      assert.ok(!existsSync(f.ranFrom), "nothing ran");
      assert.ok(!existsSync(f.copy), "and no partial copy is left behind");
    });
  }

  test(`a missing shared file fails the source (${shell})`, async () => {
    const f = await fixture();
    const { code, stderr } = await run(
      shell, cmdFor(f, f.digest, `${f.src}.absent`), await toolPath([...BASE_TOOLS, "sha256sum"]),
    );
    assert.notEqual(code, 0);
    assert.match(stderr, /not found/);
  });
}

// --- Restart and identification stay correct for the copy ----------------------

test("the copy sits where EnvD and the restart scanner look for Hands", () => {
  // EnvD tells Hands from user work by the basename of argv[0] -- `hands-binary` or
  // `.hands-binary` (sandbox/pkg/envd handsBasename). A copy named anything else
  // would be counted as user work and hold its sandbox open past every idle window.
  assert.equal(path.basename(HANDS_SHARED_COPY_BINARY), "hands-binary");

  // Private, like the rest of what Hands keeps there: the state directory is 0700.
  assert.equal(path.dirname(HANDS_SHARED_COPY_BINARY), HANDS_STATE_DIR);

  // The restart scanner kills a wedged Hands by argv[0] before starting a new one; the
  // copy's path is on that list, and so are the in-image, download and shared paths, the
  // last for a sandbox an earlier Brain started straight from the mount.
  const scan = stopStaleHandsCmd();
  const spelled = (p: string): string => p.replaceAll("hands-binary", "hands-'bin'ary");
  for (const p of [HANDS_IN_IMAGE_BINARY, HANDS_DOWNLOADED_BINARY, HANDS_SHARED_COPY_BINARY, SHARED]) {
    assert.ok(scan.includes(`'${spelled(p)}'`), `the scanner must match ${p}`);
  }
});
