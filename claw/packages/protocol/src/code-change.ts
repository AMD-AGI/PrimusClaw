// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A code change: a caller hands Claw a repository at a fixed commit, a brief,
 * some input files and the paths the agent may change, and gets back a patch,
 * a result file and verification files it can read after the sandbox is gone.
 *
 * This module is the contract and nothing else: what a request must look like,
 * what the paths it allows mean, which closed outcome an attempt ends in, what
 * the artifacts' manifest is, and when a retry, a cancel or a release of the
 * artifacts is allowed. The API checks a request with it before anything
 * exists, and Brain checks the patch with it before it reports one, so both
 * sides answer from one rule.
 *
 * Everything the caller sends is opaque to Claw: the brief is text for the
 * agent, the input files are bytes, and the result file is whatever JSON
 * object the brief asked for. Claw checks only shape, size and digest.
 */
import { createHash } from "node:crypto";
import { APP_MAX_RUNTIME_SEC } from "./app-resources.js";
import { parseSessionRepo } from "./session-repo.js";

// --- the request ----------------------------------------------------------------

export interface CodeChangeRepo {
  /** Same rule as `config.repo.url` (`parseSessionRepo`). */
  url: string;
  /** The full commit id the work starts from: 40 (SHA-1) or 64 (SHA-256) lowercase hex. */
  commit: string;
}

/** An input file as the caller sends it. */
export interface CodeChangeInputRequest {
  /** Relative path under the input directory (CODE_CHANGE_INPUT_DIR). */
  path: string;
  content_base64: string;
  /** sha256 of the decoded bytes, lowercase hex; must match them. */
  sha256: string;
}

/** An input file as the spec records it: the bytes are named by their digest. */
export interface CodeChangeInputRef {
  path: string;
  sha256: string;
  size: number;
}

export interface CodeChangeLimits {
  /** Wall-clock seconds one attempt may run, 1..APP_MAX_RUNTIME_SEC. Required. */
  max_runtime_sec: number;
  /** Bytes the patch may have. */
  max_patch_bytes: number;
  /** Bytes the result file and the verification files may have together. */
  max_artifact_bytes: number;
  /** Attempts a change may have, the first included. */
  max_attempts: number;
}

/** The normalised request: every limit filled in, the input bytes replaced by their digests. */
export interface CodeChangeSpec {
  change_id: string;
  repo: CodeChangeRepo;
  brief: string;
  inputs: CodeChangeInputRef[];
  /** Empty: the agent may change nothing (a review). */
  allowed_paths: string[];
  limits: CodeChangeLimits;
}

export interface CodeChangeInputFile {
  path: string;
  sha256: string;
  bytes: Buffer;
}

export type CodeChangeSpecParse =
  | { ok: true; spec: CodeChangeSpec; spec_digest: string; inputs: CodeChangeInputFile[] }
  | { ok: false; error: string };

export const CODE_CHANGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const CODE_CHANGE_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const CODE_CHANGE_SHA256_RE = /^[0-9a-f]{64}$/;

export const CODE_CHANGE_BRIEF_MAX_BYTES = 64 * 1024;
export const CODE_CHANGE_PATH_MAX_LENGTH = 1024;
export const CODE_CHANGE_MAX_INPUTS = 32;
export const CODE_CHANGE_INPUT_MAX_BYTES = 1024 * 1024;
/** Decoded; base64 adds a third, and the request body must still fit the API's 4 MiB limit. */
export const CODE_CHANGE_INPUTS_TOTAL_MAX_BYTES = 2 * 1024 * 1024;
export const CODE_CHANGE_MAX_ALLOWED_PATHS = 64;
/** The `allowed_paths` entry that allows every path of the repository. */
export const CODE_CHANGE_ALLOW_ALL = "/";

export const CODE_CHANGE_PATCH_MAX_BYTES = 16 * 1024 * 1024;
export const CODE_CHANGE_ARTIFACTS_MAX_BYTES = 64 * 1024 * 1024;
export const CODE_CHANGE_MAX_ATTEMPTS = 10;
export const CODE_CHANGE_DEFAULT_LIMITS: Readonly<Omit<CodeChangeLimits, "max_runtime_sec">> = {
  max_patch_bytes: 1024 * 1024,
  max_artifact_bytes: 16 * 1024 * 1024,
  max_attempts: 1,
};

/** Where input files are placed, under /workspace and outside the repository's working tree. */
export const CODE_CHANGE_INPUT_DIR = ".code-change/in";
/** Where the agent writes the result file and the verification files, under /workspace. */
export const CODE_CHANGE_OUTPUT_DIR = ".code-change/out";
export const CODE_CHANGE_RESULT_FILE = "result.json";
export const CODE_CHANGE_VERIFICATION_DIR = "verification";
export const CODE_CHANGE_PATCH_FILE = "patch.diff";

/**
 * The directory under an attempt's session prefix in the object store that holds
 * its input files (`in/<path>`), its artifacts (`out/<name>`) and Brain's setup
 * record (`setup.json`). Written by the API and Brain only: the workspace sync
 * neither restores it into a sandbox nor prunes it.
 */
