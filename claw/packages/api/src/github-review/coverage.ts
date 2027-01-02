// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Coverage as data, not as a promise: on the deep review every changed file the review can read gets a conclusion in
 * `gh_review_submit` (`coverage`: reviewed, or skipped and why), and the service checks the list against the pull request's files.
 * A file with no conclusion refuses the review (nothing is posted); a skipped file is named in the posted body and an approval is
 * refused. Files there is nothing to read in (a lock file, a binary, a diff GitHub did not send, a Git LFS pointer) are not asked
 * for. The idea is the coverage manifest of alibaba/open-code-review (`agent.go` registerCoverage/finalizeManifest).
 *
 * A pull request of hundreds of files would need hundreds of entries, more than a model can write in one call. So a conclusion may also
 * be one entry for a group of files, `{ group: "tests/**", status, note }`, where the group is a glob or a directory. Only files that
 * are no product code may be concluded that way ({@link groupKind}: tests, generated, vendored, documentation and lock files, and never
 * what decides who controls the repository or is released, such as workflows and Dockerfiles): a group that covers any other changed file is
 * refused, so the core code is always concluded file by file. A group is a conclusion like any
 * other: reviewed lets an approval through, skipped stops it.
 */
import { createHash } from "node:crypto";
import { isReviewInstructionPath } from "./repo-skill.js";
import { LOCKS, diffNotSent, isControlPath, isManifestPath, isReleasePath, type RiskFile } from "./risk.js";
import { isDoc, isTest } from "./risk-signals.js";

export interface CoverageEntry { path: string; status: "reviewed" | "skipped"; note: string }

/** A group entry as it was accepted: `files` is how many files that need a conclusion this group is the conclusion of. */
export interface CoverageGroupResult { group: string; status: "reviewed" | "skipped"; note: string; files: number }

export interface CoverageCheck {
  /** The digest of the change the coverage was read against ({@link CoveragePlan.digest}). */
  digest: string;
  /** The entries that were read, as they are kept: a path or a group as {@link parseGroup} gave it, the status, and the note clipped. */
  entries: Array<{ path?: string; group?: string; status: "reviewed" | "skipped"; note: string }>;
  /** Files that need a conclusion and have none, of their own or from a group. */
  missing: string[];
  /** Files the review says it skipped, one by one, with why. The files of a skipped group are counted in {@link coverageSkipped}, not listed here. */
  skipped: Array<{ path: string; note: string }>;
  /** The groups that were accepted, in the order of their patterns. */
  groups: CoverageGroupResult[];
  /** Groups that were not accepted, and why: they conclude on nothing. */
  refused: Array<{ group: string; reason: string; count?: number; files?: string[] }>;
  /**
   * Entries that name a changed file or a group and could not be read (no status, a group with no note, a path and a group in one entry):
   * what they said is not known, so they count as skipped, and an approval is refused until they are fixed. A group's files cannot be quietly
   * taken as reviewed by another group because the entry that skipped them was dropped.
   */
  unread: Array<{ entry: string; reason: string }>;
  /** Files with nothing to read, and why: they need no conclusion. */
  exempt: Array<{ path: string; why: string }>;
  /** Entries that name no changed file, or are malformed. */
  problems: string[];
}

/** What the changed files need, worked out once: the files that need a conclusion, the ones that do not, and the files that were moved. */
export interface CoveragePlan {
  required: string[];
  exempt: Array<{ path: string; why: string }>;
  /** A file that was renamed or copied, with the path it came from: what a group may cover is judged by both ends. */
  previous: Record<string, string>;
  /** A digest of the files and their diffs the plan was made from: conclusions sent ahead are of that change, and of no other with the same head commit. */
  digest: string;
}

type FileLike = Pick<RiskFile, "path" | "patch" | "previousPath">;

