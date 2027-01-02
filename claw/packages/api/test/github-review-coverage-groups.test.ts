// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The deep review's coverage for a large pull request: a path group instead of one entry per file, and a review sent in several calls.
 *
 *   U  the unit pieces of coverage.ts: which paths may be grouped, what a group pattern matches, how a list with groups is read
 *   S  through the service: gh_review_add_coverage keeps a run's coverage, comments and notes, gh_review_submit uses them
 *
 * A 380-file and a 700-file pull request are made here as the review of #979 met them: most of the files are tests.
 */
import assert from "node:assert/strict";
import test, { after, afterEach, describe } from "node:test";
import {
  checkCoverage, coverageFiles, coveragePlan, coverageSkipped, coverageText, groupKind, matchGroup, parseGroup, previousOf,
} from "../src/github-review/coverage.js";
import { beginReview, endReview, readDraft, renewBusy, writeDraft } from "../src/github-review/review-draft.js";
import { reviewDigest } from "../src/github-review/store.js";
import { HEAD, type FakeFile } from "./support/fake-github.js";
import { PR, closeShared, reviewEnv, type ReviewEnv } from "./support/review-env.js";

const PATCH = "@@ -1,2 +1,3 @@\n a\n+b\n c";
const file = (path: string, extra: Partial<FakeFile> = {}): FakeFile => ({ filename: path, status: "modified", additions: 1, deletions: 0, patch: PATCH, ...extra });
const changed = (...paths: string[]) => paths.map((p) => ({ path: p, patch: PATCH }));