export const CODE_CHANGE_STORE_DIR = ".code-changes";
export const CODE_CHANGE_SETUP_FILE = "setup.json";

export function codeChangeInputKey(sessionPrefix: string, path: string): string {
  return `${sessionPrefix}${CODE_CHANGE_STORE_DIR}/in/${path}`;
}

export function codeChangeArtifactKey(sessionPrefix: string, name: string): string {
  return `${sessionPrefix}${CODE_CHANGE_STORE_DIR}/out/${name}`;
}

export function codeChangeSetupKey(sessionPrefix: string): string {
  return `${sessionPrefix}${CODE_CHANGE_STORE_DIR}/${CODE_CHANGE_SETUP_FILE}`;
}

/** Whether a path relative to a session prefix is under the code-change store. */
export function isCodeChangeStorePath(rel: string): boolean {
  return rel === CODE_CHANGE_STORE_DIR || rel.startsWith(`${CODE_CHANGE_STORE_DIR}/`);
}

/** The most verification files an attempt's artifacts may hold. */
export const CODE_CHANGE_MAX_VERIFICATION_FILES = 200;

/**
 * What a turn of an attempt's session is handed (`ExecuteRequest.code_change`),
 * kept in the session's `config.code_change` by the API, which alone writes it.
 */
export interface CodeChangeTurn {
  change_id: string;
  attempt: number;
  spec_digest: string;
  spec: CodeChangeSpec;
}

/**
 * Check a `config.code_change` value again where it is used. Brain builds shell
 * commands out of the commit and the paths, and does not know the value came
 * from the API that checked it.
 */
export function parseCodeChangeTurn(raw: unknown): { ok: true; turn: CodeChangeTurn } | { ok: false; error: string } {
  if (!isObject(raw)) return { ok: false, error: "code_change must be an object" };
  if (typeof raw.change_id !== "string" || !CODE_CHANGE_ID_RE.test(raw.change_id)) return { ok: false, error: "code_change.change_id is invalid" };
  if (!intIn(raw.attempt, 1, CODE_CHANGE_MAX_ATTEMPTS)) return { ok: false, error: "code_change.attempt is invalid" };
  if (typeof raw.spec_digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(raw.spec_digest)) return { ok: false, error: "code_change.spec_digest is invalid" };
  const s = raw.spec;
  if (!isObject(s) || !isObject(s.repo) || !isObject(s.limits) || !Array.isArray(s.inputs) || !Array.isArray(s.allowed_paths)) {
    return { ok: false, error: "code_change.spec is invalid" };
  }
  if (s.change_id !== raw.change_id) return { ok: false, error: "code_change.spec.change_id does not match" };
  if (typeof s.repo.commit !== "string" || !CODE_CHANGE_COMMIT_RE.test(s.repo.commit)) return { ok: false, error: "code_change.spec.repo.commit is invalid" };
  const repo = parseSessionRepo({ url: s.repo.url });
  if (!repo.ok) return { ok: false, error: "code_change.spec.repo.url is invalid" };
  if (typeof s.brief !== "string") return { ok: false, error: "code_change.spec.brief is invalid" };
  for (const i of s.inputs) {
    if (!isObject(i) || relativePathError(i.path) || typeof i.sha256 !== "string" || !CODE_CHANGE_SHA256_RE.test(i.sha256)
      || !intIn(i.size, 0, CODE_CHANGE_INPUT_MAX_BYTES)) {
      return { ok: false, error: "code_change.spec.inputs is invalid" };
    }
  }
  const allowed = parseAllowedPaths(s.allowed_paths);
  if (!allowed.ok) return { ok: false, error: "code_change.spec.allowed_paths is invalid" };
  const limits = parseLimits(s.limits);
  if (!limits.ok) return { ok: false, error: "code_change.spec.limits is invalid" };
  if (digestOf(s) !== raw.spec_digest) return { ok: false, error: "code_change.spec does not match its digest" };
  return { ok: true, turn: raw as unknown as CodeChangeTurn };
}

/** Brain's record of setting an attempt up and collecting its artifacts (`setup.json`). */
export interface CodeChangeSetup {
  version: 1;
  base: "checked_out" | "unavailable" | "not_reached";
  inputs: "placed" | "failed" | "not_reached";
  /** True once the patch (and the result and verification files that exist) were copied to the store. */
  collected: boolean;
  /** One line on what failed, secrets scrubbed; `""` when nothing did. */
  detail: string;
}

/** A setup record as read back; anything that is not one reads as nothing reached. */
export function parseCodeChangeSetup(raw: unknown): CodeChangeSetup {
  const none: CodeChangeSetup = { version: 1, base: "not_reached", inputs: "not_reached", collected: false, detail: "" };
  if (!isObject(raw) || raw.version !== 1) return none;
  const base = raw.base === "checked_out" || raw.base === "unavailable" ? raw.base : "not_reached";
  const inputs = raw.inputs === "placed" || raw.inputs === "failed" ? raw.inputs : "not_reached";
  const detail = typeof raw.detail === "string" ? raw.detail.slice(0, 300) : "";
  return { version: 1, base, inputs, collected: raw.collected === true && base === "checked_out", detail };
}