/** The files a review must conclude on, and the ones it need not (nothing to read in them). */
export function coverageFiles(files: readonly FileLike[]): { required: string[]; exempt: CoverageCheck["exempt"] } {
  const required: string[] = [];
  const exempt: CoverageCheck["exempt"] = [];
  for (const f of files) {
    if (LOCKS.test(f.path)) exempt.push({ path: f.path, why: "lock file" });
    else if (diffNotSent(f)) exempt.push({ path: f.path, why: "no diff to read (binary, too large or a Git LFS pointer)" });
    else required.push(f.path);
  }
  return { required, exempt };
}

export function coveragePlan(files: readonly FileLike[]): CoveragePlan {
  const previous: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const f of files) if (f.previousPath !== undefined && f.previousPath !== f.path) previous[f.path] = f.previousPath;
  const digest = createHash("sha256").update(JSON.stringify(files.map((f) => [f.path, f.previousPath ?? null, f.patch ?? null]))).digest("hex").slice(0, 32);
  return { ...coverageFiles(files), previous, digest };
}

/** Where a file was moved from, if it was: only an own entry of the map counts (a file called `constructor` has not been moved from a function). */
export function previousOf(plan: Pick<CoveragePlan, "previous">, path: string): string | undefined {
  return Object.hasOwn(plan.previous, path) ? plan.previous[path] : undefined;
}

// ---------------------------------------------------------------------------------------------------------- what may be grouped

export type GroupKind = "lock" | "generated" | "vendored" | "test" | "docs";

/**
 * What a documentation file is, once it is in a docs directory (or is named like one): words and pictures. Anything else there, a script, a
 * program, a Makefile or a Dockerfile, a manifest or any other configuration (json, yaml, toml), is something that is run or read by a
 * tool, and is read as what it is. A list of what is documentation, and not of what is not, so that a kind of file nobody thought of is read
 * file by file.
 */
const DOC_EXTENSIONS: ReadonlySet<string> = new Set([
  "md", "mdx", "markdown", "rst", "txt", "adoc", "org", "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "pdf", "drawio", "puml", "html",
]);
const DOC_NAMES: ReadonlySet<string> = new Set(["readme", "changelog", "contributing", "authors", "notice"]);

function isDocumentFile(base: string): boolean {
  const dot = base.lastIndexOf(".");
  return dot < 0 ? DOC_NAMES.has(base) : DOC_EXTENSIONS.has(base.slice(dot + 1));
}

/**
 * What a test runner loads by itself and what sets it up: a conftest, a runner's configuration, a global setup. It is not a test, it decides
 * which tests run and how, and a change to it is read as what it is, in a test directory too.
 */
const HARNESS_NAMES: ReadonlySet<string> = new Set([
  "conftest.py", "pytest.ini", "tox.ini", "noxfile.py", "setup.cfg", "phpunit.xml", "phpunit.xml.dist", "testng.xml", "spec_helper.rb", "rails_helper.rb", "test_helper.rb",
]);
const HARNESS_PREFIXES: readonly string[] = [
  "jest.config.", "jest.setup.", "vitest.config.", "vitest.setup.", "vitest.workspace.", "playwright.config.", "cypress.config.", "karma.conf.", "wdio.conf.",
  "setuptests.", "setup-tests.", "globalsetup.", "global-setup.", "globalteardown.", "global-teardown.", "test_helper.", ".mocharc", "setup.", "teardown.",
];
/** Configuration formats: in a test directory they configure the tests or what they run on, unless they are the data of a test. */
const CONFIG_EXTENSIONS: ReadonlySet<string> = new Set(["json", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "properties", "env"]);
const FIXTURE_DIRS: ReadonlySet<string> = new Set(["fixtures", "fixture", "testdata", "__fixtures__", "__snapshots__", "__mocks__", "snapshots", "golden", "data"]);

/** The name of a file that configures a build, a compiler or a test runner, wherever it sits: read as what it is, whatever directory it is in. */
function isConfigurationName(base: string): boolean {
  return HARNESS_NAMES.has(base) || HARNESS_PREFIXES.some((p) => base.startsWith(p)) || base.includes(".config.") || base.includes(".conf.") || base.startsWith("tsconfig") || base.startsWith("jsconfig");
}

