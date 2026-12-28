// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The code-change contract: what a request must be, what allowed paths mean,
 * which outcome an attempt ends in, and when a retry, a cancel or a release of
 * the artifacts is allowed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  classifyCodeChange, decideCancel, decideRelease, decideRetry, digestOf, canonicalJson,
  isPathAllowed, parseCodeChangeSpec, patchPaths, pathViolations, retentionAt,
  artifactNameError, CODE_CHANGE_OUTCOMES, codeChangeArtifactKey, codeChangeInputKey, codeChangeSetupKey,
  isCodeChangeStorePath, parseCodeChangeSetup, parseCodeChangeTurn,
  type CodeChangeFacts, type CodeChangeSpec,
} from "../src/code-change.js";
import { taskManifestDigest, type TaskArtifactManifest } from "../src/task-artifacts.js";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function input(path: string, text: string) {
  const bytes = Buffer.from(text, "utf8");
  return { path, content_base64: bytes.toString("base64"), sha256: hex(bytes) };
}

function request(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    change_id: "change-1",
    repo: { url: "https://github.com/example-org/example-repo", commit: COMMIT },
    brief: "Fix the off-by-one in src/range.ts and write result.json.",
    inputs: [input("brief/notes.md", "# notes\n")],
    allowed_paths: ["src/", "README.md"],
    limits: { max_runtime_sec: 1800 },
    ...over,
  };
}

function spec(over: Record<string, unknown> = {}): CodeChangeSpec {
  const r = parseCodeChangeSpec(request(over));
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.spec;
}

function refused(raw: unknown): string {
  const r = parseCodeChangeSpec(raw);
  assert.equal(r.ok, false);
  return r.ok ? "" : r.error;
}

// --- the request ---------------------------------------------------------------

test("a valid request is normalised: limits filled in, inputs named by digest", () => {
  const r = parseCodeChangeSpec(request());
  assert.ok(r.ok);
  assert.deepEqual(r.spec.limits, {
    max_runtime_sec: 1800, max_patch_bytes: 1048576, max_artifact_bytes: 16777216, max_attempts: 1,
  });
  assert.deepEqual(r.spec.inputs, [{ path: "brief/notes.md", sha256: hex("# notes\n"), size: 8 }]);
  assert.equal(r.inputs[0].bytes.toString("utf8"), "# notes\n");
  assert.match(r.spec_digest, /^sha256:[0-9a-f]{64}$/);
});

test("the spec digest names the request, not its key order, and changes with any field", () => {
  const a = parseCodeChangeSpec(request());
  const reordered = Object.fromEntries(Object.entries(request()).reverse());
  const b = parseCodeChangeSpec(reordered);
  assert.ok(a.ok && b.ok);
  assert.equal(a.spec_digest, b.spec_digest);
  const explicitDefaults = parseCodeChangeSpec(request({
    limits: { max_runtime_sec: 1800, max_patch_bytes: 1048576, max_artifact_bytes: 16777216, max_attempts: 1 },
  }));
  assert.ok(explicitDefaults.ok);
  assert.equal(explicitDefaults.spec_digest, a.spec_digest);
  for (const over of [
    { brief: "Something else." },
    { allowed_paths: ["src/"] },
    { limits: { max_runtime_sec: 1801 } },
    { repo: { url: "https://github.com/example-org/example-repo", commit: "1".repeat(40) } },
    { inputs: [input("brief/notes.md", "# notes!\n")] },
  ]) {
    const c = parseCodeChangeSpec(request(over));
    assert.ok(c.ok);
    assert.notEqual(c.spec_digest, a.spec_digest, JSON.stringify(over));
  }
});

test("the base is a full commit id; a branch, a tag or a short id is refused", () => {
  for (const commit of ["main", "v1.0", "0123456", COMMIT.toUpperCase(), `${COMMIT}0`, "", 42]) {
    const err = refused(request({ repo: { url: "https://github.com/o/r", commit } }));
    assert.equal(err, "code_change.repo.commit must be a full commit id: 40 or 64 lowercase hex characters");
  }
  assert.ok(parseCodeChangeSpec(request({ repo: { url: "https://github.com/o/r", commit: "a".repeat(64) } })).ok);
});