const SPEC_KEYS = new Set(["change_id", "repo", "brief", "inputs", "allowed_paths", "limits"]);
const REPO_KEYS = new Set(["url", "commit"]);
const INPUT_KEYS = new Set(["path", "content_base64", "sha256"]);
const LIMIT_KEYS = new Set(["max_runtime_sec", "max_patch_bytes", "max_artifact_bytes", "max_attempts"]);
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function unknownKey(o: Record<string, unknown>, allowed: Set<string>, at: string): string | null {
  for (const key of Object.keys(o)) if (!allowed.has(key)) return `${at}.${key} is not supported`;
  return null;
}

/**
 * Why `p` is not a canonical relative path, or null when it is one: no leading
 * `/`, no empty, `.` or `..` segment, no backslash, no control character, and
 * no `.git` segment (git's own directory is never an input, an output or a
 * changed path).
 */
export function relativePathError(p: unknown): string | null {
  if (typeof p !== "string") return "must be a string";
  if (p.length === 0 || p.length > CODE_CHANGE_PATH_MAX_LENGTH) {
    return `must be 1 to ${CODE_CHANGE_PATH_MAX_LENGTH} characters`;
  }
  if (CONTROL_RE.test(p) || p.includes("\\")) return "must not contain a control character or a backslash";
  if (p.startsWith("/")) return "must be relative";
  for (const seg of p.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return "must not have an empty, . or .. segment";
    if (seg === ".git") return "must not have a .git segment";
  }
  return null;
}

function intIn(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

function parseLimits(raw: unknown): { ok: true; limits: CodeChangeLimits } | { ok: false; error: string } {
  if (!isObject(raw)) return { ok: false, error: "code_change.limits must be an object with max_runtime_sec" };
  const bad = unknownKey(raw, LIMIT_KEYS, "code_change.limits");
  if (bad) return { ok: false, error: bad };
  if (!intIn(raw.max_runtime_sec, 1, APP_MAX_RUNTIME_SEC)) {
    return { ok: false, error: `code_change.limits.max_runtime_sec must be a whole number from 1 to ${APP_MAX_RUNTIME_SEC}` };
  }
  const pick = (key: keyof typeof CODE_CHANGE_DEFAULT_LIMITS, min: number, max: number) => {
    const v = raw[key];
    if (v === undefined) return { ok: true as const, v: CODE_CHANGE_DEFAULT_LIMITS[key] };
    if (!intIn(v, min, max)) return { ok: false as const, error: `code_change.limits.${key} must be a whole number from ${min} to ${max}` };
    return { ok: true as const, v };
  };
  const patch = pick("max_patch_bytes", 1, CODE_CHANGE_PATCH_MAX_BYTES);
  if (!patch.ok) return patch;
  const artifacts = pick("max_artifact_bytes", 0, CODE_CHANGE_ARTIFACTS_MAX_BYTES);
  if (!artifacts.ok) return artifacts;
  const attempts = pick("max_attempts", 1, CODE_CHANGE_MAX_ATTEMPTS);
  if (!attempts.ok) return attempts;
  return {
    ok: true,
    limits: {
      max_runtime_sec: raw.max_runtime_sec,
      max_patch_bytes: patch.v,
      max_artifact_bytes: artifacts.v,
      max_attempts: attempts.v,
    },
  };
}

function parseRepo(raw: unknown): { ok: true; repo: CodeChangeRepo } | { ok: false; error: string } {
  if (!isObject(raw)) return { ok: false, error: "code_change.repo must be an object with a url and a commit" };
  const bad = unknownKey(raw, REPO_KEYS, "code_change.repo");
  if (bad) return { ok: false, error: bad };
  if (raw.url === undefined) return { ok: false, error: "code_change.repo.url is required" };
  const parsed = parseSessionRepo({ url: raw.url });
  if (!parsed.ok) return { ok: false, error: parsed.error.replace(/^config\.repo/, "code_change.repo") };
  if (typeof raw.commit !== "string" || !CODE_CHANGE_COMMIT_RE.test(raw.commit)) {
    return { ok: false, error: "code_change.repo.commit must be a full commit id: 40 or 64 lowercase hex characters" };
  }
  return { ok: true, repo: { url: raw.url as string, commit: raw.commit } };
}

/** Two paths collide when they are equal or one is a directory of the other: both cannot be files. */
function collides(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function parseInputs(raw: unknown):
  | { ok: true; refs: CodeChangeInputRef[]; files: CodeChangeInputFile[] }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, refs: [], files: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "code_change.inputs must be an array" };
  if (raw.length > CODE_CHANGE_MAX_INPUTS) return { ok: false, error: `code_change.inputs may have at most ${CODE_CHANGE_MAX_INPUTS} files` };
  const refs: CodeChangeInputRef[] = [];
  const files: CodeChangeInputFile[] = [];
  let total = 0;
  for (const [i, item] of raw.entries()) {
    const at = `code_change.inputs[${i}]`;
    if (!isObject(item)) return { ok: false, error: `${at} must be an object with path, content_base64 and sha256` };
    const bad = unknownKey(item, INPUT_KEYS, at);
    if (bad) return { ok: false, error: bad };
    const pathError = relativePathError(item.path);
    if (pathError) return { ok: false, error: `${at}.path ${pathError}` };
    const path = item.path as string;
    if (refs.some((r) => collides(r.path, path))) return { ok: false, error: `${at}.path collides with another input` };
    if (typeof item.content_base64 !== "string" || !BASE64_RE.test(item.content_base64)) {
      return { ok: false, error: `${at}.content_base64 must be padded standard base64` };
    }
    const bytes = Buffer.from(item.content_base64, "base64");
    if (bytes.length > CODE_CHANGE_INPUT_MAX_BYTES) return { ok: false, error: `${at} is larger than ${CODE_CHANGE_INPUT_MAX_BYTES} bytes` };
    total += bytes.length;
    if (total > CODE_CHANGE_INPUTS_TOTAL_MAX_BYTES) {
      return { ok: false, error: `code_change.inputs are larger than ${CODE_CHANGE_INPUTS_TOTAL_MAX_BYTES} bytes together` };
    }
    if (typeof item.sha256 !== "string" || !CODE_CHANGE_SHA256_RE.test(item.sha256)) {
      return { ok: false, error: `${at}.sha256 must be 64 lowercase hex characters` };
    }
    const actual = sha256Hex(bytes);
    if (actual !== item.sha256) return { ok: false, error: `${at}.sha256 does not match the content` };
    refs.push({ path, sha256: actual, size: bytes.length });
    files.push({ path, sha256: actual, bytes });
  }
  return { ok: true, refs, files };
}