describe("U coverage groups", () => {
  test("U1 which paths may be grouped: tests, generated, vendored, documentation and lock files; never source, configuration or CI, and never a file moved from one", () => {
    const grouped: Array<[string, string]> = [
      ["tests/unit/a.test.ts", "test"], ["claw/packages/api/test/support/x.ts", "test"], ["pkg/a_test.go", "test"], ["src/__mocks__/m.ts", "test"],
      ["docs/guide/a.md", "docs"], ["README.md", "docs"], ["CHANGELOG.md", "docs"],
      ["api/v1/svc.pb.go", "generated"], ["gen/x_pb2.py", "generated"], ["web/routeTree.gen.ts", "generated"], ["dist/app.min.js", "generated"],
      ["pkg/zz_generated.deepcopy.go", "generated"], ["web/generated/api.ts", "generated"], ["src/__snapshots__/a.test.ts.snap", "generated"],
      ["third_party/lib/x.c", "vendored"], ["go/vendor/github.com/a/b/c.go", "vendored"], ["web/node_modules/x/index.js", "vendored"],
      ["package-lock.json", "lock"], ["a/b/go.sum", "lock"],
    ];
    for (const [path, kind] of grouped) assert.equal(groupKind(path), kind, path);
    for (const path of [
      "src/app.ts", ".github/workflows/ci.yml", "Dockerfile", "deploy/values.yaml", "claw/packages/api/src/github-review/service.ts", "scripts/release.sh",
      "src/vendorish.ts", "src/generated_names.ts", "src/mod/testing.ts", "Makefile", "package.json", "src/db/migrations/001.sql",
      // What decides who controls the repository is never a test or a document, whatever it is called.
      ".github/workflows/unit-test.yml", ".github/actions/e2e/action.yml", ".github/scripts/docs.sh", ".github/CODEOWNERS", "CODEOWNERS", "SECURITY.md",
      "LICENSE", "AGENTS.md", "tests/CLAUDE.md", ".claude/skills/pr-review/SKILL.md", ".github/claw-review.yml", "Jenkinsfile",
      // An action's definition is one wherever a workflow runs it from (`uses: ./tests/ci/setup`), as `controlPathsChanged` reads it.
      "tests/ci/setup/action.yml", "docs/ci/setup/action.yaml", "web/generated/ci/action.yml", "third_party/ci/setup/action.yaml",
      // A script or a program is code even where the name reads like a document or the directory is for them.
      "docs/build.sh", "docs/examples/demo.py", "src/license_check.go", "src/notice.ts", "src/readme_parser.go",
      // What is built or released is read as what it is, in a docs or a test directory too, and so is a kind of file nobody listed as a document.
      "docs/Makefile", "docs/Dockerfile", "tests/Dockerfile", "tests/Makefile", "tests/e2e/deploy.sh", "docs/examples/main.tf", "docs/examples/Jenkinsfile", "docs/tool",
      "vendor/github.com/a/b/Makefile", "docs/archive.tar.gz",
      // What a test runner loads by itself, or is set up by, decides which tests run: it is not a test.
      "tests/conftest.py", "tests/unit/conftest.py", "test/pytest.ini", "tests/tox.ini", "tests/jest.config.js", "tests/vitest.config.ts", "test/jest.setup.ts", "tests/setupTests.ts",
      "tests/e2e/playwright.config.ts", "tests/global-setup.ts", "spec/spec_helper.rb", "spec/rails_helper.rb", "tests/.mocharc.json", "tests/phpunit.xml",
      "test/setup.js", "tests/setup.ts", "tests/unit/teardown.ts",
      // A lock file in a release or control directory is read there as what the directory is.
      "deploy/component/uv.lock", "deploy/uv.lock", ".github/actions/setup/package-lock.json",
      // A manifest is a manifest in a generated directory too; only vendored code's own are its own.
      "generated/pkg/package.json", "api/generated/go.mod", "web/__generated__/package.json",
      // So is the configuration of a build, a compiler or a test runner, wherever it sits.
      "generated/tsconfig.json", "api/generated/jest.config.js", "web/__generated__/webpack.config.ts", "docs/vite.config.ts",
      // The configuration of the tests and of what they run on: a compiler's, a linter's, a transpiler's, a service they start, a dotfile.
      "tests/tsconfig.json", "tests/tsconfig.base.json", "tests/jsconfig.json", "tests/e2e/docker-compose.yml", "tests/.babelrc", "tests/.eslintrc.json", "test/babel.config.js", "tests/eslint.config.mjs",
      "tests/openapi.yaml", "tests/settings.ini", "tests/webpack.config.js", "tests/.env.test",
      // A manifest says what is installed or built, and configuration is read by a tool: neither is words, in a docs or a test directory too.
      "docs/package.json", "docs/examples/go.mod", "tests/package.json", "tests/e2e/pyproject.toml", "docs/mkdocs.yml", "docs/docker-compose.yaml", "docs/config.toml", "docs/examples/demo.json",
    ]) assert.equal(groupKind(path), null, path);
    // (a manifest inside vendored code is that code's own)
    assert.equal(groupKind("vendor/github.com/a/b/go.mod"), "vendored");
    assert.deepEqual(
      ["docs/guide.md", "docs/diagram.svg", "tests/run.sh", "tests/fixtures/data.json", "tests/unit/test_login.py", "tests/helpers.py", "tests/data/cases.yaml", "tests/testdata/in.xml", "tests/__snapshots__/a.snap"].map((p) => groupKind(p)),
      ["docs", "docs", "test", "test", "test", "test", "test", "test", "generated"], "configuration formats are the data of a test only in a directory of fixtures");
    // A move is judged by both ends: a source file renamed into tests/ is still a source file.
    assert.equal(groupKind("tests/moved.test.ts", "src/core.ts"), null);
    assert.equal(groupKind("docs/new.md", "docs/old.md"), "docs");
  });

  test("U2 a group is a glob or a directory: * stays in a segment, ** crosses them, a bare or slash-ended name is the directory", () => {
    const ok = (raw: string) => { const g = parseGroup(raw); assert.equal(g.ok, true, raw); return (g as { pattern: string }).pattern; };
    assert.equal(ok("tests/**"), "tests/**");
    assert.equal(ok("tests"), "tests/**");
    assert.equal(ok("tests/"), "tests/**");
    assert.equal(ok("./docs/"), "docs/**");
    assert.equal(ok("**/*.test.ts"), "**/*.test.ts");
    for (const bad of ["", "   ", "../x/**", "a//b", "src/{a,b}/**", "src/[ab].ts", "a\\b", "!tests/**", "x".repeat(201), "a/./b/**"]) assert.equal(parseGroup(bad).ok, false, JSON.stringify(bad));
    const m = (pattern: string, path: string) => matchGroup(ok(pattern), path);
    assert.deepEqual(["tests/a.ts", "tests/x/y/z.ts"].map((p) => m("tests/**", p)), [true, true]);
    assert.deepEqual(["tests", "src/tests/a.ts", "tests-extra/a.ts"].map((p) => m("tests/**", p)), [false, false, false], "a directory, not a prefix, and not a file of that name");
    assert.deepEqual(["a.test.ts", "x/y/a.test.ts", "a.test.tsx"].map((p) => m("**/*.test.ts", p)), [true, true, false]);
    assert.deepEqual(["src/a/gen.ts", "src/a/b/gen.ts"].map((p) => m("src/*/gen.ts", p)), [true, false]);
    assert.deepEqual(["src/gen.ts", "src/a/b/gen.ts"].map((p) => m("src/**/gen.ts", p)), [true, true]);
    assert.deepEqual(["docs/a.md", "docs/ab.md"].map((p) => m("docs/?.md", p)), [true, false]);
    assert.deepEqual(["README.md", "docs/README.md"].map((p) => m("*.md", p)), [true, false], "anchored at the root, like a glob");
    // The walk never backtracks without bound.
    const hard = ok(`${"a*".repeat(30)}b`);
    const started = Date.now();
    assert.equal(matchGroup(hard, "a".repeat(200)), false);
    assert.ok(Date.now() - started < 500);
  });

  const FILES = [
    ...changed("src/a.ts", "src/b.go"), ...changed("tests/t0.test.ts", "tests/t1.test.ts", "tests/t2.test.ts"),
    ...changed("docs/guide.md", "package-lock.json"), { path: "img.png" },
  ];
  const core = [{ path: "src/a.ts", status: "reviewed" }, { path: "src/b.go", status: "reviewed" }];
  const group = (g: string, status = "reviewed", note = "read them against the code") => ({ group: g, status, note });

  test("U3 a reviewed group covers the files of its kinds; the core files still need their own entries", () => {
    const c = checkCoverage(FILES, [...core, group("tests/**"), group("docs/**")]);
    assert.deepEqual([c.missing, c.skipped, c.refused, c.problems], [[], [], [], []]);
    assert.deepEqual(c.groups, [
      { group: "docs/**", status: "reviewed", note: "read them against the code", files: 1 },
      { group: "tests/**", status: "reviewed", note: "read them against the code", files: 3 },
    ], "in the order of the patterns, whatever order they were sent in");
    assert.deepEqual(coverageSkipped(c), 0);
    // Left out, a core file is still missing however much a group covers.
    assert.deepEqual(checkCoverage(FILES, [core[0], group("tests/**"), group("docs/**")]).missing, ["src/b.go"]);
    // A group may also name the files that need no conclusion.
    assert.deepEqual(checkCoverage(FILES, [...core, group("tests/**"), group("docs/**"), group("**/*.json", "reviewed", "lock files")]).refused, []);
  });

  test("U4 a group that covers a file of the core code, or no file at all, is refused and covers nothing", () => {
    for (const g of ["src/**", "**", "*/*.ts", "**/*.go"]) {
      const c = checkCoverage(FILES, [...core, group("tests/**"), group("docs/**"), group(g)]);
      assert.equal(c.refused.length, 1, g);
      assert.equal(c.refused[0]?.group, g);
      assert.match(c.refused[0]?.reason ?? "", /not tests, generated, vendored, documentation or lock files/);
      assert.ok((c.refused[0]?.files ?? []).every((p) => p.startsWith("src/") || p === "img.png" || p.endsWith(".ts") || p.endsWith(".go")), g);
    }
    assert.deepEqual(checkCoverage(FILES, [...core, group("**")]).refused[0]?.files, ["src/a.ts", "src/b.go", "img.png"], "a file that needs no conclusion is judged too: a group is for what it is, not for what it happens to leave out");
    const none = checkCoverage(FILES, [...core, group("nowhere/**")]);
    assert.match(none.refused[0]?.reason ?? "", /matches no changed file/);
    // What a refused group would have covered is missing.
    assert.deepEqual(checkCoverage(FILES, [group("src/**"), ...changed("tests/t0.test.ts").map((f) => ({ path: f.path, status: "reviewed" }))]).missing, ["src/a.ts", "src/b.go", "tests/t1.test.ts", "tests/t2.test.ts", "docs/guide.md"]);
    // A source file moved into tests/ cannot be grouped away.
    const moved = [{ path: "src/a.ts", patch: PATCH }, { path: "tests/moved.test.ts", previousPath: "src/old.ts", patch: PATCH }];
    assert.deepEqual(checkCoverage(moved, [{ path: "src/a.ts", status: "reviewed" }, group("tests/**")]).refused[0]?.files, ["tests/moved.test.ts"]);
  });

  test("U4c a changed file named as a group is a group of that file, judged by its kind", () => {
    const c = checkCoverage(FILES, [...core, group("tests"), group("docs/guide.md")]);
    assert.deepEqual([c.missing, c.refused, c.problems], [[], [], []]);
    assert.deepEqual(c.groups.map((g) => [g.group, g.files]), [["docs/guide.md", 1], ["tests/**", 3]], "a directory is still one");
    // What is kept of a batch is read again with the next call, and says the same.
    assert.deepEqual(checkCoverage(FILES, c.entries).groups, c.groups);
    // At the root and with ./ before it; a skipped one is not reviewed.
    const root = checkCoverage(changed("src/a.ts", "CHANGELOG.md"), [core[0], group("./CHANGELOG.md", "skipped", "not read")]);
    assert.deepEqual([root.missing, root.refused, coverageSkipped(root)], [[], [], 1]);
    // Core code is not grouped by its name either, and a slash at the end says a directory.
    const named = checkCoverage(FILES, [core[1], group("src/a.ts"), group("tests"), group("docs/guide.md/")]);
    assert.deepEqual(named.refused.map((r) => [r.group, r.files ?? r.reason]), [["docs/guide.md/**", "matches no changed file"], ["src/a.ts", ["src/a.ts"]]]);
    assert.deepEqual(named.missing, ["src/a.ts", "docs/guide.md"]);
    // A file that is not in the change is none.
    assert.match(checkCoverage(FILES, [...core, group("tests"), group("docs"), group("README.md")]).refused[0]?.reason ?? "", /matches no changed file/);
  });

  test("U4b a workflow that is named like a test cannot be grouped away: the group that matches it is refused, and its own entry is what covers it", () => {
    const files = changed("src/a.ts", ".github/workflows/unit-test.yml", "tests/t.test.ts");
    const a = { path: "src/a.ts", status: "reviewed" };
    const refused = checkCoverage(files, [a, group("**/*test*")]);
    assert.deepEqual(refused.refused.map((r) => [r.group, r.files]), [["**/*test*", [".github/workflows/unit-test.yml"]]]);
    assert.deepEqual(refused.missing, [".github/workflows/unit-test.yml", "tests/t.test.ts"]);
    const fine = checkCoverage(files, [a, { path: ".github/workflows/unit-test.yml", status: "reviewed" }, group("tests/**")]);
    assert.deepEqual([fine.missing, fine.refused], [[], []]);
  });

  test("U5 an entry for one file beats the group it is in, and a skipped group is not a reviewed one", () => {
    const one = checkCoverage(FILES, [...core, group("tests/**"), group("docs/**"), { path: "tests/t1.test.ts", status: "skipped", note: "generated at build time" }]);
    assert.deepEqual(one.skipped, [{ path: "tests/t1.test.ts", note: "generated at build time" }]);
    assert.deepEqual(one.groups.map((g) => [g.group, g.files]), [["docs/**", 1], ["tests/**", 2]]);
    assert.equal(coverageSkipped(one), 1);
    const skipped = checkCoverage(FILES, [...core, group("tests/**", "skipped", "not read"), group("docs/**"), { path: "tests/t0.test.ts", status: "reviewed" }]);
    assert.deepEqual(skipped.skipped, []);
    assert.equal(coverageSkipped(skipped), 2, "the other two files of the skipped group");
    assert.deepEqual(skipped.missing, []);
    // Two groups on one file: a skipped one counts.
    const both = checkCoverage(FILES, [...core, group("tests/**"), group("**/*.test.ts", "skipped", "no"), group("docs/**")]);
    assert.equal(coverageSkipped(both), 3);
  });

  test("U6 an entry is a path or a group, a group says how it was covered, and the last entry for one key wins", () => {
    const c = checkCoverage(FILES, [
      ...core, { group: "tests/**", status: "reviewed" }, { path: "tests/t0.test.ts", group: "tests/**", status: "reviewed", note: "x" }, group("docs/**"),
      { group: "tests/**", status: "skipped", note: "first said skipped" }, { group: "tests/**", status: "reviewed", note: "then reviewed" },
    ]);
    assert.equal(c.problems.length, 2);
    assert.match(c.problems.join("\n"), /say how the group tests\/\*\* was covered/);
    assert.match(c.problems.join("\n"), /a path or a group, not both/);
    assert.deepEqual(c.groups.map((g) => [g.group, g.status, g.note]), [["docs/**", "reviewed", "read them against the code"], ["tests/**", "reviewed", "then reviewed"]]);
    assert.deepEqual(c.missing, []);
  });

  test("U6b a review concludes with at most fifty groups: the fifty-first is refused, whatever it says, and the review with it", () => {
    const many = Array.from({ length: 50 }, (_, i) => group(`tests/t${"*".repeat(i + 1)}.test.ts`));
    const skip51 = { group: `tests/t${"*".repeat(51)}.test.ts`, status: "skipped", note: "not read" };
    const c = checkCoverage(FILES, [...core, ...many, skip51, group("docs/**")]);
    assert.equal(c.groups.length, 50);
    assert.deepEqual(c.refused.map((r) => r.reason), ["at most 50 groups in a review", "at most 50 groups in a review"], "the fifty-first, and docs/**, which came after it");
    assert.deepEqual(c.missing, ["docs/guide.md"]);
  });

  test("U8 an entry that cannot be read is never taken as reviewed by a group: it counts as skipped, and an approval waits for it", () => {
    const base = [...core, group("tests/**"), group("docs/**")];
    const cases: Array<[string, unknown]> = [
      ["no note on a skip", { path: "tests/t1.test.ts", status: "skipped" }],
      ["a status that is not one", { path: "tests/t1.test.ts", status: "skip", note: "not read" }],
      ["a path and a group", { path: "tests/t1.test.ts", group: "tests/**", status: "skipped", note: "not read" }],
      ["a group with no note", { group: "**/*.test.ts", status: "skipped" }],
      ["a group with no status", { group: "**/*.test.ts", note: "not read" }],
    ];
    for (const [label, entry] of cases) {
      const c = checkCoverage(FILES, [...base, entry]);
      assert.equal(c.unread.length, 1, label);
      assert.equal(coverageSkipped(c), 1, label);
      assert.deepEqual(c.skipped, [], label);
      assert.match(coverageText(c, 6), /\*\*Not reviewed\*\* \(6 of 6 changed files were\):\n- `[^`]+`: not known \(/, label);
    }
    // A path that is not in the change is a problem, and nothing else: it says nothing about any file.
    const stray = checkCoverage(FILES, [...base, { path: "src/nowhere.ts", status: "skipped" }]);
    assert.deepEqual([stray.unread, coverageSkipped(stray)], [[], 0]);
    assert.equal(stray.problems.length, 1);
  });

  test("U9 the work a list of groups may cost is bounded: over it the group being matched is refused, and every group after it, so the list is read in bounded time", () => {
    const long = "a".repeat(250);
    const files = [{ path: "src/a.ts", patch: PATCH }, ...Array.from({ length: 3000 }, (_, i) => ({ path: `tests/d${i}/${long}.test.ts`, patch: PATCH }))];
    const entries = [{ path: "src/a.ts", status: "reviewed" }, group(`tests/**/${"a*".repeat(60)}b.test.ts`), group("tests/**")];
    // A pattern written to be slow, against paths written to make it slow, is read in well under a second.
    const started = Date.now();
    checkCoverage(files, entries);
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    // With the work a list may cost cut down, the same list runs out of it.
    const small = checkCoverage(files, entries, 20_000);
    assert.deepEqual(small.refused.map((r) => /costs too much/.test(r.reason)), [true, true]);
    assert.equal(small.missing.length, 3000, "a group that could not be matched covers nothing");
    const fine = checkCoverage(files, [entries[0], group("tests/**")]);
    assert.deepEqual([fine.missing, fine.refused], [[], []]);
  });

  test("U7 what the review says of its coverage: nothing when every file was read one by one, groups named, skipped ones counted", () => {
    const required = coverageFiles(FILES).required.length;
    assert.equal(coverageText(checkCoverage(FILES, [...core, ...changed("tests/t0.test.ts", "tests/t1.test.ts", "tests/t2.test.ts", "docs/guide.md").map((f) => ({ path: f.path, status: "reviewed" }))]), required), "");
    const text = coverageText(checkCoverage(FILES, [...core, group("tests/**"), group("docs/**", "skipped", "left to the docs owner")]), required);
    assert.equal(text, [
      "**Not reviewed** (5 of 6 changed files were):",
      "- group `docs/**` (1 file): left to the docs owner",
      "",
      "**Reviewed as groups** (3 of 6 changed files, the rest one by one):",
      "- `tests/**` (3 files): read them against the code",
    ].join("\n"));
  });
});

describe("S gh_review_add_coverage and gh_review_submit", () => {
  let e: ReviewEnv;
  afterEach(async () => { await e?.close(); });
  after(closeShared);

  const LOW = { level: "low", reason: "an ordinary change" };
  const posted = () => e.gh.writes.filter((w) => w.path === "/repos/AMD-AGI/demo/pulls/7/reviews");
  const filesReads = () => e.gh.calls.filter((c) => c.method === "GET" && c.path === "/repos/AMD-AGI/demo/pulls/7/files").length;
  const add = (over: Record<string, unknown>, actor = e.actor) => e.service.addCoverage(actor, { pr: PR, head_sha: HEAD, ...over });
  const submit = (over: Record<string, unknown> = {}) => e.service.submitReview(e.actor, { pr: PR, head_sha: HEAD, event: "COMMENT", body: "Read all of it.", risk_judgement: LOW, ...over });
  const reviewed = (paths: string[]) => paths.map((path) => ({ path, status: "reviewed" }));
  const chunks = <T,>(list: T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));
  const staged = async () => (await e.sql("SELECT coverage, texts, sealed, coverage_digest, busy_until, busy_by, plan IS NOT NULL AS has_plan FROM claw_github_review_drafts"));

  /** A pull request of this many files: the core code in many directories, and the rest tests, documents and generated code. */
  function synthetic(spec: { core: number; tests: number; docs?: number; generated?: number }): { core: string[]; all: string[] } {
    const core = Array.from({ length: spec.core }, (_, i) => `src/mod${i % 25}/file${i}.ts`);
    const rest = [
      ...Array.from({ length: spec.tests }, (_, i) => `tests/unit/t${i}.test.ts`),
      ...Array.from({ length: spec.docs ?? 0 }, (_, i) => `docs/page${i}.md`),
      ...Array.from({ length: spec.generated ?? 0 }, (_, i) => `api/v1/svc${i}.pb.go`),
    ];
    const all = [...core, ...rest];
    e.gh.files = all.map((p) => file(p));
    Object.assign(e.gh.pr, { changed_files: all.length, additions: all.length, deletions: 0 });
    return { core, all };
  }

  for (const [label, spec] of [["380", { core: 153, tests: 227 }], ["700", { core: 250, tests: 380, docs: 40, generated: 30 }]] as const) {
    test(`S1 a ${label}-file pull request is approved from groups and batches: no call carries more than 100 entries, and no entry is one of its tests`, async () => {
      e = await reviewEnv({}, { coverage: "strict" });
      const { core, all } = synthetic(spec);
      const overview = (await e.service.getPr(e.actor, { pr: PR })).body as Record<string, any>;
      assert.equal(overview.coverage.required.length, all.length);
      assert.deepEqual(overview.coverage.groupable, { test: spec.tests, ...(spec.docs ? { docs: spec.docs } : {}), ...(spec.generated ? { generated: spec.generated } : {}) });
      assert.match(overview.coverage.how, /`groupable`/);
      assert.match(overview.coverage.how, /batches of at most 150 entries with gh_review_add_coverage/);
      const afterOverview = filesReads();
      const sent: number[] = [];
      let last: Record<string, any> = {};
      for (const batch of chunks(reviewed(core), 100)) {
        const r = await add({ coverage: batch });
        assert.equal(r.isError, false, r.text);
        sent.push(batch.length);
        last = r.body;
      }
      assert.equal(last.coverage.missing, all.length - core.length, "only the groups are left");
      const groups = [
        { group: "tests/**", status: "reviewed", note: "checked against the implementation they test" },
        ...(spec.docs ? [{ group: "docs/**", status: "reviewed", note: "read for what they say of the change" }] : []),
        ...(spec.generated ? [{ group: "**/*.pb.go", status: "reviewed", note: "regenerated from the schema, which is in the change" }] : []),
      ];
      const r = await add({ coverage: groups });
      assert.equal(r.isError, false, r.text);
      sent.push(groups.length);
      assert.deepEqual([r.body.status, (r.body.coverage as any).missing], ["staged", 0], r.text);
      assert.equal(filesReads(), afterOverview, "what gh_pr_get read of the files is not read again to stage");
      assert.ok(Math.max(...sent) <= 100, sent.join());
      assert.ok(sent.reduce((a, b) => a + b, 0) < all.length / 2, "the entries sent are fewer than the files");
      const o = await submit({ event: "APPROVE" });
      assert.equal(o.isError, false, o.text);
      assert.equal(o.body.status, "submitted", o.text);
      assert.equal(posted().length, 1);
      assert.equal(posted()[0]?.body.event, "APPROVE");
      assert.match(posted()[0]?.body.body, new RegExp(`\\*\\*Reviewed as groups\\*\\* \\(${spec.tests + (spec.docs ?? 0) + (spec.generated ?? 0)} of ${all.length} changed files`));
      assert.match(posted()[0]?.body.body, /- `tests\/\*\*` \(\d+ files\): checked against the implementation they test/);
      const sizes: Record<string, number> = { "tests/**": spec.tests, "docs/**": spec.docs ?? 0, "**/*.pb.go": spec.generated ?? 0 };
      assert.deepEqual((o.body.coverage as any).groups.map((g: any) => [g.group, g.files]), groups.map((g) => [g.group, sizes[g.group]]).sort((a, b) => (a[0] as string) < (b[0] as string) ? -1 : 1));
    });
  }

  test("S2 a group that covers a core file is refused when it is sent ahead and when it is sent with the review, and nothing is kept or posted", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 12, tests: 30 });
    const bad = await add({ coverage: [{ group: "src/**", status: "reviewed", note: "all of src" }] });
    assert.equal(bad.isError, true);
    assert.equal(bad.body.reason, "coverage_entries_refused");
    const refused = (bad.body.groups as any[])[0];
    assert.equal(refused.group, "src/**");
    assert.equal(refused.count, 12);
    assert.deepEqual(refused.files, core.slice(0, 12));
    assert.deepEqual((await staged()).map((r: any) => r.coverage), [{}], "a refused batch keeps none of its entries");
    const direct = await submit({ event: "APPROVE", coverage: [...reviewed(core), { group: "src/**", status: "reviewed", note: "all of src" }, { group: "tests/**", status: "reviewed", note: "read" }] });
    assert.equal(direct.isError, true);
    assert.equal(direct.body.reason, "coverage_group_refused");
    assert.equal((direct.body.groups as any[])[0].group, "src/**");
    assert.equal(posted().length, 0);
    // The whole batch is refused for the one entry: the valid entries next to it are sent again.
    const mixed = await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read" }, { path: "src/not-in-the-change.ts", status: "reviewed" }] });
    assert.equal(mixed.body.reason, "coverage_entries_refused");
    assert.match(JSON.stringify(mixed.body.problems), /src\/not-in-the-change\.ts is not a changed file/);
    assert.deepEqual((await staged()).map((r: any) => r.coverage), [{}]);
  });

  test("S3 a file with no conclusion still blocks an approval, however much is staged, and the staged part is there when it is sent", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 40, tests: 60 });
    const tests = { group: "tests/**", status: "reviewed", note: "read" };
    const r = await add({ coverage: [...reviewed(core.slice(1)), tests] });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual((r.body.coverage as any).missing_paths, [core[0]]);
    const blocked = await submit({ event: "APPROVE" });
    assert.equal(blocked.body.reason, "coverage_missing");
    assert.deepEqual(blocked.body.missing, [core[0]]);
    assert.equal(posted().length, 0);
    // The one file may come with the final call itself.
    const o = await submit({ event: "APPROVE", coverage: [...reviewed([core[0] as string]), { path: "src/not-in-the-change.ts", status: "reviewed" }] });
    assert.equal(o.body.status, "submitted", o.text);
    assert.equal(posted().length, 1);
    assert.match(JSON.stringify((o.body.coverage as any).problems), /src\/not-in-the-change\.ts is not a changed file/, "an entry that was read as nothing is said, not silently dropped");
  });

  test("S4 a skipped group is named in the review and an approval of it is refused, as a skipped file is", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 5, tests: 20 });
    await add({ coverage: [...reviewed(core), { group: "tests/**", status: "skipped", note: "not read" }] });
    const approve = await submit({ event: "APPROVE" });
    assert.equal(approve.body.reason, "coverage_incomplete");
    assert.equal(posted().length, 0);
    const comment = await submit({ event: "COMMENT" });
    assert.equal(comment.isError, false, comment.text);
    assert.match(posted()[0]?.body.body, /\*\*Not reviewed\*\* \(5 of 25 changed files were\):\n- group `tests\/\*\*` \(20 files\): not read/);
  });

  test("S5 sending a batch again changes nothing, a later entry for the same file replaces the earlier, and the final call may be sent again", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 30, tests: 10 });
    const batch = [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read" }];
    const first = await add({ coverage: batch });
    const again = await add({ coverage: batch });
    assert.deepEqual(again.body, first.body);
    assert.equal(Object.keys((await staged())[0]?.coverage).length, 31);
    const skip = await add({ coverage: [{ path: core[0], status: "skipped", note: "unreadable" }] });
    assert.equal((skip.body.coverage as any).skipped, 1);
    const fixed = await add({ coverage: reviewed([core[0] as string]) });
    assert.equal((fixed.body.coverage as any).skipped, 0);
    const one = await submit({ event: "REQUEST_CHANGES", comments: [] });
    assert.equal(one.body.status, "submitted", one.text);
    const retry = await submit({ event: "REQUEST_CHANGES", comments: [] });
    assert.equal(retry.body.status, "already_submitted", retry.text);
    assert.equal(posted().length, 1);
  });

  test("S6 the staged part belongs to one session and one head commit", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 6, tests: 6 });
    await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read" }] });
    const other = { ...e.actor, sessionId: "s-2" };
    const o = await e.service.submitReview(other, { pr: PR, head_sha: HEAD, event: "COMMENT", body: "x", risk_judgement: LOW });
    assert.equal(o.body.reason, "coverage_missing", "another session's review does not stand on it");
    // Another session stages its own, and a pull request that moved is refused as before, with what was staged for the old head left alone.
    const moved = await add({ coverage: reviewed(core) }, other);
    assert.equal(moved.isError, false, moved.text);
    assert.equal(((await staged()) as any[]).length, 2);
    e.gh.pr.head.sha = "2".repeat(40);
    e.gh.graphql.headRefOid = "2".repeat(40);
    const stale = await submit({ event: "COMMENT" });
    assert.equal(stale.body.reason, "head_moved", stale.text);
  });

  test("S7 the first call reads the changed files once when gh_pr_get was not asked of this process, and no later call reads them again", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 250, tests: 250 });
    const before = filesReads();
    for (const batch of chunks(reviewed(core), 100)) assert.equal((await add({ coverage: batch })).isError, false);
    assert.equal(filesReads() - before, 5, "500 files are five pages, read once");
    assert.equal((await staged())[0]?.has_plan, true);
  });

  test("S8 inline comments and notes can be sent ahead under a review's name: the review that names it carries them, and the same review sent again finds the one it posted", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 3, tests: 0 });
    const c = (line: number, body: string) => ({ path: "src/mod0/file0.ts", line, body });
    assert.equal((await add({ review: "r1", comments: [c(2, "first finding")] })).isError, false);
    const two = await add({ review: "r1", comments: [c(2, "first finding"), c(3, "second finding")], non_blocking: [{ path: "src/mod1/file1.ts", line: null, body: "rename it" }] });
    assert.deepEqual([two.body.review, two.body.comments, two.body.non_blocking], ["r1", 2, 1], "the same comment sent again is one");
    const args = { event: "REQUEST_CHANGES", body: "Two findings.", staged_review: "r1", coverage: reviewed(["src/mod0/file0.ts", "src/mod1/file1.ts", "src/mod2/file2.ts"]) };
    const o = await submit(args);
    assert.equal(o.body.status, "submitted", o.text);
    assert.deepEqual(posted()[0]?.body.comments.map((x: any) => [x.line, x.body]), [[2, "first finding"], [3, "second finding"]]);
    assert.match(posted()[0]?.body.body, /rename it/);
    assert.equal(o.body.staged_reviews_not_used, undefined);
    // The response was lost and the model sends it again: it carries the same comments, finds the review, and posts nothing.
    const retry = await submit(args);
    assert.equal(retry.body.status, "already_submitted", retry.text);
    assert.equal(posted().length, 1);
    // A later review of the same head that names no set carries none, and is told the set exists.
    const later = await submit({ event: "COMMENT", body: "CI is green now.", coverage: args.coverage });
    assert.equal(later.body.status, "submitted", later.text);
    assert.equal(posted()[1]?.body.comments, undefined);
    assert.doesNotMatch(posted()[1]?.body.body, /rename it/);
    assert.deepEqual(later.body.staged_reviews_not_used, ["r1"]);
    // And even after that, the first review sent again is still the same review.
    assert.equal((await submit(args)).body.status, "already_submitted");
    assert.equal(posted().length, 2);
  });

  test("S9 a comment that is not on a line of the diff refuses the review naming the staged ones, and sending the review's comments again with restart_comments corrects them", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 2, tests: 0 });
    await add({ review: "r1", comments: [{ path: "src/mod0/file0.ts", line: 99, body: "off the diff" }] });
    const coverage = reviewed(["src/mod0/file0.ts", "src/mod1/file1.ts"]);
    const bad = await submit({ event: "REQUEST_CHANGES", coverage, staged_review: "r1" });
    assert.equal(bad.body.reason, "comments_outside_diff");
    assert.match(String(bad.body.message), /sent ahead/);
    assert.equal(posted().length, 0);
    const fixed = await add({ review: "r1", comments: [{ path: "src/mod0/file0.ts", line: 2, body: "on the diff" }], restart_comments: true });
    assert.equal(fixed.body.comments, 1);
    const o = await submit({ event: "REQUEST_CHANGES", coverage, staged_review: "r1" });
    assert.equal(o.body.status, "submitted", o.text);
    assert.deepEqual(posted()[0]?.body.comments.map((x: any) => x.body), ["on the diff"]);
  });

  test("S10 more than the review may carry is refused: 30 inline comments in all, with those sent ahead under its name", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 1, tests: 0 });
    const many = (n: number, tag: string) => Array.from({ length: n }, (_, i) => ({ path: "src/mod0/file0.ts", line: 2, body: `${tag} ${i}` }));
    assert.equal((await add({ review: "r1", comments: many(20, "a") })).isError, false);
    const over = await add({ review: "r1", comments: many(11, "b") });
    assert.equal(over.body.reason, "too_many_comments", over.text);
    assert.equal((await staged())[0]?.texts.r1.comments.length, 20);
    // Another review has its own thirty.
    assert.equal((await add({ review: "r2", comments: many(11, "b") })).isError, false);
  });

  test("S11 with the deep review off no coverage is asked and none is kept, while comments can still be sent ahead", async () => {
    e = await reviewEnv({ CLAW_GITHUB_REVIEW_DEEP_ENABLED: "false" }, { coverage: "strict" });
    synthetic({ core: 2, tests: 0 });
    const refused = await add({ coverage: reviewed(["src/mod0/file0.ts"]) });
    assert.equal(refused.body.reason, "coverage_not_asked");
    assert.equal((await add({ review: "r1", comments: [{ path: "src/mod0/file0.ts", line: 2, body: "a finding" }] })).isError, false);
    const o = await submit({ event: "REQUEST_CHANGES", coverage: undefined, staged_review: "r1" });
    assert.equal(o.body.status, "submitted", o.text);
    assert.deepEqual(posted()[0]?.body.comments.map((x: any) => x.body), ["a finding"]);
  });

  test("S11b comments are sent ahead for a review that has a name, and a review names the set it carries: a missing name, a bad name and a set nobody sent are refused", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    const c = { path: core[0], line: 2, body: "a finding" };
    assert.equal((await add({ comments: [c] })).body.reason, "review_name_required");
    assert.equal((await add({ review: "a/b", comments: [c] })).body.reason, "review_name_required");
    assert.equal((await add({ review: "x".repeat(41), comments: [c] })).body.reason, "review_name_required");
    assert.equal((await add({ review: "__proto__", comments: [c] })).isError, false, "a name an object treats specially is an ordinary name here");
    assert.deepEqual(Object.keys((await staged())[0]?.texts), ["__proto__"]);
    assert.equal((await submit({ event: "COMMENT", staged_review: "constructor", coverage: reviewed(core) })).body.reason, "staged_review_not_found");
    const missing = await submit({ event: "COMMENT", staged_review: "r2", coverage: reviewed(core) });
    assert.equal(missing.body.reason, "staged_review_not_found");
    assert.deepEqual(missing.body.sent_ahead, ["__proto__"]);
    assert.equal((await submit({ event: "COMMENT", staged_review: "a/b", coverage: reviewed(core) })).body.reason, "invalid_staged_review");
    assert.equal(posted().length, 0);
    const o = await submit({ event: "COMMENT", staged_review: "__proto__", coverage: reviewed(core) });
    assert.equal(o.body.status, "submitted", o.text);
    assert.deepEqual(posted()[0]?.body.comments.map((x: any) => x.body), ["a finding"]);
  });

  test("S12 a call with nothing to add, a pull request the session is not bound to, and a head that is not a commit are refused", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 2, tests: 0 });
    assert.equal((await add({})).body.reason, "nothing_to_add");
    assert.equal((await add({ coverage: [] })).body.reason, "nothing_to_add");
    assert.equal((await add({ head_sha: "main", coverage: reviewed(["src/mod0/file0.ts"]) })).body.reason, "head_sha_required");
    assert.equal((await add({ pr: "AMD-AGI/other#1", coverage: reviewed(["src/mod0/file0.ts"]) }, { ...e.actor, reviewTarget: { owner: "AMD-AGI", repo: "demo", number: 7 } })).body.reason, "review_target_mismatch");
  });

  test("S12b the groups kept ahead are counted with the ones a call adds: 50 in all", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 1, tests: 60 });
    const groups = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ group: `tests/unit/t${from + i}*`, status: "reviewed", note: "read" }));
    assert.equal((await add({ coverage: groups(0, 30) })).isError, false);
    const over = await add({ coverage: groups(30, 21) });
    assert.equal(over.body.reason, "too_many_groups", over.text);
    assert.equal((await add({ coverage: groups(30, 20) })).isError, false);
  });

  test("S16 files named like the properties every object has (constructor, toString, __proto__) are ordinary files: gh_pr_get answers, and they are concluded like any other", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const names = ["constructor", "toString", "__proto__", "hasOwnProperty", "src/app.ts"];
    e.gh.files = names.map((n) => file(n));
    Object.assign(e.gh.pr, { changed_files: names.length });
    const o = await e.service.getPr(e.actor, { pr: PR });
    assert.equal(o.isError, false, o.text);
    assert.deepEqual((o.body.coverage as any).required, names);
    const r = await add({ coverage: reviewed(names) });
    assert.equal(r.isError, false, r.text);
    assert.equal((r.body.coverage as any).missing, 0);
    const done = await submit({ event: "COMMENT" });
    assert.equal(done.body.status, "submitted", done.text);
    // Where a file was moved from is its own entry in the map, never one an object inherits, as the map is when it comes back from the database.
    const plan = JSON.parse(JSON.stringify(coveragePlan(e.gh.files.map((f) => ({ path: f.filename, patch: f.patch }))))) as ReturnType<typeof coveragePlan>;
    assert.deepEqual(names.map((n) => previousOf(plan, n)), names.map(() => undefined));
    assert.deepEqual(names.map((n) => previousOf(coveragePlan([{ path: n, previousPath: "src/old.ts", patch: PATCH }]), n)), names.map(() => "src/old.ts"));
    const moved = checkCoverage([{ path: "constructor", patch: PATCH }, { path: "tests/a.test.ts", previousPath: "toString", patch: PATCH }], [{ path: "constructor", status: "reviewed" }, { group: "tests/**", status: "reviewed", note: "read" }]);
    assert.deepEqual(moved.refused.map((x) => x.files), [["tests/a.test.ts"]], "it was moved from a file that is not a test");
  });

  test("S17 a draft a review is carrying cannot be changed while it is being made: a call that arrives then is refused, and the review carries exactly what it read", async () => {
    let during: (() => Promise<any>) | null = null;
    let refusedDuring: any = null;
    e = await reviewEnv({}, { coverage: "strict", deps: { completeFindingCheck: async () => { const f = during; during = null; if (f) refusedDuring = await f(); return "```json\n{\"findings\":[]}\n```"; } } });
    const { core } = synthetic({ core: 2, tests: 0 });
    const c = (line: number, body: string) => ({ path: core[0], line, body });
    await add({ coverage: reviewed(core), review: "r1", comments: [c(2, "first finding")] });
    // The model's next call arrives while the review is being made: after the review read its set, before it was posted.
    during = () => add({ review: "r1", comments: [c(3, "second finding")] });
    const args = { event: "REQUEST_CHANGES", body: "One finding.", staged_review: "r1" };
    const o = await submit(args);
    assert.equal(o.body.status, "submitted", o.text);
    assert.equal(refusedDuring.body.reason, "write_in_progress", "the draft is marked busy in the write the review's read was made from");
    assert.deepEqual(posted()[0]?.body.comments.map((x: any) => x.body), ["first finding"]);
    assert.deepEqual((await staged())[0]?.texts.r1.comments.map((x: any) => x.body), ["first finding"]);
    assert.equal((await submit(args)).body.status, "already_submitted", "the same review sent again carries the same, and finds the one it posted");
    // Another name is another review.
    await add({ review: "r2", comments: [c(3, "second finding")] });
    const next = await submit({ event: "COMMENT", body: "And one more.", staged_review: "r2" });
    assert.deepEqual(posted()[1]?.body.comments.map((x: any) => x.body), ["second finding"]);
    assert.equal(next.body.status, "submitted", next.text);
  });

  test("S18 a call is one write: its coverage, comments and notes reach the draft in a single statement, so it is kept whole or not at all", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 3, tests: 0 });
    await add({ coverage: reviewed(core.slice(0, 1)) });
    const seen: string[] = [];
    const query = e.db.query.bind(e.db);
    e.db.query = (text, params) => { seen.push(text); return query(text, params); };
    const o = await add({ coverage: reviewed(core.slice(1)), review: "r1", comments: [{ path: core[0], line: 2, body: "a finding" }], non_blocking: [{ path: core[1], line: null, body: "a note" }] });
    assert.equal(o.isError, false, o.text);
    assert.equal(seen.filter((t) => /^\s*(INSERT INTO|UPDATE) claw_github_review_drafts/.test(t)).length, 1);
    const row = (await staged())[0];
    assert.deepEqual([Object.keys(row?.coverage).length, row?.texts.r1.comments.length, row?.texts.r1.notes.length], [3, 1, 1]);
  });

  test("S19 an approval cannot be got from a group that was dropped: too many groups, or an entry that cannot be read, stop it", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 3, tests: 6 });
    const star = (n: number, status = "reviewed") => ({ group: `tests/unit/t${"*".repeat(n)}`, status, note: "read" });
    // The fifty-first group says skipped: it is refused with the review, not dropped for the fifty before it to approve.
    const fifty = Array.from({ length: 50 }, (_, i) => star(i + 1));
    const over = await submit({ event: "APPROVE", coverage: [...reviewed(core), ...fifty, star(51, "skipped")] });
    assert.equal(over.body.reason, "coverage_group_refused", over.text);
    assert.deepEqual((over.body.groups as any[]).map((g) => g.reason), ["at most 50 groups in a review"]);
    // A skip with no note is not a conclusion, and the group that covers the file does not make it one.
    const quiet = await submit({ event: "APPROVE", coverage: [...reviewed(core), star(1), { path: "tests/unit/t1.test.ts", status: "skipped" }] });
    assert.equal(quiet.body.reason, "coverage_incomplete", quiet.text);
    assert.deepEqual((quiet.body.unread_entries as any[]).map((u) => u.entry), ["tests/unit/t1.test.ts"]);
    assert.equal(posted().length, 0);
    const comment = await submit({ event: "COMMENT", coverage: [...reviewed(core), star(1), { path: "tests/unit/t1.test.ts", status: "skipped" }] });
    assert.equal(comment.body.status, "submitted", comment.text);
    assert.match(posted()[0]?.body.body, /\*\*Not reviewed\*\* \(9 of 9 changed files were\):\n- `tests\/unit\/t1\.test\.ts`: not known \(say why tests\/unit\/t1\.test\.ts was skipped \(note\)\)/);
    // Sent ahead, the same: the fifty-first is refused on the way in, with the fifty that are kept.
    assert.equal((await add({ coverage: fifty })).isError, false);
    assert.equal((await add({ coverage: [star(51, "skipped")] })).body.reason, "too_many_groups");
  });

  test("S20 a draft not touched for a week is not read by the final call, and what is sent ahead after it begins again", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 3, tests: 5 });
    await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read" }], review: "r1", comments: [{ path: core[0], line: 2, body: "a finding" }] });
    await e.sql("UPDATE claw_github_review_drafts SET updated_at = NOW() - INTERVAL '8 days'");
    const o = await submit({ event: "COMMENT" });
    assert.equal(o.body.reason, "coverage_missing", "a review whose draft is a week old stands on none of it");
    const fresh = await add({ coverage: reviewed(core.slice(0, 1)) });
    assert.deepEqual([fresh.body.status, (fresh.body.coverage as any).entries, (await staged())[0]?.texts], ["staged", 1, {}], "and the old comments are gone with it");
  });

  test("S22 sending comments again for a review replaces nothing unless asked to: restart_comments replaces the set of that name, and no other", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    const c = (line: number, body: string) => ({ path: core[0], line, body });
    await add({ review: "r1", comments: [c(2, "one")] });
    await add({ review: "r2", comments: [c(2, "other review")] });
    await add({ review: "r1", comments: [c(3, "two")] });
    assert.deepEqual((await staged())[0]?.texts.r1.comments.map((x: any) => x.body), ["one", "two"]);
    await add({ review: "r1", comments: [c(3, "three")], restart_comments: true });
    const texts = (await staged())[0]?.texts;
    assert.deepEqual([texts.r1.comments.map((x: any) => x.body), texts.r2.comments.map((x: any) => x.body)], [["three"], ["other review"]]);
    // Twenty reviews at most, each with its own name.
    for (let i = 3; i <= 20; i++) assert.equal((await add({ review: `r${i}`, comments: [c(2, `c${i}`)] })).isError, false);
    assert.equal((await add({ review: "r21", comments: [c(2, "c21")] })).body.reason, "too_many_reviews");
    assert.equal((await add({ review: "r20", comments: [c(3, "more")] })).isError, false);
  });

  test("S23 a set of notes over what a review carries, however it got there, is refused as a set and never cut to fit, and a restart repairs it", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    const notes = (from: number) => Array.from({ length: 20 }, (_, i) => ({ path: core[0] as string, line: null, body: `note ${from + i}` }));
    await add({ review: "r1", non_blocking: notes(0) });
    // The calls keep the limit themselves (S24); this is a draft that is over it all the same.
    await e.sql("UPDATE claw_github_review_drafts SET texts = jsonb_set(texts, '{r1,notes}', (texts->'r1'->'notes') || $1::jsonb)", [JSON.stringify(notes(20))]);
    assert.equal((await staged())[0]?.texts.r1.notes.length, 40);
    const refused = await submit({ event: "COMMENT", staged_review: "r1", coverage: reviewed(core) });
    assert.equal(refused.body.reason, "too_many_notes", refused.text);
    assert.equal(posted().length, 0);
    const fixed = await add({ review: "r1", non_blocking: notes(0), restart_comments: true });
    assert.equal(fixed.body.non_blocking, 20);
    assert.equal((await submit({ event: "COMMENT", staged_review: "r1", coverage: reviewed(core) })).body.status, "submitted");
    assert.match(posted()[0]?.body.body, /note 0\b/);
  });

  test("S24 calls that arrive together cannot pass a limit together that each passes alone: the group limit holds across three at once", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 1, tests: 70 });
    const groups = (from: number) => Array.from({ length: 20 }, (_, i) => ({ group: `tests/unit/t${from + i}*`, status: "reviewed", note: "read" }));
    const results = await Promise.all([0, 20, 40].map((from) => add({ coverage: groups(from) })));
    assert.deepEqual(results.map((r) => r.isError).sort(), [false, false, true]);
    assert.equal(results.find((r) => r.isError)?.body.reason, "too_many_groups");
    const row = (await staged())[0];
    assert.equal(Object.keys(row?.coverage).filter((k) => k.startsWith("g:")).length, 40, "two of the three are kept, whole, and the third not at all");
    // Notes, the same.
    const notes = (from: number) => Array.from({ length: 20 }, (_, i) => ({ path: "src/mod0/file0.ts", line: null, body: `note ${from + i}` }));
    const more = await Promise.all([notes(0), notes(20)].map((part) => add({ review: "r1", non_blocking: part })));
    assert.deepEqual(more.map((r) => r.isError).sort(), [false, true]);
    assert.equal((await staged())[0]?.texts.r1.notes.length, 20);
  });

  test("S25 coverage sent ahead can be taken back: restart_coverage keeps only what the call carries, and it repairs a draft that is over a limit", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 3, tests: 5 });
    await add({ coverage: [...reviewed(core), { group: "tests/**", status: "skipped", note: "not yet" }] });
    assert.equal((await submit({ event: "APPROVE" })).body.reason, "coverage_incomplete");
    const again = await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read now" }], restart_coverage: true });
    assert.deepEqual([again.body.status, (again.body.coverage as any).entries, (again.body.coverage as any).skipped], ["staged", 4, 0]);
    // Only an entry for the same key replaces one without a restart, so a wrong group is taken back by a restart.
    const restarted = await add({ coverage: reviewed(core), restart_coverage: true });
    assert.deepEqual([(restarted.body.coverage as any).entries, (restarted.body.coverage as any).groups, (restarted.body.coverage as any).missing], [3, 0, 5]);
    // A draft that is over the limit some other way is repaired the same way.
    const many = Array.from({ length: 60 }, (_, i) => ({ group: `tests/t${"*".repeat(i + 1)}`, status: "reviewed", note: "read" }));
    await e.sql("UPDATE claw_github_review_drafts SET coverage = coverage || $1::jsonb", [JSON.stringify(Object.fromEntries(many.map((g) => [`g:${g.group}`, g])))]);
    assert.equal((await submit({ event: "COMMENT" })).body.reason, "coverage_group_refused");
    const repaired = await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read" }], restart_coverage: true });
    assert.equal((repaired.body.coverage as any).missing, 0);
    assert.equal((await submit({ event: "COMMENT" })).body.status, "submitted");
  });

  test("S26 a write made from a draft that has changed since it was read is not made: a call that read the draft before another wrote it does not write it back as it was", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 1, tests: 0 });
    const key = { sessionId: e.actor.sessionId, repo: "AMD-AGI/demo", pr: 7, headSha: HEAD };
    const text = (body: string) => ({ r1: { comments: [{ path: "src/mod0/file0.ts", line: 2, side: "RIGHT", body }], notes: [] } });
    assert.equal(await writeDraft(e.db, key, null, { coverage: [], texts: text("first"), sealed: [], coverageDigest: null }), true);
    assert.equal(await writeDraft(e.db, key, null, { coverage: [], texts: {}, sealed: [], coverageDigest: null }), false, "a draft that is there is not made again");
    const read = await readDraft(e.db, key);
    assert.equal(await writeDraft(e.db, key, read!.version, { coverage: [], texts: text("second"), sealed: [], coverageDigest: null }), true);
    assert.equal(await writeDraft(e.db, key, read!.version, { coverage: [], texts: text("stale"), sealed: [], coverageDigest: null }), false, "a write made from what was read before the second is not made");
    assert.deepEqual((await readDraft(e.db, key))!.texts.r1!.comments.map((x: any) => x.body), ["second"]);
  });

  test("S27 the comments of a review that is out are that review's: they are not changed, and a review of a new name starts a new set", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    const c = (line: number, body: string) => ({ path: core[0], line, body });
    await add({ review: "r1", comments: [c(2, "first finding")] });
    const args = { event: "REQUEST_CHANGES", body: "One finding.", staged_review: "r1", coverage: reviewed(core) };
    assert.equal((await submit(args)).body.status, "submitted");
    // The answer was lost, and meanwhile something changed the set: a retry must carry what the review carried, so the set stays as it was.
    for (const change of [{ comments: [c(3, "second finding")] }, { comments: [c(3, "second finding")], restart_comments: true }, { restart_comments: true }]) {
      const refused = await add({ review: "r1", ...change });
      assert.equal(refused.body.reason, "review_name_used", refused.text);
    }
    assert.equal((await submit(args)).body.status, "already_submitted");
    assert.equal(posted().length, 1);
    assert.equal((await add({ review: "r2", comments: [c(3, "second finding")] })).isError, false);
    assert.equal((await add({ coverage: reviewed(core) })).isError, false, "the coverage is the run's, and is not sealed by a review");
    // A review that was not posted (writes off) seals nothing.
    e.configure({ CLAW_GITHUB_WRITES_ENABLED: "false" });
    const dry = await submit({ ...args, staged_review: "r2", body: "Dry." });
    assert.equal(dry.body.status, "dry_run", dry.text);
    assert.equal((await add({ review: "r2", comments: [c(2, "changed")], restart_comments: true })).isError, false);
  });

  test("S28 a review that is refused before anything is posted lifts the seal, so its set can be corrected, and one that is held keeps it", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    const c = (line: number, body: string) => ({ path: core[0], line, body });
    await add({ review: "r1", comments: [c(2, "first finding")] });
    // Refused for its coverage: nothing was posted, and the comments may still be corrected.
    const refused = await submit({ event: "REQUEST_CHANGES", staged_review: "r1" });
    assert.equal(refused.body.reason, "coverage_missing");
    assert.equal((await staged())[0]?.sealed.length, 0);
    assert.equal((await add({ review: "r1", comments: [c(3, "second finding")] })).isError, false);
    // Held for the acting user: the review carries the set, and it stays as it is.
    const held = await submit({ event: "APPROVE", staged_review: "r1", coverage: reviewed(core), risk_judgement: { level: "high", reason: "a person should look" } });
    assert.equal(held.body.status, "confirmation_required", held.text);
    assert.deepEqual((await staged())[0]?.sealed, ["r1"]);
    assert.equal((await add({ review: "r1", comments: [c(3, "third finding")] })).body.reason, "review_name_used");
  });

  test("S29 a name is sealed in its own draft: the same name on another head commit of the pull request, or in another review run, is free", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 1, tests: 0 });
    const c = { path: core[0], line: 2, body: "a finding" };
    await add({ review: "r1", comments: [c] });
    assert.equal((await submit({ event: "COMMENT", staged_review: "r1", coverage: reviewed(core) })).body.status, "submitted");
    assert.equal((await add({ review: "r1", comments: [c] })).body.reason, "review_name_used");
    // Another session of the same head: its own draft.
    assert.equal((await add({ review: "r1", comments: [c] }, { ...e.actor, sessionId: "s-9" })).isError, false);
    // Another pull request of the same head commit: keyed by it too.
    const draft = (await staged())[0];
    assert.deepEqual(draft?.sealed, ["r1"]);
    const other = { sessionId: e.actor.sessionId, repo: "AMD-AGI/demo", pr: 8, headSha: HEAD };
    assert.equal(await writeDraft(e.db, other, null, { coverage: [], texts: { r1: { comments: [c], notes: [] } }, sealed: [], coverageDigest: null }), true);
    assert.deepEqual((await readDraft(e.db, other))!.sealed, [], "pull request 8 has not sealed r1");
  });

  test("S30 coverage sent ahead is of the change it was judged against: the same head commit with another diff refuses it, and a restart of the coverage reads the change again", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 3, tests: 0 });
    await add({ coverage: reviewed(core) });
    const ok = await submit({ event: "COMMENT" });
    assert.equal(ok.body.status, "submitted", ok.text);
    // The base branch changed under the same head commit: the diff of a file is another one now.
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,2 +1,3 @@\n a\n+b-from-another-base\n c" };
    const stale = await submit({ event: "COMMENT", body: "Again." });
    assert.equal(stale.body.reason, "coverage_stale", stale.text);
    assert.equal(posted().length, 1);
    // Sent with the final call itself, the conclusions are of the call, not of the draft.
    assert.equal((await submit({ event: "COMMENT", body: "Own.", coverage: reviewed(core) })).body.reason, "coverage_stale", "what was sent ahead is checked whatever the call adds");
    const again = await add({ coverage: reviewed(core), restart_coverage: true });
    assert.equal(again.isError, false, again.text);
    assert.equal((await submit({ event: "COMMENT", body: "Now." })).body.status, "submitted");
    assert.equal(posted().length, 2);
  });

  test("S31 entries read against one change are never kept beside entries read against another: a call whose draft was recorded against another digest meanwhile keeps nothing", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 3, tests: 0 });
    await add({ coverage: reviewed(core.slice(0, 1)) });
    let fired = false;
    const query = e.db.query.bind(e.db);
    e.db.query = async (text, params) => {
      // Between this call's check and its write, another call restarts the coverage against a change that has moved on.
      if (!fired && /^\s*UPDATE claw_github_review_drafts SET coverage/.test(text)) {
        fired = true;
        await e.sql("UPDATE claw_github_review_drafts SET coverage_digest = 'another-change', version = version + 1");
      }
      return query(text, params);
    };
    const r = await add({ coverage: reviewed(core.slice(1)) });
    assert.equal(r.body.reason, "coverage_stale", r.text);
    assert.deepEqual(Object.keys((await staged())[0]?.coverage), [`f:${core[0]}`], "nothing of the call was kept");
  });

  test("S32 a restart of the coverage that is refused does not give the old entries the digest of the new plan: they are still of the change they were judged against", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 3, tests: 0 });
    await add({ coverage: reviewed(core) });
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,2 +1,3 @@\n a\n+b-from-another-base\n c" };
    // The restart reads the changed files again, stores that plan, and is refused for its entries: the old entries stay, as they were.
    const refused = await add({ coverage: [{ path: "src/not-in-the-change.ts", status: "reviewed" }], restart_coverage: true });
    assert.equal(refused.body.reason, "coverage_entries_refused");
    assert.equal(Object.keys((await staged())[0]?.coverage).length, 3);
    const stale = await submit({ event: "APPROVE" });
    assert.equal(stale.body.reason, "coverage_stale", stale.text);
    assert.equal(posted().length, 0);
    // Sent again as it should be, they are of the change in front of the review.
    assert.equal((await add({ coverage: reviewed(core), restart_coverage: true })).isError, false);
    assert.equal((await submit({ event: "APPROVE" })).body.status, "submitted");
  });

  test("S33 a refusal of a review sent again does not lift a seal that was there before it: the first try may have posted a review that GitHub has not listed", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    const c = (line: number, body: string) => ({ path: core[0], line, body });
    await add({ coverage: reviewed(core), review: "r1", comments: [c(2, "first finding")] });
    const args = { event: "REQUEST_CHANGES", body: "One finding.", staged_review: "r1" };
    // The first try ends in an error that does not say whether GitHub took the review: the set stays as the review carried it.
    e.gh.fail["/repos/AMD-AGI/demo/pulls/7/reviews"] = { status: 502, message: "bad gateway", method: "POST" };
    assert.equal((await submit(args)).body.reason, "github_error");
    delete e.gh.fail["/repos/AMD-AGI/demo/pulls/7/reviews"];
    assert.equal((await staged())[0]?.sealed[0], "r1");
    // Before the retry the base branch changed under the head commit, and the retry is refused: that refusal does not lift a seal it did not put there.
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,2 +1,3 @@\n a\n+b-from-another-base\n c" };
    assert.equal((await submit(args)).body.reason, "coverage_stale");
    assert.equal((await staged())[0]?.sealed[0], "r1", "the set is still the set of the review that may have been posted");
    assert.equal((await add({ review: "r1", comments: [c(3, "changed")], restart_comments: true })).body.reason, "review_name_used");
    assert.equal(e.gh.reviews.length, 0, "GitHub took no review");
  });

  test("S34 a held approval is posted only against the change whose coverage was checked when it was held", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    await add({ coverage: reviewed(core) });
    const judged = { level: "high", reason: "a person should look at this" };
    const held = await submit({ event: "APPROVE", risk_judgement: judged });
    assert.equal(held.body.status, "confirmation_required", held.text);
    const stored = (await e.sql("SELECT review FROM claw_github_confirmations"))[0]?.review;
    assert.match(String(stored.coverageDigest), /^[0-9a-f]{32}$/);
    // The base branch changed under the same head commit while it waited.
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,2 +1,3 @@\n a\n+b-from-another-base\n c" };
    const answer = await e.service.decide("u-bob", String(held.body.confirmation_id), "allow");
    assert.deepEqual([answer.body.status, answer.body.reason], ["stale", "coverage_stale"], JSON.stringify(answer.body));
    assert.equal(posted().length, 0);
    // The same confirmation against the unchanged change is posted.
    e.gh.files[0] = { ...e.gh.files[0]!, patch: PATCH };
    const second = await submit({ event: "APPROVE", risk_judgement: judged, body: "Again." });
    assert.equal(second.body.status, "confirmation_required", second.text);
    const ok = await e.service.decide("u-bob", String(second.body.confirmation_id), "allow");
    assert.equal(ok.body.status, "submitted", JSON.stringify(ok.body));
    assert.equal(posted().length, 1);
  });

  test("S35 a held approval keeps its digest when the deep review is switched off before it is confirmed", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    await add({ coverage: reviewed(core) });
    const held = await submit({ event: "APPROVE", risk_judgement: { level: "high", reason: "a person should look at this" } });
    assert.equal(held.body.status, "confirmation_required", held.text);
    e.configure({ CLAW_GITHUB_REVIEW_DEEP_ENABLED: "false" });
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,2 +1,3 @@\n a\n+b-from-another-base\n c" };
    const answer = await e.service.decide("u-bob", String(held.body.confirmation_id), "allow");
    assert.deepEqual([answer.body.status, answer.body.reason], ["stale", "coverage_stale"], JSON.stringify(answer.body));
    assert.equal(posted().length, 0);
  });

  test("S36 a draft a review is being made from is not changed: a call that arrives meanwhile is refused with nothing kept, a second review is refused too, and the mark is gone when the review is out", async () => {
    let during: (() => Promise<any>) | null = null;
    const answered: any[] = [];
    e = await reviewEnv({}, { coverage: "strict", deps: { completeFindingCheck: async () => { const f = during; during = null; if (f) answered.push(await f()); return "```json\n{\"findings\":[]}\n```"; } } });
    const { core } = synthetic({ core: 2, tests: 3 });
    const c = (line: number, body: string) => ({ path: core[0], line, body });
    await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read" }], review: "r1", comments: [c(2, "a finding")] });
    // While the approval is being made, a call says the tests were skipped after all, and a second review is asked for.
    during = async () => [await add({ coverage: [{ group: "tests/**", status: "skipped", note: "not read after all" }] }), await submit({ event: "COMMENT", body: "Meanwhile.", staged_review: "r1" })];
    const approve = await submit({ event: "APPROVE", staged_review: "r1" });
    assert.equal(approve.body.status, "submitted", approve.text);
    assert.deepEqual(answered[0].map((r: any) => r.body.reason), ["write_in_progress", "write_in_progress"]);
    assert.match(posted()[0]?.body.body, /\*\*Reviewed as groups\*\*/, "the review was made from the draft it read");
    assert.equal((await staged())[0]?.coverage["g:tests/**"].status, "reviewed", "and nothing of the call that came meanwhile was kept");
    // The review is out and the draft is free.
    assert.equal((await add({ coverage: [{ group: "tests/**", status: "skipped", note: "not read after all" }] })).isError, false);
    // A call that died leaves the mark, which lapses by itself.
    await e.sql("UPDATE claw_github_review_drafts SET busy_until = NOW() + INTERVAL '5 minutes'");
    assert.equal((await add({ coverage: reviewed(core) })).body.reason, "write_in_progress");
    await e.sql("UPDATE claw_github_review_drafts SET busy_until = NOW() - INTERVAL '1 second'");
    assert.equal((await add({ coverage: reviewed(core) })).isError, false);
  });

  test("S36b a review sent again after it was posted is found before the coverage sent ahead is asked of it, whatever coverage says by then", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 3 });
    await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read" }], review: "r1", comments: [{ path: core[0], line: 2, body: "a finding" }] });
    const args = { event: "APPROVE", staged_review: "r1" };
    assert.equal((await submit(args)).body.status, "submitted");
    // The answer was lost; before the retry a call says the tests were skipped, and the approval would now be refused for that.
    assert.equal((await add({ coverage: [{ group: "tests/**", status: "skipped", note: "not read after all" }] })).isError, false);
    const retry = await submit(args);
    assert.equal(retry.body.status, "already_submitted", retry.text);
    assert.equal(posted().length, 1);
    // A different review of the same head is made from the draft as it is now.
    assert.equal((await submit({ event: "APPROVE", body: "Another.", staged_review: "r1" })).body.reason, "coverage_incomplete");
  });

  test("S37 a review sent again finds the review it posted whatever coverage says by then: the marker is of the review's own words and comments, not of the body the service composed", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 3 });
    await add({ coverage: [...reviewed(core), { group: "tests/**", status: "reviewed", note: "read them against the code" }] });
    const first = await submit({ event: "COMMENT", body: "Looks fine." });
    assert.equal(first.body.status, "submitted", first.text);
    assert.match(posted()[0]?.body.body, /read them against the code/);
    // The note of the group is changed afterwards, so the body the service would compose is another one.
    await add({ coverage: [{ group: "tests/**", status: "reviewed", note: "read them one by one" }] });
    const retry = await submit({ event: "COMMENT", body: "Looks fine." });
    assert.equal(retry.body.status, "already_submitted", retry.text);
    assert.equal(posted().length, 1);
    // A review of other words is another review.
    assert.equal((await submit({ event: "COMMENT", body: "Another thought." })).body.status, "submitted");
    // One an earlier release made (the digest of the whole body) is still found.
    const body = posted()[0]?.body.body as string;
    const marker = /<!-- (claw-review:run:[0-9a-f]{12}:COMMENT:)([0-9a-f]{12}) -->/.exec(body);
    assert.ok(marker, "the new marker is in the body");
    const composed = body.split("\n\n---\nReviewed by")[0] as string;
    await add({ coverage: [{ group: "tests/**", status: "reviewed", note: "read them against the code" }] });
    e.gh.reviews.length = 0;
    e.gh.reviews.push({ id: 1234, state: "COMMENTED", user: { login: "bob" }, commit_id: HEAD, body: `${composed}\n\n---\n<!-- ${marker![1]}${reviewDigest(composed, [])} -->` });
    const before = posted().length;
    const old = await submit({ event: "COMMENT", body: "Looks fine." });
    assert.equal(old.body.status, "already_submitted", old.text);
    assert.equal(posted().length, before);
  });

  test("S38 the busy mark is a lease with an owner: the review that holds it renews it, and nobody else takes it off", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 1, tests: 0 });
    const key = { sessionId: e.actor.sessionId, repo: "AMD-AGI/demo", pr: 7, headSha: HEAD };
    assert.equal(await writeDraft(e.db, key, null, { coverage: [], texts: { r1: { comments: [{ path: "src/mod0/file0.ts", line: 2, side: "RIGHT", body: "x" }], notes: [] } }, sealed: [], coverageDigest: null }), true);
    const first = await beginReview(e.db, key, "r1");
    assert.equal(first.status, "ok");
    const token = (first as { token: string }).token;
    assert.equal((await beginReview(e.db, key, "r1")).status, "busy");
    // The review is long: its mark would lapse, and renewing it extends it, for its owner only.
    await e.sql("UPDATE claw_github_review_drafts SET busy_until = NOW() + INTERVAL '1 second'");
    assert.equal(await renewBusy(e.db, key, "someone-else"), false);
    const beforeRenew = (await readDraft(e.db, key))!;
    assert.equal(await renewBusy(e.db, key, token), true);
    // A call that read the draft while the mark had lapsed cannot write it after it was renewed.
    assert.equal(await writeDraft(e.db, key, beforeRenew.version, { coverage: [], texts: beforeRenew.texts, sealed: beforeRenew.sealed, coverageDigest: null }), false);
    const left = Number((await e.sql("SELECT EXTRACT(EPOCH FROM busy_until - NOW()) AS s FROM claw_github_review_drafts"))[0]?.s);
    assert.ok(left > 250, `renewed to ${left} s`);
    // Someone else's end does not take it off.
    await endReview(e.db, key, "someone-else", null);
    assert.equal((await readDraft(e.db, key))!.busy, true);
    // A mark that lapsed and was taken over is not taken off by the review that lost it.
    await e.sql("UPDATE claw_github_review_drafts SET busy_until = NOW() - INTERVAL '1 second'");
    const second = await beginReview(e.db, key, "r1");
    assert.equal(second.status, "ok");
    await endReview(e.db, key, token, null);
    assert.equal((await readDraft(e.db, key))!.busy, true, "the second review still holds it");
    // Nor does it lift the seal: the review that took over may have posted with that set.
    await endReview(e.db, key, token, "r1");
    assert.deepEqual((await readDraft(e.db, key))!.sealed, ["r1"]);
    await endReview(e.db, key, (second as { token: string }).token, null);
    assert.equal((await readDraft(e.db, key))!.busy, false);
    assert.deepEqual((await readDraft(e.db, key))!.sealed, ["r1"]);
  });

  test("S40 a review sent again is found before its comments are placed in the diff as it is now: a line that left the diff since does not make a posted review a refused one", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    await add({ coverage: reviewed(core), review: "r1", comments: [{ path: core[0], line: 3, body: "a finding on line 3" }] });
    const args = { event: "REQUEST_CHANGES", body: "One finding.", staged_review: "r1" };
    assert.equal((await submit(args)).body.status, "submitted");
    // The base branch changed under the head commit: the diff of the file has one line now, and line 3 is not in it.
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1 +1 @@\n-x\n+y" };
    const retry = await submit(args);
    assert.equal(retry.body.status, "already_submitted", retry.text);
    assert.equal(posted().length, 1);
    // A review that was not posted is placed in the diff as it is, and refused for what is not in it.
    assert.equal((await submit({ ...args, body: "Another." })).body.reason, "comments_outside_diff");
  });

  test("S41 a retry of a review whose comment a quoted line moved is found after the comment is placed, before the coverage sent ahead is asked of it", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,2 +1,3 @@\n first_line_of_code\n+second_line_of_code\n third_line_of_code" };
    await add({ coverage: reviewed(core), review: "r1", comments: [{ path: core[0], line: 1, body: "about the last line", existing_code: "third_line_of_code" }] });
    const args = { event: "REQUEST_CHANGES", body: "One finding.", staged_review: "r1" };
    assert.equal((await submit(args)).body.status, "submitted");
    assert.deepEqual(posted()[0]?.body.comments.map((c: any) => c.line), [3], "the quoted line moved it from line 1 to line 3");
    // Another file changes under the same head commit, so the coverage sent ahead is stale; the retry must still be found.
    e.gh.files[1] = { ...e.gh.files[1]!, patch: "@@ -1,2 +1,3 @@\n a\n+b-from-another-base\n c" };
    const retry = await submit(args);
    assert.equal(retry.body.status, "already_submitted", retry.text);
    assert.equal(posted().length, 1);
  });

  test("S42 a retry is found by the comments as they were asked for, however the diff has moved their quoted lines since: the review carries them apart from the placed ones", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,2 +1,3 @@\n first_line_of_code\n+second_line_of_code\n third_line_of_code" };
    await add({ coverage: reviewed(core), review: "r1", comments: [{ path: core[0], line: 1, body: "about the last line", existing_code: "third_line_of_code" }] });
    const args = { event: "REQUEST_CHANGES", body: "One finding.", staged_review: "r1" };
    assert.equal((await submit(args)).body.status, "submitted");
    assert.deepEqual(posted()[0]?.body.comments.map((c: any) => c.line), [3]);
    assert.match(posted()[0]?.body.body, /<!-- claw-review:asked:[0-9a-f]{12}:REQUEST_CHANGES:[0-9a-f]{12} -->/);
    // The base branch moved the quoted code to line 4, and the coverage sent ahead is stale: neither the line it was given (1) nor the one it was
    // first placed on (3) nor the one it would be placed on now (4) is the one the marker of the placed comments has.
    e.gh.files[0] = { ...e.gh.files[0]!, patch: "@@ -1,3 +1,4 @@\n first_line_of_code\n+inserted_line_of_code\n+second_line_of_code\n third_line_of_code" };
    e.gh.files[1] = { ...e.gh.files[1]!, patch: "@@ -1,2 +1,3 @@\n a\n+b-from-another-base\n c" };
    const retry = await submit(args);
    assert.equal(retry.body.status, "already_submitted", retry.text);
    assert.equal(posted().length, 1);
    // Fresh coverage given directly does not make it a second review either.
    const direct = await submit({ ...args, coverage: reviewed(core) });
    assert.equal(direct.body.status, "already_submitted", direct.text);
    assert.equal(posted().length, 1);
  });

  test("S13 a staged run left alone for a week is dropped the next time a run is begun", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 2, tests: 0 });
    await add({ coverage: reviewed(core) });
    await e.sql("UPDATE claw_github_review_drafts SET updated_at = NOW() - INTERVAL '8 days'");
    await add({ coverage: reviewed(core) }, { ...e.actor, sessionId: "s-3" });
    assert.deepEqual((await e.sql("SELECT session_id FROM claw_github_review_drafts")).map((r: any) => r.session_id), ["s-3"]);
  });

  test("S15 gh_pr_get says what a group may take, and to send in batches, only where that helps: a small change is told neither, a long list of source files only the batches", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    synthetic({ core: 3, tests: 0 });
    assert.deepEqual(((await e.service.getPr(e.actor, { pr: PR })).body as any).coverage, { required: ["src/mod0/file0.ts", "src/mod1/file1.ts", "src/mod2/file2.ts"], exempt: [] });
    synthetic({ core: 3, tests: 4 });
    const some = ((await e.service.getPr(e.actor, { pr: PR })).body as any).coverage;
    assert.deepEqual(some.groupable, { test: 4 });
    assert.match(some.how, /may be concluded as a group/);
    assert.doesNotMatch(some.how, /batches/);
    synthetic({ core: 60, tests: 0 });
    const long = ((await e.service.getPr(e.actor, { pr: PR })).body as any).coverage;
    assert.equal(long.groupable, undefined);
    assert.match(long.how, /^This list is long: send the conclusions in batches/);
  });

  test("S14 the staging call is audited as a read and spends no GitHub request once the changed files are known", async () => {
    e = await reviewEnv({}, { coverage: "strict" });
    const { core } = synthetic({ core: 4, tests: 0 });
    await add({ coverage: reviewed(core.slice(0, 2)) });
    const before = e.gh.calls.length;
    await add({ coverage: reviewed(core.slice(2)) });
    assert.equal(e.gh.calls.length, before, "the second call asked GitHub nothing");
    const rows = await e.sql("SELECT tool, result, detail, write, github_requests FROM claw_github_audit WHERE tool = 'gh_review_add_coverage' ORDER BY id");
    assert.deepEqual(rows.map((r: any) => [r.result, r.detail, r.write]), [["ok", "staged", false], ["ok", "staged", false]]);
    assert.equal(rows[1]?.github_requests, 0);
  });
});