test("the repository url follows the config.repo rule, reported under code_change.repo", () => {
  const err = refused(request({ repo: { url: "https://user:pass@github.com/o/r", commit: COMMIT } }));
  assert.equal(err, "code_change.repo.url must be an https clone URL of the form https://host/owner/name or https://host/owner/name.git, "
    + "without credentials, a query or a fragment");
  assert.equal(refused(request({ repo: { url: "https://github.com/o/r", commit: COMMIT, branch: "main" } })),
    "code_change.repo.branch is not supported");
});

test("an input whose digest does not match its bytes is refused", () => {
  const bad = { ...input("a.txt", "one"), sha256: hex("two") };
  assert.equal(refused(request({ inputs: [bad] })), "code_change.inputs[0].sha256 does not match the content");
});

test("input paths are canonical, relative and do not collide", () => {
  const cases: Array<[string, string]> = [
    ["/abs", "code_change.inputs[0].path must be relative"],
    ["a/../b", "code_change.inputs[0].path must not have an empty, . or .. segment"],
    ["a//b", "code_change.inputs[0].path must not have an empty, . or .. segment"],
    ["./a", "code_change.inputs[0].path must not have an empty, . or .. segment"],
    [".git/config", "code_change.inputs[0].path must not have a .git segment"],
    ["a\\b", "code_change.inputs[0].path must not contain a control character or a backslash"],
    ["a\nb", "code_change.inputs[0].path must not contain a control character or a backslash"],
  ];
  for (const [path, error] of cases) assert.equal(refused(request({ inputs: [input(path, "x")] })), error, path);
  assert.equal(refused(request({ inputs: [input("a", "x"), input("a/b", "y")] })), "code_change.inputs[1].path collides with another input");
  assert.equal(refused(request({ inputs: [input("a", "x"), input("a", "y")] })), "code_change.inputs[1].path collides with another input");
});

test("input content must be strict base64 and within the size limits", () => {
  const notB64 = { path: "a", content_base64: "not base64!", sha256: hex("") };
  assert.equal(refused(request({ inputs: [notB64] })), "code_change.inputs[0].content_base64 must be padded standard base64");
  const big = Buffer.alloc(1024 * 1024 + 1, 1);
  const tooBig = { path: "a", content_base64: big.toString("base64"), sha256: hex(big) };
  assert.equal(refused(request({ inputs: [tooBig] })), "code_change.inputs[0] is larger than 1048576 bytes");
  const mib = Buffer.alloc(1024 * 1024, 2);
  const one = (path: string) => ({ path, content_base64: mib.toString("base64"), sha256: hex(mib) });
  assert.equal(refused(request({ inputs: [one("a"), one("b"), input("c", "x")] })),
    "code_change.inputs are larger than 2097152 bytes together");
});

test("unknown keys are refused at every level rather than dropped", () => {
  assert.equal(refused(request({ model: "x" })), "code_change.model is not supported");
  assert.equal(refused(request({ limits: { max_runtime_sec: 60, gpu: 1 } })), "code_change.limits.gpu is not supported");
  assert.equal(refused(request({ inputs: [{ ...input("a", "x"), mode: "0755" }] })), "code_change.inputs[0].mode is not supported");
});

test("limits are whole numbers inside their bounds", () => {
  assert.equal(refused(request({ limits: {} })), "code_change.limits.max_runtime_sec must be a whole number from 1 to 2147483");
  assert.equal(refused(request({ limits: { max_runtime_sec: 0 } })), "code_change.limits.max_runtime_sec must be a whole number from 1 to 2147483");
  assert.equal(refused(request({ limits: { max_runtime_sec: 1.5 } })), "code_change.limits.max_runtime_sec must be a whole number from 1 to 2147483");
  assert.equal(refused(request({ limits: { max_runtime_sec: 60, max_attempts: 11 } })), "code_change.limits.max_attempts must be a whole number from 1 to 10");
  assert.equal(refused(request({ limits: { max_runtime_sec: 60, max_patch_bytes: 0 } })), "code_change.limits.max_patch_bytes must be a whole number from 1 to 16777216");
  assert.ok(parseCodeChangeSpec(request({ limits: { max_runtime_sec: 2147483, max_attempts: 10 } })).ok);
});