function parseAllowedPaths(raw: unknown): { ok: true; paths: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: "code_change.allowed_paths must be an array (empty for a change that edits nothing)" };
  if (raw.length > CODE_CHANGE_MAX_ALLOWED_PATHS) {
    return { ok: false, error: `code_change.allowed_paths may have at most ${CODE_CHANGE_MAX_ALLOWED_PATHS} entries` };
  }
  const seen = new Set<string>();
  for (const [i, entry] of raw.entries()) {
    const at = `code_change.allowed_paths[${i}]`;
    if (entry !== CODE_CHANGE_ALLOW_ALL) {
      const body = typeof entry === "string" && entry.endsWith("/") ? entry.slice(0, -1) : entry;
      const err = relativePathError(body);
      if (err) return { ok: false, error: `${at} ${err}` };
      if (/[*?[\]]/.test(body as string)) return { ok: false, error: `${at} must be a file or a directory ending in /, not a pattern` };
    }
    if (seen.has(entry as string)) return { ok: false, error: `${at} is listed twice` };
    seen.add(entry as string);
  }
  return { ok: true, paths: raw as string[] };
}

/**
 * Check a code-change request as a caller sent it. Anything not exactly the
 * documented shape is refused, including keys this version does not know.
 * The error starts with the field it is about (`code_change.<field>`) and never
 * quotes the value.
 */
export function parseCodeChangeSpec(raw: unknown): CodeChangeSpecParse {
  if (!isObject(raw)) return { ok: false, error: "code_change must be an object" };
  const bad = unknownKey(raw, SPEC_KEYS, "code_change");
  if (bad) return { ok: false, error: bad };
  if (typeof raw.change_id !== "string" || !CODE_CHANGE_ID_RE.test(raw.change_id)) {
    return { ok: false, error: "code_change.change_id must be 1 to 128 characters of letters, digits and . _ : -, starting with a letter or digit" };
  }
  const repo = parseRepo(raw.repo);
  if (!repo.ok) return repo;
  if (typeof raw.brief !== "string" || raw.brief.trim() === "") return { ok: false, error: "code_change.brief must be a non-empty string" };
  if (Buffer.byteLength(raw.brief, "utf8") > CODE_CHANGE_BRIEF_MAX_BYTES) {
    return { ok: false, error: `code_change.brief must be at most ${CODE_CHANGE_BRIEF_MAX_BYTES} bytes` };
  }
  const inputs = parseInputs(raw.inputs);
  if (!inputs.ok) return inputs;
  const allowed = parseAllowedPaths(raw.allowed_paths);
  if (!allowed.ok) return allowed;
  const limits = parseLimits(raw.limits);
  if (!limits.ok) return limits;
  const spec: CodeChangeSpec = {
    change_id: raw.change_id,
    repo: repo.repo,
    brief: raw.brief,
    inputs: inputs.refs,
    allowed_paths: allowed.paths,
    limits: limits.limits,
  };
  return { ok: true, spec, spec_digest: digestOf(spec), inputs: inputs.files };
}

