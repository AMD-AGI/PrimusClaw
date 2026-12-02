// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A code-change attempt in its sandbox, run for real: the commands
 * `prepareCodeChange` and `collectCodeChange` send are executed by bash
 * against the git on this machine, on a clone of a local bare repository. The
 * store is a map, and the copies between it and the sandbox are file copies.
 *
 *   K1 the tree is put at the attempt's commit, detached and clean; the input files are placed
 *   K2 a commit the remote does not have: the base is unavailable, nothing else is set up
 *   K3 an input whose bytes are not the ones named: the inputs failed
 *   K4 no sandbox: recorded as unavailable without a command
 *   P1 the patch covers edits, new files, deletions and the agent's own commits, applies to the commit,
 *      and leaves the agent's index alone; the result and the verification files are copied
 *   P2 a review that changes nothing: an empty patch, collected
 *   P3 the output directory replaced by a link: no result or verification file taken, and said so
 *   P4 an attempt that was not set up collects nothing
 *   K5 a run delivered again keeps the agent's work, committed or not, and its result; a lost input is put back
 *   P5 the patch has a/ and b/ prefixes whatever the repository's diff settings
 *   X1 the store directory belongs to Brain and the API: never synced from the sandbox, pruned or restored
 *   G1 patchPaths against git apply: every path applying a patch changes is listed, or the patch is refused
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODE_CHANGE_STORE_DIR, parseCodeChangeSpec, patchPaths, type CodeChangeTurn } from "@claw/protocol";
import {
  collectCodeChange, prepareCodeChange, renderCodeChangeBlock,
  type CodeChangeContext, type CodeChangeHands, type CodeChangePorts,
} from "../src/workspace/code-change.js";
import { WORKSPACE_EXCLUDES } from "../src/workspace/excludes.js";
import { isPruneExempt, isRestoreSkipped } from "../src/workspace/s3-uploader.js";

const PREFIX = "users/u1/sessions/s1/";
let world: string;
let remote: string;
let first: string;
let second: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: env(), stdio: ["ignore", "pipe", "ignore"] }).trim();