test("change_id and brief are required and bounded", () => {
  for (const id of ["", "-lead", "a b", "x".repeat(129), 7]) assert.ok(refused(request({ change_id: id })).startsWith("code_change.change_id "));
  assert.ok(parseCodeChangeSpec(request({ change_id: "x".repeat(128) })).ok);
  assert.equal(refused(request({ brief: "  " })), "code_change.brief must be a non-empty string");
  assert.equal(refused(request({ brief: "x".repeat(64 * 1024 + 1) })), "code_change.brief must be at most 65536 bytes");
});

// --- allowed paths ---------------------------------------------------------------

test("allowed paths: a file entry is exact, a directory entry ends in /, and / is everything", () => {
  const allowed = ["src/", "README.md"];
  assert.equal(isPathAllowed("src/a.ts", allowed), true);
  assert.equal(isPathAllowed("src/deep/b.ts", allowed), true);
  assert.equal(isPathAllowed("README.md", allowed), true);
  assert.equal(isPathAllowed("srcx/a.ts", allowed), false);
  assert.equal(isPathAllowed("src", allowed), false);
  assert.equal(isPathAllowed("README.md.bak", allowed), false);
  assert.equal(isPathAllowed("readme.md", allowed), false);
  assert.equal(isPathAllowed("docs/README.md", allowed), false);
  assert.equal(isPathAllowed("anything/at/all", ["/"]), true);
  assert.equal(isPathAllowed("src/.git/config", ["/"]), false);
});

test("an empty allowed list allows nothing: a review that changes no source", () => {
  const review = spec({ allowed_paths: [] });
  assert.deepEqual(review.allowed_paths, []);
  assert.equal(isPathAllowed("src/a.ts", review.allowed_paths), false);
  assert.deepEqual(pathViolations(["b", "a", "b"], []), ["a", "b"]);
});

test("allowed path entries that are patterns or not canonical are refused", () => {
  assert.equal(refused(request({ allowed_paths: ["src/*.ts"] })), "code_change.allowed_paths[0] must be a file or a directory ending in /, not a pattern");
  assert.equal(refused(request({ allowed_paths: ["../x/"] })), "code_change.allowed_paths[0] must not have an empty, . or .. segment");
  assert.equal(refused(request({ allowed_paths: ["src//"] })), "code_change.allowed_paths[0] must not have an empty, . or .. segment");
  assert.equal(refused(request({ allowed_paths: ["/src/"] })), "code_change.allowed_paths[0] must be relative");
  assert.equal(refused(request({ allowed_paths: ["src/", "src/"] })), "code_change.allowed_paths[1] is listed twice");
  assert.equal(refused(request({ allowed_paths: "src/" })), "code_change.allowed_paths must be an array (empty for a change that edits nothing)");
});

// --- the patch ---------------------------------------------------------------------

const MODIFY = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "",
].join("\n");

test("patch paths: both sides of every header, renames and copies included", () => {
  const rename = [
    "diff --git a/src/old name.ts b/lib/new name.ts",
    "similarity index 100%",
    "rename from src/old name.ts",
    "rename to lib/new name.ts",
    "",
  ].join("\n");
  const r = patchPaths(`${MODIFY}${rename}`);
  assert.ok(r.ok);
  assert.deepEqual(r.paths, ["lib/new name.ts", "src/a.ts", "src/old name.ts"]);
});

test("patch paths: a path with spaces on both sides of an unquoted header", () => {
  const r = patchPaths("diff --git a/a b/c b/a b/c\nnew file mode 100644\n");
  assert.ok(r.ok);
  assert.deepEqual(r.paths, ["a b/c"]);
});

test("patch paths: git's C-quoted names are decoded, octal bytes as UTF-8", () => {
  const r = patchPaths('diff --git "a/tab\\there" "b/tab\\there"\n--- "a/tab\\there"\n+++ "b/tab\\there"\n@@ -1 +1 @@\n-x\n+y\n');
  assert.ok(r.ok);
  assert.deepEqual(r.paths, ["tab\there"]);
  const utf8 = patchPaths('diff --git "a/caf\\303\\251" "b/caf\\303\\251"\n');
  assert.ok(utf8.ok);
  assert.deepEqual(utf8.paths, ["café"]);
});

test("patch paths: a hunk line that looks like a header is not one", () => {
  const r = patchPaths(`${MODIFY.replace("+new", "+diff --git a/etc/passwd b/etc/passwd")}`);
  assert.ok(r.ok);
  assert.deepEqual(r.paths, ["src/a.ts"]);
});