// --- digests ----------------------------------------------------------------------

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * JSON with object keys sorted at every level and no whitespace, so one value
 * has one text however its keys were ordered. Only JSON values are accepted.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: a number must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  throw new TypeError(`canonicalJson: ${typeof value} is not a JSON value`);
}

/** `sha256:<hex>` of the canonical JSON of a value: the spec digest and the manifest digest. */
export function digestOf(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}

// --- allowed paths and the patch ------------------------------------------------------

/**
 * Whether a repository path may be changed. An entry ending in `/` allows
 * everything under that directory, any other entry allows exactly that file,
 * and `/` allows every path. Matching is exact and case-sensitive. A path with
 * a `.git` segment is never allowed.
 */
export function isPathAllowed(path: string, allowed: readonly string[]): boolean {
  if (relativePathError(path) !== null) return false;
  return allowed.some((entry) =>
    entry === CODE_CHANGE_ALLOW_ALL || (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
}

/** The changed paths that are not allowed, sorted and without repeats. */
export function pathViolations(paths: readonly string[], allowed: readonly string[]): string[] {
  return [...new Set(paths.filter((p) => !isPathAllowed(p, allowed)))].sort();
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A git C-quoted path (`"..."`) at the start of `s`: the path and what follows it, or null. */
function readQuoted(s: string): { path: string; rest: string } | null {
  if (!s.startsWith('"')) return null;
  const bytes: number[] = [];
  let i = 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') return { path: Buffer.from(bytes).toString("utf8"), rest: s.slice(i + 1) };
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      i += 1;
      continue;
    }
    const next = s[i + 1];
    if (next !== undefined && /[0-7]/.test(next)) {
      const oct = /^[0-7]{3}/.exec(s.slice(i + 1));
      if (!oct) return null;
      bytes.push(parseInt(oct[0], 8));
      i += 4;
      continue;
    }
    const code = next === undefined ? undefined : C_ESCAPES[next];
    if (code === undefined) return null;
    bytes.push(code);
    i += 2;
  }
  return null;
}

/** One path in an extended header line (`rename from <p>`), quoted or not. */
function headerPath(s: string): string | null {
  if (s.startsWith('"')) {
    const q = readQuoted(s);
    return q && q.rest === "" ? q.path : null;
  }
  return s === "" ? null : s;
}

/** The `a/` and `b/` paths of a `diff --git` line, or null when they cannot be told apart. */
function diffHeaderPaths(rest: string): string[] | null {
  if (rest.startsWith('"')) {
    const a = readQuoted(rest);
    if (!a || !a.rest.startsWith(" ")) return null;
    const tail = a.rest.slice(1);
    const b = tail.startsWith('"') ? readQuoted(tail) : { path: tail, rest: "" };
    if (!b || b.rest !== "") return null;
    return [a.path, b.path];
  }
  if (rest.endsWith('"')) {
    const at = rest.indexOf(' "b/');
    if (at < 0) return null;
    const b = readQuoted(rest.slice(at + 1));
    if (!b || b.rest !== "") return null;
    return [rest.slice(0, at), b.path];
  }
  // Unquoted on both sides: `a/<p> b/<p>`. With the same path on both sides the
  // split is unambiguous whatever spaces the path holds; different paths are a
  // rename or copy, and those name each path on a line of its own.
  if ((rest.length - 5) % 2 !== 0) return null;
  const n = (rest.length - 5) / 2;
  const p = rest.slice(2, 2 + n);
  return rest === `a/${p} b/${p}` ? [`a/${p}`, `b/${p}`] : null;
}

function stripSide(p: string, side: "a/" | "b/"): string | null {
  return p.startsWith(side) ? p.slice(side.length) : null;
}

/** The extended header lines git writes between `diff --git` and `---`, other than rename and copy. */
const EXTENDED_HEADER_RE = /^(old mode|new mode|deleted file mode|new file mode) [0-7]{6}$|^(similarity|dissimilarity) index \d{1,3}%$|^index [0-9a-f]+\.\.[0-9a-f]+( [0-7]{6})?$/;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
/** A line of a `GIT binary patch` block: `literal`/`delta` with a size, base85 data, or the blank line after each. */
const BINARY_LINE_RE = /^(literal|delta) \d+$|^[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]+$|^$/;

/** The path a `---`/`+++` line names after its side's prefix, `/dev/null`, or null when it cannot be read. */
function fileLinePath(value: string, side: "a/" | "b/"): string | null {
  if (value === "/dev/null") return value;
  // git ends the name with a tab when it holds a space.
  const v = value.endsWith("\t") ? value.slice(0, -1) : value;
  const p = headerPath(v);
  return p === null ? null : stripSide(p, side);
}

/**
 * Every repository path a git patch touches: both sides of each file header,
 * so a rename or a copy names its source and its destination.
 *
 * Read as strictly as `git apply` would apply it, so that what is listed is
 * what applying the patch changes: each hunk is consumed by the counts in its
 * `@@` line; outside a hunk only a `diff --git` line, the extended header
 * lines, a `GIT binary patch` block, and `---`/`+++` lines that name the
 * section's own paths (or `/dev/null`) are accepted. Anything else, or a header
 * whose paths cannot be read for certain, is an error rather than a shorter
 * list: a path that cannot be read cannot be shown to be allowed.
 */
export function patchPaths(patch: string): { ok: true; paths: string[] } | { ok: false; error: string } {
  if (patch.trim() === "") return { ok: true, paths: [] };
  const paths = new Set<string>();
  const lines = patch.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const fail = (i: number, why: string) => ({ ok: false as const, error: `patch line ${i + 1}: ${why}` });

  type Section = { line: number; a: string | null; b: string | null; minus: string | null; plus: string | null; binary: boolean };
  let section: Section | null = null;
  let hunk: { old: number; new: number } | null = null;
  // Set on the line that ends a hunk, for the `\ No newline at end of file` that may follow it.
  let hunkJustEnded = false;
  const close = (): string | null => {
    if (!section) return null;
    if (section.a === null || section.b === null) {
      return `patch line ${section.line}: the file header names two different paths and no rename or copy line names them`;
    }
    if (section.minus !== null && section.plus === null) return `patch line ${section.line}: a --- line with no +++ line`;
    return null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const afterHunk = hunkJustEnded;
    hunkJustEnded = false;
    if (hunk) {
      const c = line[0];
      if (c === "\\") continue;
      if (c === " ") { hunk.old -= 1; hunk.new -= 1; }
      else if (c === "-") hunk.old -= 1;
      else if (c === "+") hunk.new -= 1;
      else return fail(i, "a line inside a hunk that is not context, a removal or an addition");
      if (hunk.old < 0 || hunk.new < 0) return fail(i, "a hunk longer than its @@ line says");
      if (hunk.old === 0 && hunk.new === 0) { hunk = null; hunkJustEnded = true; }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      const err = close();
      if (err) return { ok: false, error: err };
      const sides = diffHeaderPaths(line.slice("diff --git ".length));
      section = { line: i + 1, a: null, b: null, minus: null, plus: null, binary: false };
      if (sides) {
        const a = stripSide(sides[0], "a/");
        const b = stripSide(sides[1], "b/");
        if (a === null || b === null) return fail(i, "a file header without a/ and b/ prefixes");
        section.a = a;
        section.b = b;
        paths.add(a);
        paths.add(b);
      }
      continue;
    }
    if (!section) return fail(i, "text before the first diff --git file header");
    if (section.binary) {
      if (!BINARY_LINE_RE.test(line)) return fail(i, "a line inside a binary patch that is not base85 data");
      continue;
    }
    if (section.plus !== null) {
      if (afterHunk && line.startsWith("\\")) continue;
      const h = HUNK_RE.exec(line);
      if (!h) return fail(i, "a line after a file's hunks that starts neither a hunk nor a file");
      hunk = { old: h[2] === undefined ? 1 : Number(h[2]), new: h[4] === undefined ? 1 : Number(h[4]) };
      if (hunk.old === 0 && hunk.new === 0) return fail(i, "an empty hunk");
      continue;
    }
    const ext = /^(rename|copy) (from|to) (.*)$/.exec(line);
    if (ext && section.minus === null) {
      const p = headerPath(ext[3]);
      if (p === null) return fail(i, `a ${ext[1]} line whose path cannot be read`);
      paths.add(p);
      if (ext[2] === "from") section.a = section.a ?? p;
      else section.b = section.b ?? p;
      continue;
    }
    if (EXTENDED_HEADER_RE.test(line) && section.minus === null) continue;
    if (line === "GIT binary patch" && section.minus === null) { section.binary = true; continue; }
    if (/^Binary files .* differ$/.test(line) && section.minus === null) continue;
    if (line.startsWith("--- ") && section.minus === null) {
      const p = fileLinePath(line.slice(4), "a/");
      if (p === null || (p !== "/dev/null" && p !== section.a)) return fail(i, "a --- line that does not name the file of its header");
      section.minus = p;
      continue;
    }
    if (line.startsWith("+++ ") && section.minus !== null) {
      const p = fileLinePath(line.slice(4), "b/");
      if (p === null || (p !== "/dev/null" && p !== section.b)) return fail(i, "a +++ line that does not name the file of its header");
      section.plus = p;
      continue;
    }
    return fail(i, "a line that is not part of a git patch");
  }
  if (hunk) return { ok: false, error: "the patch ends inside a hunk" };
  const err = close();
  if (err) return { ok: false, error: err };
  if (!section) return { ok: false, error: "the patch has no diff --git file header" };
  return { ok: true, paths: [...paths].sort() };
}

// --- outcomes ----------------------------------------------------------------------

/**
 * How an attempt ended. A closed list: no other value is sent. `changed` and
 * `no_change` are the two successes; every other value is a failure, and an
 * attempt in any of them is terminal.
 */
export const CODE_CHANGE_OUTCOMES = [
  "changed",
  "no_change",
  "path_violation",
  "patch_too_large",
  "patch_unreadable",
  "result_missing",
  "result_invalid",
  "artifacts_too_large",
  "base_unavailable",
  "input_failed",
  "artifacts_unavailable",
  "sandbox_failed",
  "agent_failed",
  "deadline",
  "cancelled",
] as const;
export type CodeChangeOutcome = (typeof CODE_CHANGE_OUTCOMES)[number];

export function isCodeChangeSuccess(outcome: CodeChangeOutcome): boolean {
  return outcome === "changed" || outcome === "no_change";
}

/** What is known when an attempt ends, from the run and from collecting its artifacts. */
export interface CodeChangeFacts {
  run: {
    status: "completed" | "failed" | "cancelled";
    /** `deadline` when the run was stopped at its time limit. */
    kill_reason?: string;
    /** The run's own failure code (`GET /v1/runs`), `""` when none. */
    failure_reason?: string;
  };
  /** Whether the working tree was put at `repo.commit`. */
  base: "checked_out" | "unavailable" | "not_reached";
  /** Whether every input file was placed with its digest. */
  inputs: "placed" | "failed" | "not_reached";
  /** Whether the patch, the result and the verification files were copied out of the sandbox. */
  collected: boolean;
  patch: { bytes: number; text: string } | null;
  result: { bytes: number; text: string } | null;
  /** Bytes of the verification files together. */
  verification_bytes: number;
}

export interface CodeChangeVerdict {
  outcome: CodeChangeOutcome;
  /** For `path_violation`: the paths outside `allowed_paths`. Empty otherwise. */
  violations: string[];
  /** A line for a person on what went wrong; `""` for a success. */
  detail: string;
}

function verdict(outcome: CodeChangeOutcome, detail = "", violations: string[] = []): CodeChangeVerdict {
  return { outcome, violations, detail };
}

/** Whether a result file is one JSON object. */
export function resultFileError(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "the result file is not JSON";
  }
  return isObject(parsed) ? null : "the result file is JSON but not an object";
}