/** A file of a test directory that configures the tests, or what they run on, and is no test: read as what it is. */
function isTestConfiguration(base: string, dirs: readonly string[]): boolean {
  if (isConfigurationName(base)) return true;
  if (dirs.some((d) => FIXTURE_DIRS.has(d))) return false;
  const dot = base.lastIndexOf(".");
  return base.startsWith(".") || (dot > 0 && CONFIG_EXTENSIONS.has(base.slice(dot + 1)));
}

const GENERATED_DIRS: ReadonlySet<string> = new Set(["generated", "__generated__", "__snapshots__"]);
const VENDORED_DIRS: ReadonlySet<string> = new Set(["vendor", "vendored", "third_party", "third-party", "thirdparty", "node_modules", "bower_components", "godeps"]);
/** The endings of what a tool writes: protocol buffers, minified bundles and their maps, a test runner's snapshots. */
const GENERATED_ENDINGS: readonly string[] = [".pb.go", ".pb.ts", ".pb.js", "_pb2.py", "_pb2.pyi", "_pb2_grpc.py", ".min.js", ".min.css", ".js.map", ".css.map", ".snap"];
/** Names a generator gives its output: `routeTree.gen.ts`, `types.generated.ts`, `zz_generated.deepcopy.go`. */
const GENERATED_INFIXES: readonly string[] = [".gen.", ".generated."];

function kindOfPath(path: string): GroupKind | null {
  // What decides who controls the repository, what is released or deployed, or what the reviewing model and other agents are told, is read
  // file by file, whatever it is called: a lock file in a release directory too.
  if (isControlPath(path) || isReviewInstructionPath(path) || isReleasePath(path)) return null;
  if (LOCKS.test(path)) return "lock";
  const lower = path.toLowerCase();
  const parts = lower.split("/");
  const base = parts[parts.length - 1] ?? "";
  const dirs = parts.slice(0, -1);
  // Vendored code is another project's: its manifests are its own. Any other manifest, and the configuration of a build, a compiler or a test
  // runner, says what is installed or built, and is read as what it is wherever it sits (a generated, a test or a docs directory).
  if (dirs.some((d) => VENDORED_DIRS.has(d))) return "vendored";
  if (isManifestPath(path) || isConfigurationName(base)) return null;
  if (dirs.some((d) => GENERATED_DIRS.has(d)) || GENERATED_ENDINGS.some((e) => base.endsWith(e)) || GENERATED_INFIXES.some((i) => base.includes(i)) || base.startsWith("zz_generated.")) return "generated";
  // The risk rules' own reading of what is a test and what is documentation (risk-signals.ts), so that a file is the same kind to both.
  if (isTest(path)) return isTestConfiguration(base, dirs) ? null : "test";
  if (isDoc(path) && isDocumentFile(base)) return "docs";
  return null;
}

/**
 * What kind of file a path is, when it is one a group may conclude on, else null (product code, configuration, CI: it needs its own entry).
 * A file that was moved is judged by both of its paths, so source code cannot be hidden by renaming it into a test directory.
 */
export function groupKind(path: string, previousPath?: string): GroupKind | null {
  const kind = kindOfPath(path);
  if (kind === null) return null;
  return previousPath !== undefined && previousPath !== path && kindOfPath(previousPath) === null ? null : kind;
}

// ---------------------------------------------------------------------------------------------------------- group patterns

const MAX_GROUP_CHARS = 200;
/** The most groups one review concludes with: a few kinds of file, not a way of writing one entry per file. Each is matched against every changed file. */
export const MAX_GROUPS = 50;
const GROUP_REFUSED_CHARS = /[\\{}[\]!]/;
const hasWildcard = (s: string): boolean => s.includes("*") || s.includes("?");