test("patch paths: what cannot be read for certain is an error, never a shorter list", () => {
  assert.equal(patchPaths("just some text\n").ok, false);
  assert.equal(patchPaths("diff --git a/x b/y\nindex 1..2\n").ok, false);
  assert.equal(patchPaths('diff --git "a/x\\q" "b/x\\q"\n').ok, false);
  assert.equal(patchPaths("diff --git x x\n").ok, false);
  assert.deepEqual(patchPaths(""), { ok: true, paths: [] });
});

test("patch paths: a section git apply would apply to another file is refused, not listed under its header", () => {
  const hunk = ["@@ -1 +1 @@", "-secret", "+pwned"];
  const refused = {
    "--- and +++ that name another file": ["diff --git a/src/ok.ts b/src/ok.ts", "--- a/other.txt", "+++ b/other.txt", ...hunk],
    "a second section after a valid one": [...MODIFY.trimEnd().split("\n"), "--- a/other.txt", "+++ b/other.txt", ...hunk],
    "a new file from /dev/null with no header": [...MODIFY.trimEnd().split("\n"), "--- /dev/null", "+++ b/evil.txt", "@@ -0,0 +1 @@", "+x"],
    "a plain unified diff": ["--- a/other.txt", "+++ b/other.txt", ...hunk],
    "a hunk longer than its counts": ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-old", "+new", "+more"],
    "a hunk cut short": ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,2 @@", "-old", "+new"],
    "a --- with no +++": ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "@@ -1 +1 @@", "-old", "+new"],
  };
  for (const [name, lines] of Object.entries(refused)) {
    const r = patchPaths(`${lines.join("\n")}\n`);
    assert.equal(r.ok, false, name);
  }
});