/**
 * The outcome of an attempt. The order is the contract: an attempt that was
 * cancelled is `cancelled` even if it had written a patch, one whose sandbox
 * was never provided or that never left the queue is `sandbox_failed`, one
 * stopped at its time limit is `deadline`, and only an attempt that ran to its end is judged
 * on its artifacts. Among those, the patch is checked before the result file,
 * so a change outside the allowed paths is never reported as a missing result.
 */
export function classifyCodeChange(spec: CodeChangeSpec, f: CodeChangeFacts): CodeChangeVerdict {
  if (f.run.status === "cancelled") return verdict("cancelled");
  const failure = f.run.failure_reason ?? "";
  // A provisioning timeout reads as a `deadline` kill on the run; the time limit is not what it reached.
  if (failure.startsWith("sandbox_") || failure === "queue_timeout") return verdict("sandbox_failed", failure);
  if (f.run.kill_reason === "deadline") return verdict("deadline", `the attempt reached its limit of ${spec.limits.max_runtime_sec}s`);
  if (f.base === "unavailable") return verdict("base_unavailable", `commit ${spec.repo.commit} could not be checked out`);
  if (f.inputs === "failed") return verdict("input_failed", "the input files could not be placed with their digests");
  if (f.run.status === "failed") return verdict("agent_failed", failure);
  if (f.base !== "checked_out" || (spec.inputs.length > 0 && f.inputs !== "placed")) {
    return verdict("agent_failed", "the attempt ended before its working tree was set up");
  }
  if (!f.collected || !f.patch) return verdict("artifacts_unavailable", "the artifacts could not be copied out of the sandbox");
  if (f.patch.bytes > spec.limits.max_patch_bytes) {
    return verdict("patch_too_large", `the patch has ${f.patch.bytes} bytes, more than ${spec.limits.max_patch_bytes}`);
  }
  const touched = patchPaths(f.patch.text);
  if (!touched.ok) return verdict("patch_unreadable", touched.error);
  const violations = pathViolations(touched.paths, spec.allowed_paths);
  if (violations.length > 0) return verdict("path_violation", `${violations.length} changed path(s) are not allowed`, violations);
  if (!f.result) return verdict("result_missing", `the agent wrote no ${CODE_CHANGE_RESULT_FILE}`);
  if (f.result.bytes + f.verification_bytes > spec.limits.max_artifact_bytes) {
    return verdict("artifacts_too_large", `the result and verification files are larger than ${spec.limits.max_artifact_bytes} bytes`);
  }
  const resultError = resultFileError(f.result.text);
  if (resultError) return verdict("result_invalid", resultError);
  return verdict(touched.paths.length > 0 ? "changed" : "no_change");
}