function env(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "", HOME: path.join(world, "home"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(world, "home", ".gitconfig"),
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
}

before(() => {
  world = fs.mkdtempSync(path.join(os.tmpdir(), "claw-code-change-"));
  fs.mkdirSync(path.join(world, "home"));
  fs.writeFileSync(path.join(world, "home", ".gitconfig"), "");
  remote = path.join(world, "remote.git");
  git(world, "init", "--bare", "-b", "main", remote);
  const seed = path.join(world, "seed");
  git(world, "clone", "-q", remote, seed);
  fs.mkdirSync(path.join(seed, "src"));
  fs.writeFileSync(path.join(seed, "src", "range.ts"), "export const n = 1;\n");
  fs.writeFileSync(path.join(seed, "README.md"), "# example\n");
  fs.writeFileSync(path.join(seed, "old.txt"), "old\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "first");
  first = git(seed, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(seed, "README.md"), "# example, later\n");
  git(seed, "commit", "-q", "-am", "second");
  second = git(seed, "rev-parse", "HEAD");
  git(seed, "push", "-q", "origin", "HEAD:main");
});

after(() => { fs.rmSync(world, { recursive: true, force: true }); });

interface Box { root: string; tmp: string; dir: string; hands: CodeChangeHands; calls: string[] }

/** A sandbox holding a clone at the remote's head, as the repository binding leaves it. */
function box(label: string): Box {
  const base = fs.mkdtempSync(path.join(world, `${label}-`));
  const root = path.join(base, "workspace");
  const tmp = path.join(base, "tmp");
  fs.mkdirSync(root);
  fs.mkdirSync(tmp);
  const dir = path.join(root, "example-repo");
  git(root, "clone", "-q", remote, dir);
  const calls: string[] = [];
  return {
    root, tmp, dir, calls,
    hands: {
      async callToolFull(name, args) {
        assert.equal(name, "bash");
        calls.push(String(args.command));
        const r = spawnSync("bash", ["-c", String(args.command)], { encoding: "utf8", env: env() });
        const ok = r.status === 0;
        return { isError: !ok, text: ok ? r.stdout : `exit ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}` };
      },
    },
  };
}

/** The store as a map; copying to and from the sandbox is copying files. */
function store(): { objects: Map<string, Buffer>; ports: CodeChangePorts } {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    ports: {
      async download(_h, files) {
        for (const f of files) {
          const b = objects.get(f.key);
          if (!b) return `no object ${f.key}`;
          fs.writeFileSync(f.localPath, b);
        }
        return null;
      },
      async upload(_h, files) {
        for (const f of files) objects.set(f.key, fs.readFileSync(f.localPath));
        return null;
      },
      async writeObject(key, body) { objects.set(key, Buffer.from(body)); },
      async readObject(key) { return objects.get(key)?.toString("utf8") ?? null; },
    },
  };
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function turnOf(over: Record<string, unknown> = {}): CodeChangeTurn {
  const notes = Buffer.from("# notes\n");
  const r = parseCodeChangeSpec({
    change_id: "change-1",
    repo: { url: "https://git.example.invalid/example-org/example-repo", commit: first },
    brief: "Change src/range.ts.",
    inputs: [{ path: "brief/notes.md", content_base64: notes.toString("base64"), sha256: sha(notes) }],
    allowed_paths: ["src/"],
    limits: { max_runtime_sec: 600 },
    ...over,
  });
  assert.ok(r.ok, r.ok ? "" : r.error);
  return { change_id: "change-1", attempt: 1, spec_digest: r.spec_digest, spec: r.spec };
}

function ctxOf(b: Box, ports: CodeChangePorts): CodeChangeContext {
  return { sessionPrefix: PREFIX, dir: b.dir, root: b.root, tmp: b.tmp, ports };
}

const setupOf = (objects: Map<string, Buffer>) => JSON.parse(objects.get(`${PREFIX}.code-changes/setup.json`)!.toString("utf8"));

test("K1 the tree is put at the attempt's commit, detached and clean, and the input files are placed", async () => {
  const b = box("k1");
  const s = store();
  s.objects.set(`${PREFIX}.code-changes/in/brief/notes.md`, Buffer.from("# notes\n"));
  assert.equal(git(b.dir, "rev-parse", "HEAD"), second);
  const state = await prepareCodeChange(b.hands, turnOf(), ctxOf(b, s.ports));
  assert.deepEqual(state.setup, { version: 1, base: "checked_out", inputs: "placed", collected: false, detail: "" });
  assert.deepEqual(setupOf(s.objects), state.setup);
  assert.equal(git(b.dir, "rev-parse", "HEAD"), first);
  assert.equal(git(b.dir, "status", "--porcelain"), "");
  assert.equal(spawnSync("git", ["-C", b.dir, "symbolic-ref", "-q", "HEAD"], { env: env() }).status, 1, "detached");
  assert.equal(fs.readFileSync(path.join(b.root, ".code-change/in/brief/notes.md"), "utf8"), "# notes\n");
  assert.ok(fs.statSync(path.join(b.root, ".code-change/out/verification")).isDirectory());
  const block = renderCodeChangeBlock(turnOf(), state, b.dir);
  assert.match(block, new RegExp(`is at commit ${first} \\(detached HEAD\\)`));
  assert.match(block, /You may change only these paths .*: src\/\./);
});

test("K2 a commit the remote does not have: the base is unavailable and nothing else is set up", async () => {
  const b = box("k2");
  const s = store();
  const missing = "f".repeat(40);
  const state = await prepareCodeChange(b.hands, turnOf({ repo: { url: "https://git.example.invalid/example-org/example-repo", commit: missing } }), ctxOf(b, s.ports));
  assert.equal(state.setup.base, "unavailable");
  assert.equal(state.setup.inputs, "not_reached");
  assert.match(state.setup.detail, new RegExp(`^commit ${missing} could not be checked out \\(fetch_failed\\)$`));
  assert.equal(git(b.dir, "rev-parse", "HEAD"), second, "the tree is left where it was");
  assert.equal(fs.existsSync(path.join(b.root, ".code-change")), false);
  assert.match(renderCodeChangeBlock(turnOf(), state, b.dir), /setting it up failed: commit f{40} could not be checked out/);
});

test("K3 an input whose stored bytes are not the ones the spec names: the inputs failed", async () => {
  const b = box("k3");
  const s = store();
  s.objects.set(`${PREFIX}.code-changes/in/brief/notes.md`, Buffer.from("# other notes\n"));
  const state = await prepareCodeChange(b.hands, turnOf(), ctxOf(b, s.ports));
  assert.equal(state.setup.base, "checked_out");
  assert.equal(state.setup.inputs, "failed");
  assert.equal(state.setup.detail, "input brief/notes.md does not match its digest");
  assert.deepEqual(setupOf(s.objects), state.setup);
});

test("K4 no sandbox: recorded as unavailable, and no command is sent", async () => {
  const s = store();
  const state = await prepareCodeChange(null, turnOf(), { sessionPrefix: PREFIX, dir: "/workspace/example-repo", ports: s.ports });
  assert.deepEqual(setupOf(s.objects), {
    version: 1, base: "unavailable", inputs: "not_reached", collected: false,
    detail: "the repository could not be set up in the sandbox",
  });
  assert.equal(state.setup.base, "unavailable");
});

test("P1 the patch covers edits, new and deleted files and the agent's commits, and leaves its index alone", async () => {
  const b = box("p1");
  const s = store();
  s.objects.set(`${PREFIX}.code-changes/in/brief/notes.md`, Buffer.from("# notes\n"));
  const turn = turnOf();
  const state = await prepareCodeChange(b.hands, turn, ctxOf(b, s.ports));
  fs.writeFileSync(path.join(b.dir, "src", "range.ts"), "export const n = 2;\n");
  git(b.dir, "commit", "-q", "-am", "agent commit");
  fs.writeFileSync(path.join(b.dir, "src", "new file.ts"), "export {};\n");
  fs.rmSync(path.join(b.dir, "old.txt"));
  fs.writeFileSync(path.join(b.dir, "README.md"), "# staged\n");
  git(b.dir, "add", "README.md");
  const indexBefore = git(b.dir, "diff", "--cached", "--name-only");
  fs.writeFileSync(path.join(state.outputDir, "result.json"), "{\"ok\":true}\n");
  fs.mkdirSync(path.join(state.outputDir, "verification", "logs"));
  fs.writeFileSync(path.join(state.outputDir, "verification", "logs", "test.log"), "pass\n");

  const setup = await collectCodeChange(b.hands, turn, state, ctxOf(b, s.ports));
  assert.deepEqual(setup, { version: 1, base: "checked_out", inputs: "placed", collected: true, detail: "" });
  assert.deepEqual(setupOf(s.objects), setup);
  const patch = s.objects.get(`${PREFIX}.code-changes/out/patch.diff`)!.toString("utf8");
  const paths = patchPaths(patch);
  assert.ok(paths.ok);
  assert.deepEqual([...paths.paths].sort(), ["README.md", "old.txt", "src/new file.ts", "src/range.ts"]);
  assert.equal(s.objects.get(`${PREFIX}.code-changes/out/result.json`)!.toString("utf8"), "{\"ok\":true}\n");
  assert.equal(s.objects.get(`${PREFIX}.code-changes/out/verification/logs/test.log`)!.toString("utf8"), "pass\n");
  assert.equal(git(b.dir, "diff", "--cached", "--name-only"), indexBefore, "the agent's index is as it left it");
  assert.deepEqual(fs.readdirSync(b.tmp), [], "no scratch file is left behind");

  const check = path.join(world, "p1-apply");
  git(world, "clone", "-q", remote, check);
  git(check, "checkout", "-q", "--detach", first);
  fs.writeFileSync(path.join(world, "p1.diff"), patch);
  git(check, "apply", "--binary", path.join(world, "p1.diff"));
  assert.equal(fs.readFileSync(path.join(check, "src", "range.ts"), "utf8"), "export const n = 2;\n");
  assert.equal(fs.readFileSync(path.join(check, "src", "new file.ts"), "utf8"), "export {};\n");
  assert.equal(fs.readFileSync(path.join(check, "README.md"), "utf8"), "# staged\n");
  assert.equal(fs.existsSync(path.join(check, "old.txt")), false);
});

test("P2 a review that changes nothing: an empty patch, collected", async () => {
  const b = box("p2");
  const s = store();
  const turn = turnOf({ inputs: [], allowed_paths: [] });
  const state = await prepareCodeChange(b.hands, turn, ctxOf(b, s.ports));
  assert.match(renderCodeChangeBlock(turn, state, b.dir), /You may change no file of .*: this is a review\./);
  const setup = await collectCodeChange(b.hands, turn, state, ctxOf(b, s.ports));
  assert.equal(setup.collected, true);
  assert.equal(s.objects.get(`${PREFIX}.code-changes/out/patch.diff`)!.length, 0);
  assert.equal(s.objects.has(`${PREFIX}.code-changes/out/result.json`), false);
});

test("P3 the output directory replaced by a link: no result or verification file is taken, and the record says so", async () => {
  const b = box("p3");
  const s = store();
  const turn = turnOf({ inputs: [] });
  const state = await prepareCodeChange(b.hands, turn, ctxOf(b, s.ports));
  const elsewhere = path.join(b.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, "result.json"), "{}\n");
  fs.rmSync(state.outputDir, { recursive: true });
  fs.symlinkSync(elsewhere, state.outputDir);
  const setup = await collectCodeChange(b.hands, turn, state, ctxOf(b, s.ports));
  assert.equal(setup.collected, true);
  assert.equal(setup.detail, `${state.outputDir} was replaced, so no result or verification file was taken`);
  assert.equal(s.objects.has(`${PREFIX}.code-changes/out/result.json`), false);
  assert.ok(s.objects.has(`${PREFIX}.code-changes/out/patch.diff`));
});

test("P4 an attempt that was not set up collects nothing and keeps its record", async () => {
  const b = box("p4");
  const s = store();
  const turn = turnOf();
  const state = await prepareCodeChange(b.hands, turn, ctxOf(b, s.ports));
  assert.equal(state.setup.inputs, "failed");
  const before = b.calls.length;
  const setup = await collectCodeChange(b.hands, turn, state, ctxOf(b, s.ports));
  assert.equal(b.calls.length, before, "no command was sent");
  assert.equal(setup.collected, false);
  assert.equal(s.objects.has(`${PREFIX}.code-changes/out/patch.diff`), false);
});

test("K5 a run delivered again keeps the agent's work, committed or not, and its result; a lost input is put back", async () => {
  const b = box("k5");
  const s = store();
  s.objects.set(`${PREFIX}.code-changes/in/brief/notes.md`, Buffer.from("# notes\n"));
  const turn = turnOf();
  const firstRun = await prepareCodeChange(b.hands, turn, ctxOf(b, s.ports));
  assert.equal(firstRun.setup.inputs, "placed");
  fs.writeFileSync(path.join(b.dir, "src", "range.ts"), "export const n = 2;\n");
  git(b.dir, "commit", "-q", "-am", "agent commit");
  fs.writeFileSync(path.join(b.dir, "src", "more.ts"), "export const m = 3;\n");
  fs.writeFileSync(path.join(firstRun.outputDir, "result.json"), "{\"ok\":true}\n");
  fs.rmSync(path.join(b.root, ".code-change/in/brief/notes.md"));
  const head = git(b.dir, "rev-parse", "HEAD");

  const again = await prepareCodeChange(b.hands, turn, ctxOf(b, s.ports));
  assert.deepEqual(again.setup, { version: 1, base: "checked_out", inputs: "placed", collected: false, detail: "" });
  assert.equal(git(b.dir, "rev-parse", "HEAD"), head, "nothing is checked out again");
  assert.equal(fs.readFileSync(path.join(b.dir, "src", "more.ts"), "utf8"), "export const m = 3;\n");
  assert.equal(fs.readFileSync(path.join(again.outputDir, "result.json"), "utf8"), "{\"ok\":true}\n");
  assert.equal(fs.readFileSync(path.join(b.root, ".code-change/in/brief/notes.md"), "utf8"), "# notes\n");

  const setup = await collectCodeChange(b.hands, turn, again, ctxOf(b, s.ports));
  assert.equal(setup.collected, true);
  const paths = patchPaths(s.objects.get(`${PREFIX}.code-changes/out/patch.diff`)!.toString("utf8"));
  assert.ok(paths.ok);
  assert.deepEqual(paths.paths, ["src/more.ts", "src/range.ts"]);
  assert.equal(s.objects.get(`${PREFIX}.code-changes/out/result.json`)!.toString("utf8"), "{\"ok\":true}\n");
});

test("P5 the patch has a/ and b/ prefixes whatever the repository's diff settings", async () => {
  const b = box("p5");
  const s = store();
  s.objects.set(`${PREFIX}.code-changes/in/brief/notes.md`, Buffer.from("# notes\n"));
  git(b.dir, "config", "diff.noprefix", "true");
  const turn = turnOf();
  const state = await prepareCodeChange(b.hands, turn, ctxOf(b, s.ports));
  fs.writeFileSync(path.join(b.dir, "src", "range.ts"), "export const n = 2;\n");
  assert.equal((await collectCodeChange(b.hands, turn, state, ctxOf(b, s.ports))).collected, true);
  const patch = s.objects.get(`${PREFIX}.code-changes/out/patch.diff`)!.toString("utf8");
  assert.match(patch, /^diff --git a\/src\/range\.ts b\/src\/range\.ts$/m);
  assert.deepEqual(patchPaths(patch), { ok: true, paths: ["src/range.ts"] });
});

test("X1 the store directory belongs to Brain and the API: never synced from the sandbox, pruned or restored", () => {
  assert.ok(WORKSPACE_EXCLUDES.includes(CODE_CHANGE_STORE_DIR as never));
  assert.equal(isPruneExempt(`${CODE_CHANGE_STORE_DIR}/out/patch.diff`), true);
  assert.equal(isRestoreSkipped(`${CODE_CHANGE_STORE_DIR}/out/patch.diff`), true);
});

test("G1 patchPaths against git apply: every path applying a patch changes is listed, or the patch is refused", () => {
  const repo = path.join(world, "g1");
  git(world, "init", "-q", "-b", "main", repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "ok.ts"), "ok\n");
  fs.writeFileSync(path.join(repo, "other.txt"), "secret\n");
  fs.writeFileSync(path.join(repo, "run.sh"), "echo\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // What git itself writes for edits, a new file, a deletion, a mode change, a binary file, a link, a missing newline.
  fs.writeFileSync(path.join(repo, "src", "ok.ts"), "ok, changed");
  fs.writeFileSync(path.join(repo, "src", "new file.ts"), "export {};\n");
  fs.rmSync(path.join(repo, "other.txt"));
  fs.chmodSync(path.join(repo, "run.sh"), 0o755);
  fs.writeFileSync(path.join(repo, "src", "img.bin"), Buffer.from([0, 1, 2, 255]));
  fs.symlinkSync("ok.ts", path.join(repo, "src", "link"));
  git(repo, "add", "-A");
  const real = execFileSync("git", ["-C", repo, "diff", "--cached", "--binary", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", base],
    { encoding: "utf8", env: env() });
  git(repo, "reset", "-q", "--hard", base);

  const hunk = "@@ -1 +1 @@\n-secret\n+pwned\n";
  const okSection = "diff --git a/src/ok.ts b/src/ok.ts\n--- a/src/ok.ts\n+++ b/src/ok.ts\n@@ -1 +1 @@\n-ok\n+fine\n";
  const fixtures: Record<string, string> = {
    "what git writes": real,
    "a header for one file, ---/+++ for another": `diff --git a/src/ok.ts b/src/ok.ts\n--- a/other.txt\n+++ b/other.txt\n${hunk}`,
    "a second section after a valid one": `${okSection}--- a/other.txt\n+++ b/other.txt\n${hunk}`,
    "a new file from /dev/null with no header": `${okSection}--- /dev/null\n+++ b/evil.txt\n@@ -0,0 +1 @@\n+x\n`,
    "a plain unified diff": `--- a/other.txt\n+++ b/other.txt\n${hunk}`,
  };
  const changedBy = (patch: string): string[] => {
    git(repo, "reset", "-q", "--hard", base);
    git(repo, "clean", "-qfdx");
    const file = path.join(world, "g1.diff");
    fs.writeFileSync(file, patch);
    const applied = spawnSync("git", ["-C", repo, "apply", "--binary", file], { env: env() }).status === 0;
    if (!applied) return [];
    const status = execFileSync("git", ["-C", repo, "status", "--porcelain", "-z", "--untracked-files=all"], { encoding: "utf8", env: env() });
    return status.split("\0").filter(Boolean).map((e) => e.slice(3)).sort();
  };
  for (const [name, patch] of Object.entries(fixtures)) {
    const listed = patchPaths(patch);
    const changed = changedBy(patch);
    if (name === "what git writes") {
      assert.ok(listed.ok, name);
      assert.deepEqual(listed.paths, ["other.txt", "run.sh", "src/img.bin", "src/link", "src/new file.ts", "src/ok.ts"]);
      assert.deepEqual(changed, listed.paths, "applying it changes exactly what is listed");
      continue;
    }
    assert.ok(changed.length > 0, `${name}: git apply applies it`);
    if (listed.ok) for (const p of changed) assert.ok(listed.paths.includes(p), `${name}: ${p} is changed but not listed`);
    else assert.match(listed.error, /^patch line \d+: /, name);
  }
});