test("patch paths: what git writes is read whole: new, deleted, mode-only, binary, no newline at the end", () => {
  const patch = [
    "diff --git a/src/new file.ts b/src/new file.ts",
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    "+++ b/src/new file.ts\t",
    "@@ -0,0 +1 @@",
    "+export {};",
    "\\ No newline at end of file",
    "diff --git a/old.txt b/old.txt",
    "deleted file mode 100644",
    "index 2222222..0000000",
    "--- a/old.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-old",
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
    "diff --git a/img.png b/img.png",
    "new file mode 100644",
    "index 0000000..3333333",
    "GIT binary patch",
    "literal 3",
    "KcmZQzWB>pF00961",
    "",
    "literal 0",
    "HcmV?d00001",
    "",
    "diff --git a/link b/link",
    "new file mode 120000",
    "index 0000000..4444444",
    "--- /dev/null",
    "+++ b/link",
    "@@ -0,0 +1 @@",
    "+target",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  assert.deepEqual(patchPaths(patch), { ok: true, paths: ["img.png", "link", "old.txt", "run.sh", "src/new file.ts"] });
});

// --- outcomes ------------------------------------------------------------------------

function facts(over: Partial<CodeChangeFacts> = {}): CodeChangeFacts {
  return {
    run: { status: "completed", failure_reason: "" },
    base: "checked_out",
    inputs: "placed",
    collected: true,
    patch: { bytes: Buffer.byteLength(MODIFY), text: MODIFY },
    result: { bytes: 12, text: '{"ok": true}' },
    verification_bytes: 0,
    ...over,
  };
}

test("an attempt that changed only allowed paths and wrote a result is changed", () => {
  assert.deepEqual(classifyCodeChange(spec(), facts()), { outcome: "changed", violations: [], detail: "" });
});

test("a review with an empty patch and a result is no_change", () => {
  const v = classifyCodeChange(spec({ allowed_paths: [] }), facts({ patch: { bytes: 0, text: "" } }));
  assert.equal(v.outcome, "no_change");
});

test("a review that edited a source file is path_violation, naming the path", () => {
  const v = classifyCodeChange(spec({ allowed_paths: [] }), facts());
  assert.equal(v.outcome, "path_violation");
  assert.deepEqual(v.violations, ["src/a.ts"]);
});

test("a rename out of the allowed paths is a violation on its destination", () => {
  const rename = "diff --git a/src/a.ts b/lib/a.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to lib/a.ts\n";
  const v = classifyCodeChange(spec(), facts({ patch: { bytes: rename.length, text: rename } }));
  assert.equal(v.outcome, "path_violation");
  assert.deepEqual(v.violations, ["lib/a.ts"]);
});

test("the order of outcomes: cancel, a sandbox never provided and deadline win over whatever the artifacts say", () => {
  const s = spec({ allowed_paths: [] });
  assert.equal(classifyCodeChange(s, facts({ run: { status: "cancelled" } })).outcome, "cancelled");
  assert.equal(classifyCodeChange(s, facts({ run: { status: "failed", kill_reason: "deadline" } })).outcome, "deadline");
  assert.equal(classifyCodeChange(s, facts({ run: { status: "failed", kill_reason: "deadline", failure_reason: "run_budget_exhausted" } })).outcome, "deadline");
  assert.equal(classifyCodeChange(s, facts({ run: { status: "failed", failure_reason: "sandbox_unschedulable" } })).outcome, "sandbox_failed");
  // A sandbox never provided, or a run that never left the queue, is reported by the run as a deadline kill.
  for (const code of ["sandbox_pending_timeout", "sandbox_start_timeout", "sandbox_timed_out", "queue_timeout"]) {
    const v = classifyCodeChange(s, facts({ run: { status: "failed", kill_reason: "deadline", failure_reason: code } }));
    assert.deepEqual(v, { outcome: "sandbox_failed", violations: [], detail: code }, code);
  }
  assert.equal(classifyCodeChange(s, facts({ base: "unavailable" })).outcome, "base_unavailable");
  assert.equal(classifyCodeChange(s, facts({ inputs: "failed" })).outcome, "input_failed");
  assert.equal(classifyCodeChange(s, facts({ run: { status: "failed", failure_reason: "" } })).outcome, "agent_failed");
  assert.equal(classifyCodeChange(s, facts({ base: "not_reached" })).outcome, "agent_failed");
  assert.equal(classifyCodeChange(s, facts({ collected: false })).outcome, "artifacts_unavailable");
});

test("each artifact check refuses with its own outcome", () => {
  const s = spec({ limits: { max_runtime_sec: 60, max_patch_bytes: 10, max_artifact_bytes: 20 } });
  assert.equal(classifyCodeChange(s, facts()).outcome, "patch_too_large");
  const small = spec({ limits: { max_runtime_sec: 60, max_artifact_bytes: 20 } });
  assert.equal(classifyCodeChange(small, facts({ result: null })).outcome, "result_missing");
  assert.equal(classifyCodeChange(small, facts({ verification_bytes: 9 })).outcome, "artifacts_too_large");
  assert.equal(classifyCodeChange(small, facts({ result: { bytes: 3, text: "[1]" } })).outcome, "result_invalid");
  assert.equal(classifyCodeChange(small, facts({ result: { bytes: 3, text: "{x" } })).outcome, "result_invalid");
  assert.equal(classifyCodeChange(small, facts({ patch: { bytes: 5, text: "hello" } })).outcome, "patch_unreadable");
});

test("the outcome list is closed and has no repeats", () => {
  assert.equal(CODE_CHANGE_OUTCOMES.length, 15);
  assert.equal(new Set(CODE_CHANGE_OUTCOMES).size, 15);
});

// --- manifest ------------------------------------------------------------------------

function manifest(over: Partial<TaskArtifactManifest> = {}): TaskArtifactManifest {
  return {
    version: 1, task_id: "ktsk_example", run_id: "ktsk_example", task_kind: "code_change",
    code_change: {
      change_id: "change-1", attempt: 1, spec_digest: "sha256:" + "0".repeat(64), base_commit: COMMIT, outcome: "changed", violations: [],
    },
    artifacts: [
      { name: "patch.diff", kind: "patch", size: 10, sha256: "1".repeat(64) },
      { name: "result.json", kind: "result", size: 2, sha256: "2".repeat(64) },
      { name: "verification/test.log", kind: "verification", size: 3, sha256: "3".repeat(64) },
    ],
    ...over,
  };
}

test("the manifest digest is stable across key order and moves with any artifact", () => {
  const m = manifest();
  const shuffled = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(m).reverse()))) as TaskArtifactManifest;
  assert.equal(taskManifestDigest(shuffled), taskManifestDigest(m));
  const other = manifest({ artifacts: [{ ...m.artifacts[0], sha256: "4".repeat(64) }, ...m.artifacts.slice(1)] });
  assert.notEqual(taskManifestDigest(other), taskManifestDigest(m));
  assert.equal(canonicalJson({ b: 1, a: [true, null, "x"] }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(digestOf({}), `sha256:${hex("{}")}`);
});