// --- the manifest -------------------------------------------------------------------

export type CodeChangeArtifactKind = "patch" | "result" | "verification";

export interface CodeChangeArtifact {
  /** `patch.diff`, `result.json`, or `verification/<relative path>`. */
  name: string;
  kind: CodeChangeArtifactKind;
  size: number;
  sha256: string;
}

/** What an attempt left, read after its sandbox is gone. Its digest is what a caller confirms. */
export interface CodeChangeManifest {
  version: 1;
  change_id: string;
  attempt: number;
  run_id: string;
  spec_digest: string;
  base_commit: string;
  outcome: CodeChangeOutcome;
  violations: string[];
  artifacts: CodeChangeArtifact[];
}

/** Why an artifact name is not one the contract produces, or null. */
export function artifactNameError(name: string, kind: CodeChangeArtifactKind): string | null {
  if (kind === "patch") return name === CODE_CHANGE_PATCH_FILE ? null : `a patch is named ${CODE_CHANGE_PATCH_FILE}`;
  if (kind === "result") return name === CODE_CHANGE_RESULT_FILE ? null : `a result is named ${CODE_CHANGE_RESULT_FILE}`;
  const prefix = `${CODE_CHANGE_VERIFICATION_DIR}/`;
  if (!name.startsWith(prefix)) return `a verification file is named ${prefix}<path>`;
  const err = relativePathError(name.slice(prefix.length));
  return err ? `a verification file path ${err}` : null;
}