/**
 * A group as the model wrote it, read to its pattern: a glob over a changed file's whole path from the repository root, where `*` is any
 * run of characters inside one directory level, `?` one such character and a segment `**` any number of levels (at least one when it is
 * the last). A name without wildcards, or ending in `/`, is that directory and everything below it. Nothing else is special: no braces,
 * classes or negation, so an extension list is one group per extension.
 *
 * `name` is a name without wildcards and without a `/` at its end, as written: where it is a changed file the group is that one file
 * ({@link checkCoveragePlan}), which only the caller knows.
 */
export function parseGroup(raw: unknown): { ok: true; pattern: string; name?: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "a group is a text" };
  let text = raw.trim();
  while (text.startsWith("./")) text = text.slice(2);
  if (!text) return { ok: false, error: "the group is empty" };
  if (text.length > MAX_GROUP_CHARS) return { ok: false, error: `a group is at most ${MAX_GROUP_CHARS} characters` };
  if (GROUP_REFUSED_CHARS.test(text) || [...text].some((c) => c.charCodeAt(0) < 32)) {
    return { ok: false, error: "only * ** and ? are special in a group: no braces, classes, negation or escapes (one group per extension)" };
  }
  const segments = text.replace(/^\/+/, "").split("/");
  const slashEnded = segments[segments.length - 1] === "";
  if (slashEnded) segments.pop();
  if (segments.length === 0) return { ok: false, error: "the group is empty" };
  if (segments.some((s) => s === "" || s === "." || s === "..")) return { ok: false, error: "a group names a path from the repository root: no empty, . or .. parts" };
  if (segments.some(hasWildcard)) return { ok: true, pattern: segments.join("/") };
  const name = segments.join("/");
  return { ok: true, pattern: `${name}/**`, ...(slashEnded ? {} : { name }) };
}

/**
 * The work a read of a list of groups may do, in steps of the matcher: a group is matched against every changed file, whose paths a pull
 * request's author writes, and the groups are written by a model that reads what that author wrote. A pattern and a path that make the walk
 * cost its worst (many `*` against a long run of one character) cost a bounded number of steps in all, after which the group that was being
 * matched is refused ({@link checkCoveragePlan}), so that no list can hold the API's process for long.
 */
export const MATCH_STEPS = 30_000_000;
export interface MatchBudget { steps: number }

/** Whether `name` matches `pattern` (`*` and `?` only), without backtracking beyond the last `*`; false, and the budget below zero, when the work is over. */
function segmentMatches(pattern: string, name: string, budget?: MatchBudget): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (budget && --budget.steps < 0) return false;
    const c = pattern[p];
    if (c === "*") { star = p++; resume = n; continue; }
    if (c !== undefined && (c === "?" || c === name[n])) { p++; n++; continue; }
    if (star < 0) return false;
    p = star + 1;
    n = ++resume;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether a path is in a group, by its parsed pattern ({@link parseGroup}). With a budget, the work is counted; over it, false. */
export function matchGroup(pattern: string, path: string, budget?: MatchBudget): boolean {
  const pat = pattern.split("/");
  const parts = path.split("/");
  if (budget && (budget.steps -= pat.length * (parts.length + 1)) < 0) return false;
  // reach[j] after pattern segment i: whether the first j path segments can be what the first i pattern segments match.
  let reach: boolean[] = Array.from({ length: parts.length + 1 }, (_, j) => j === 0);
  for (let i = 0; i < pat.length; i++) {
    const seg = pat[i] as string;
    const next: boolean[] = new Array(parts.length + 1).fill(false);
    if (seg === "**") {
      // Any number of levels; the last `**` takes at least one, so that `docs/**` is what is in docs and not a file called docs.
      const atLeastOne = i === pat.length - 1;
      for (let j = 0; j <= parts.length; j++) {
        next[j] = atLeastOne ? j > 0 && (reach[j - 1] === true || next[j - 1] === true) : reach[j] === true || (j > 0 && next[j - 1] === true);
      }
    } else {
      for (let j = 1; j <= parts.length; j++) next[j] = reach[j - 1] === true && segmentMatches(seg, parts[j - 1] as string, budget);
    }
    reach = next;
  }
  return reach[parts.length] === true;
}

// ---------------------------------------------------------------------------------------------------------- reading a list