test("canonicalJson is RFC 8785: its number and string forms and its key order (UTF-16 code units)", () => {
  // Number forms of RFC 8785 section 3.2.2.3 and Appendix B.
  for (const [n, text] of [[1.0, "1"], [1.5e-7, "1.5e-7"], [1e21, "1e+21"], [1e-7, "1e-7"], [-0, "0"], [333333333.33333329, "333333333.3333333"], [9007199254740992, "9007199254740992"]] as const) {
    assert.equal(canonicalJson(n), text, String(n));
  }
  // Non-ASCII is not escaped; control characters are, in lowercase hex.
  assert.equal(canonicalJson("\u20ac\u2028\u000f\"\\"), '"\u20ac\u2028\\u000f\\"\\\\"');
  // The example of section 3.2.3: a non-BMP key sorts by its surrogates, before U+FB33.
  const keys = { "\u20ac": "Euro Sign", "\r": "Carriage Return", "\ufb33": "Hebrew Letter Dalet With Dagesh", "1": "One", "\ud83d\ude00": "Emoji: Grinning Face", "\u0080": "Control", "\u00f6": "Latin Small Letter O With Diaeresis" };
  const order = ["\r", "1", "\u0080", "\u00f6", "\u20ac", "\ud83d\ude00", "\ufb33"] as const;
  assert.equal(canonicalJson(keys), `{${order.map((k) => `${JSON.stringify(k)}:${JSON.stringify(keys[k])}`).join(",")}}`);
});

test("artifact names are the contract's own", () => {
  assert.equal(artifactNameError("patch.diff", "patch"), null);
  assert.equal(artifactNameError("result.json", "result"), null);
  assert.equal(artifactNameError("verification/logs/test.log", "verification"), null);
  assert.notEqual(artifactNameError("verification/../x", "verification"), null);
  assert.notEqual(artifactNameError("other/x", "verification"), null);
  assert.notEqual(artifactNameError("result.txt", "result"), null);
});

// --- retention -----------------------------------------------------------------------

const NOW = new Date("2026-12-01T00:00:00Z");
const HELD = { state: "held" as const, hold_until: "2026-12-08T00:00:00Z" };

test("artifacts are held until the caller confirms the digest it persisted", () => {
  const digest = taskManifestDigest(manifest());
  assert.deepEqual(decideRelease(HELD, digest, digest, NOW), { action: "release" });
  assert.deepEqual(decideRelease(HELD, digest, taskManifestDigest(manifest({ task_id: "ktsk_other", run_id: "ktsk_other" })), NOW), { action: "refuse", error: "digest_mismatch" });
  assert.deepEqual(decideRelease({ state: "released", released_at: NOW.toISOString() }, digest, digest, NOW), { action: "already_released" });
  assert.deepEqual(decideRelease(null, null, digest, NOW), { action: "refuse", error: "not_terminal" });
});

test("a hold past its hold_until is expired, and a late confirmation says so", () => {
  const digest = taskManifestDigest(manifest());
  const later = new Date("2026-12-08T00:00:00Z");
  assert.deepEqual(retentionAt(HELD, NOW), HELD);
  assert.deepEqual(retentionAt(HELD, later), { state: "expired", hold_until: HELD.hold_until });
  assert.deepEqual(decideRelease(HELD, digest, digest, later), { action: "refuse", error: "expired" });
});

// --- retry and cancel -------------------------------------------------------------------

test("a retry runs the same spec under the same change, with the next attempt number", () => {
  const s = spec({ limits: { max_runtime_sec: 60, max_attempts: 3 } });
  const d = digestOf(s);
  assert.deepEqual(decideRetry(s, d, [{ attempt: 1, outcome: "sandbox_failed" }], d), { ok: true, attempt: 2 });
  assert.deepEqual(decideRetry(s, d, [{ attempt: 1, outcome: "sandbox_failed" }], digestOf({ ...s, brief: "x" })), { ok: false, error: "spec_changed" });
  assert.deepEqual(decideRetry(s, d, [{ attempt: 1, outcome: null }], d), { ok: false, error: "attempt_running" });
  assert.deepEqual(decideRetry(s, d, [{ attempt: 1, outcome: "no_change" }], d), { ok: false, error: "already_succeeded" });
});