export function manifestDigest(m: CodeChangeManifest): string {
  return digestOf(m);
}

// --- retention ------------------------------------------------------------------------

/**
 * Where an attempt's artifacts are. `held` from the end of the attempt until
 * the caller confirms it has persisted them (`released`) or the hold reaches
 * `hold_until` (`expired`); only then may they be collected. An attempt that
 * has not ended has no artifacts to hold.
 */
export type CodeChangeRetention =
  | { state: "held"; hold_until: string }
  | { state: "released"; released_at: string }
  | { state: "expired"; hold_until: string };

/** The retention as of `now`: a hold past its `hold_until` reads `expired`. */
export function retentionAt(r: CodeChangeRetention, now: Date): CodeChangeRetention {
  if (r.state === "held" && Date.parse(r.hold_until) <= now.getTime()) return { state: "expired", hold_until: r.hold_until };
  return r;
}

export type CodeChangeReleaseDecision =
  | { action: "release" }
  | { action: "already_released" }
  | { action: "refuse"; error: "digest_mismatch" | "expired" | "not_terminal" };

/**
 * A caller's confirmation that it persisted an attempt's artifacts. It names
 * the manifest digest it persisted, so a confirmation for other bytes than the
 * ones held releases nothing. Repeating a confirmation that already released
 * is not an error.
 */
export function decideRelease(
  r: CodeChangeRetention | null, held: string | null, presented: string, now: Date,
): CodeChangeReleaseDecision {
  if (r === null || held === null) return { action: "refuse", error: "not_terminal" };
  if (presented !== held) return { action: "refuse", error: "digest_mismatch" };
  const at = retentionAt(r, now);
  if (at.state === "released") return { action: "already_released" };
  if (at.state === "expired") return { action: "refuse", error: "expired" };
  return { action: "release" };
}

// --- retry and cancel -----------------------------------------------------------------

export interface CodeChangeAttemptState {
  attempt: number;
  /** null while the attempt has not ended. */
  outcome: CodeChangeOutcome | null;
}

export type CodeChangeRetryDecision =
  | { ok: true; attempt: number }
  | { ok: false; error: "attempt_running" | "already_succeeded" | "attempts_exhausted" | "spec_changed" };

/**
 * Whether a change may have another attempt. A retry runs the same spec:
 * the caller names the spec digest it means, and a different one is refused
 * rather than taken as a new request. The attempt keeps the change's id and
 * limits, gets the next number and a run of its own; a cancelled attempt
 * counts against `max_attempts` like any other.
 */
export function decideRetry(
  spec: CodeChangeSpec, specDigest: string, attempts: readonly CodeChangeAttemptState[], presentedDigest: string,
): CodeChangeRetryDecision {
  if (presentedDigest !== specDigest) return { ok: false, error: "spec_changed" };
  const last = attempts.reduce<CodeChangeAttemptState | null>((m, a) => (!m || a.attempt > m.attempt ? a : m), null);
  if (last && last.outcome === null) return { ok: false, error: "attempt_running" };
  if (last && isCodeChangeSuccess(last.outcome as CodeChangeOutcome)) return { ok: false, error: "already_succeeded" };
  if (attempts.length >= spec.limits.max_attempts) return { ok: false, error: "attempts_exhausted" };
  return { ok: true, attempt: (last?.attempt ?? 0) + 1 };
}

export type CodeChangeCancelDecision = { action: "cancel"; attempt: number } | { action: "already_terminal" };

/** A cancel stops the attempt that is running; with none running there is nothing to stop, and that is not an error. */
export function decideCancel(attempts: readonly CodeChangeAttemptState[]): CodeChangeCancelDecision {
  const running = attempts.find((a) => a.outcome === null);
  return running ? { action: "cancel", attempt: running.attempt } : { action: "already_terminal" };
}