const GROUP_FILES_SHOWN = 20;

/** Reads `coverage` as the model passed it (files and groups), against the files that need a conclusion. */
export function checkCoverage(files: readonly FileLike[], raw: unknown, steps: number = MATCH_STEPS): CoverageCheck {
  return checkCoveragePlan(coveragePlan(files), raw, steps);
}

/** `steps` is the work the groups may cost in all ({@link MATCH_STEPS}); a test passes less. */
export function checkCoveragePlan(plan: CoveragePlan, raw: unknown, steps: number = MATCH_STEPS): CoverageCheck {
  const { required, exempt } = plan;
  const known = new Set([...required, ...exempt.map((x) => x.path)]);
  const problems: string[] = [];
  const seen = new Map<string, CoverageEntry>();
  const asked = new Map<string, { group: string; status: "reviewed" | "skipped"; note: string }>();
  const refused: CoverageCheck["refused"] = [];
  const entries: CoverageCheck["entries"] = [];
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) problems.push("coverage must be a list");
  const unread: CoverageCheck["unread"] = [];
  (Array.isArray(raw) ? raw : []).forEach((e, i) => {
    const item = (e ?? {}) as Record<string, unknown>;
    const path = typeof item.path === "string" ? item.path.trim() : "";
    const group = typeof item.group === "string" ? item.group.trim() : "";
    const status = item.status;
    const note = typeof item.note === "string" ? item.note.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    // An entry that is dropped is a problem; one that names a changed file or a group is also said not to be known (`unread`).
    const dropped = (reason: string, entry: string, names: boolean): void => {
      problems.push(`coverage ${i}: ${reason}`);
      if (names) unread.push({ entry, reason });
    };
    if (!path && !group) { problems.push(`coverage ${i}: a path or a group, and a status of reviewed or skipped, are required`); return; }
    if (status !== "reviewed" && status !== "skipped") { dropped("a status of reviewed or skipped is required", group || path, group !== "" || known.has(path)); return; }
    if (path && group) { dropped("give a path or a group, not both", `${path} and ${group}`, true); return; }
    if (group) {
      const parsed = parseGroup(group);
      if (!parsed.ok) { refused.push({ group, reason: parsed.error }); return; }
      // A changed file named as a group (CHANGELOG.md) is a group of that file, judged by its kind like any other. Read as a directory it
      // matched nothing, and a third of the reviews were sent twice for it.
      const pattern = parsed.name !== undefined && known.has(parsed.name) ? parsed.name : parsed.pattern;
      if (!note) { dropped(`say how the group ${pattern} was covered (note)`, pattern, true); return; }
      if (!asked.has(pattern) && asked.size >= MAX_GROUPS) { refused.push({ group: pattern, reason: `at most ${MAX_GROUPS} groups in a review` }); return; }
      asked.set(pattern, { group: pattern, status, note });
      entries.push({ group: pattern, status, note });
      return;
    }
    if (!known.has(path)) { problems.push(`coverage ${i}: ${path} is not a changed file of this pull request`); return; }
    if (status === "skipped" && !note) { dropped(`say why ${path} was skipped (note)`, path, true); return; }
    seen.set(path, { path, status, note });
    entries.push({ path, status, note });
  });
  // A group covers only what is no product code, and something: judged against every changed file it matches, those that need no conclusion too.
  const everything = [...required, ...exempt.map((x) => x.path)];
  const accepted: Array<{ group: string; status: "reviewed" | "skipped"; note: string; files: number; matched: ReadonlySet<string> }> = [];
  const budget: MatchBudget = { steps };
  for (const g of [...asked.values()].sort((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : 0))) {
    const matched = everything.filter((p) => matchGroup(g.group, p, budget));
    if (budget.steps < 0) { refused.push({ group: g.group, reason: "matching it against the files of this change costs too much: narrow it" }); continue; }
    if (matched.length === 0) { refused.push({ group: g.group, reason: "matches no changed file" }); continue; }
    const core = matched.filter((p) => groupKind(p, previousOf(plan, p)) === null);
    if (core.length > 0) {
      refused.push({
        group: g.group, count: core.length, files: core.slice(0, GROUP_FILES_SHOWN),
        reason: `covers ${core.length} changed ${core.length === 1 ? "file" : "files"} that ${core.length === 1 ? "is" : "are"} not tests, generated, vendored, documentation or lock files: those are concluded one by one, so name the files of this group that are of those kinds, or narrow the group`,
      });
      continue;
    }
    accepted.push({ ...g, files: 0, matched: new Set(matched) });
  }
  const missing: string[] = [];
  for (const p of required) {
    if (seen.has(p)) continue;
    // Of the groups a file is in, one that skipped it decides; else the first.
    const inGroups = accepted.filter((g) => g.matched.has(p));
    const decided = inGroups.find((g) => g.status === "skipped") ?? inGroups[0];
    if (decided) decided.files++;
    else missing.push(p);
  }
  return {
    digest: plan.digest,
    entries,
    missing,
    skipped: [...seen.values()].filter((e) => e.status === "skipped").map((e) => ({ path: e.path, note: e.note })),
    groups: accepted.map((g) => ({ group: g.group, status: g.status, note: g.note, files: g.files })),
    refused,
    unread,
    exempt,
    problems,
  };
}