test("cancelled attempts count against max_attempts", () => {
  const s = spec({ limits: { max_runtime_sec: 60, max_attempts: 2 } });
  const d = digestOf(s);
  const attempts = [{ attempt: 1, outcome: "cancelled" as const }, { attempt: 2, outcome: "deadline" as const }];
  assert.deepEqual(decideRetry(s, d, attempts, d), { ok: false, error: "attempts_exhausted" });
  assert.deepEqual(decideRetry(s, d, attempts.slice(0, 1), d), { ok: true, attempt: 2 });
});

test("cancel stops the running attempt, and is a no-op once every attempt has ended", () => {
  assert.deepEqual(decideCancel([{ attempt: 1, outcome: "agent_failed" }, { attempt: 2, outcome: null }]), { action: "cancel", attempt: 2 });
  assert.deepEqual(decideCancel([{ attempt: 1, outcome: "changed" }]), { action: "already_terminal" });
  assert.deepEqual(decideCancel([]), { action: "already_terminal" });
});

// --- what a turn is handed, and what Brain records -------------------------------------

function turn(over: Record<string, unknown> = {}): Record<string, unknown> {
  const r = parseCodeChangeSpec(request());
  assert.ok(r.ok);
  return { change_id: "change-1", attempt: 1, spec_digest: r.spec_digest, spec: r.spec, ...over };
}

test("a turn's code change is accepted only as the API wrote it", () => {
  const ok = parseCodeChangeTurn(turn());
  assert.ok(ok.ok, ok.ok ? "" : ok.error);
  const s = spec();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ attempt: 0 }, "code_change.attempt is invalid"],
    [{ change_id: "change-2" }, "code_change.spec.change_id does not match"],
    [{ spec_digest: "sha256:" + "0".repeat(64) }, "code_change.spec does not match its digest"],
    [{ spec: { ...s, repo: { ...s.repo, commit: "main; rm -rf /" } } }, "code_change.spec.repo.commit is invalid"],
    [{ spec: { ...s, inputs: [{ path: "../x", sha256: hex(""), size: 0 }] } }, "code_change.spec.inputs is invalid"],
    [{ spec: { ...s, allowed_paths: ["src/*"] } }, "code_change.spec.allowed_paths is invalid"],
  ];
  for (const [over, error] of cases) {
    const r = parseCodeChangeTurn(turn(over));
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.equal(r.ok ? "" : r.error, error);
  }
  assert.deepEqual(parseCodeChangeTurn("x"), { ok: false, error: "code_change must be an object" });
});

test("a setup record that is not one reads as nothing reached, and collected needs the base", () => {
  const none = { version: 1, base: "not_reached", inputs: "not_reached", collected: false, detail: "" };
  assert.deepEqual(parseCodeChangeSetup(null), none);
  assert.deepEqual(parseCodeChangeSetup({ version: 2, base: "checked_out" }), none);
  assert.deepEqual(
    parseCodeChangeSetup({ version: 1, base: "checked_out", inputs: "placed", collected: true, detail: "d" }),
    { version: 1, base: "checked_out", inputs: "placed", collected: true, detail: "d" },
  );
  assert.deepEqual(
    parseCodeChangeSetup({ version: 1, base: "unavailable", inputs: "bogus", collected: true, detail: 7 }),
    { version: 1, base: "unavailable", inputs: "not_reached", collected: false, detail: "" },
  );
});

test("the store keys sit under the session prefix, in a directory the workspace sync leaves alone", () => {
  const prefix = "users/u1/sessions/s1/";
  assert.equal(codeChangeInputKey(prefix, "brief/notes.md"), "users/u1/sessions/s1/.code-changes/in/brief/notes.md");
  assert.equal(codeChangeArtifactKey(prefix, "patch.diff"), "users/u1/sessions/s1/.code-changes/out/patch.diff");
  assert.equal(codeChangeSetupKey(prefix), "users/u1/sessions/s1/.code-changes/setup.json");
  assert.equal(isCodeChangeStorePath(".code-changes"), true);
  assert.equal(isCodeChangeStorePath(".code-changes/out/patch.diff"), true);
  assert.equal(isCodeChangeStorePath(".code-changes-x/a"), false);
  assert.equal(isCodeChangeStorePath("src/.code-changes/a"), false);
});