/** How many files that need a conclusion were skipped (one by one, or as the files of a skipped group), and entries that could not be read, which count as skipped. */
export function coverageSkipped(c: CoverageCheck): number {
  return coverageSkippedFiles(c) + c.unread.length;
}

function coverageSkippedFiles(c: CoverageCheck): number {
  return c.skipped.length + c.groups.filter((g) => g.status === "skipped").reduce((n, g) => n + g.files, 0);
}

const GROUP_LINES_SHOWN = 25;
const groupLine = (g: CoverageGroupResult, quoted: string): string => `- ${quoted} (${g.files} ${g.files === 1 ? "file" : "files"}): ${g.note}`;

/**
 * What the posted body says of the coverage: nothing when every file that needs a conclusion was reviewed one by one; the files
 * and groups that were not reviewed; and the groups that were, since a group is a lighter reading than a file's own entry.
 */
export function coverageText(c: CoverageCheck, requiredCount: number): string {
  const skipped = coverageSkipped(c);
  const skippedFiles = coverageSkippedFiles(c);
  const skippedGroups = c.groups.filter((g) => g.status === "skipped" && g.files > 0);
  const reviewedGroups = c.groups.filter((g) => g.status === "reviewed" && g.files > 0);
  const parts: string[] = [];
  if (skipped > 0) {
    const lines = [
      ...c.skipped.map((s) => `- \`${s.path}\`: ${s.note}`),
      ...skippedGroups.slice(0, GROUP_LINES_SHOWN).map((g) => groupLine(g, `group \`${g.group}\``)),
      ...(skippedGroups.length > GROUP_LINES_SHOWN ? [`- and ${skippedGroups.length - GROUP_LINES_SHOWN} more groups`] : []),
      ...c.unread.slice(0, GROUP_LINES_SHOWN).map((u) => `- \`${u.entry}\`: not known (${u.reason})`),
    ];
    parts.push(`**Not reviewed** (${requiredCount - skippedFiles} of ${requiredCount} changed files were):\n${lines.join("\n")}`);
  }
  if (reviewedGroups.length > 0) {
    const files = reviewedGroups.reduce((n, g) => n + g.files, 0);
    const lines = [
      ...reviewedGroups.slice(0, GROUP_LINES_SHOWN).map((g) => groupLine(g, `\`${g.group}\``)),
      ...(reviewedGroups.length > GROUP_LINES_SHOWN ? [`- and ${reviewedGroups.length - GROUP_LINES_SHOWN} more groups`] : []),
    ];
    parts.push(`**Reviewed as groups** (${files} of ${requiredCount} changed files, the rest one by one):\n${lines.join("\n")}`);
  }
  return parts.join("\n\n");
}
