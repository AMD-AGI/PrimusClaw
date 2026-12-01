// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The summary of the reviews others asked of a person (assistant/review-digest.ts), on a real Postgres with the production schema.
 * Items are written as `freezeRequesterView` leaves a closed review (its view and its mark); how they get the mark is
 * assistant-review-items.test.ts (RD1), and the summary's words alone are assistant-review-digest-words.test.ts.
 * Skipped without DATABASE_URL, and a skip is not a pass.
 *
 *   S1  not before the interval after the first mark; then one message, the marks cleared; nothing marked, nothing said
 *   S2  the example of 2026-11-24: five reviews of three pull requests are one message of three lines, the three reviews of one is one line
 *   S3  how each ended is said as it was: approved and merged, approved only, changes requested, comment only, merged by someone else, stopped,
 *       no conclusion
 *   S4  `/approvals summary`: 240 waits four hours, 15 is the shortest, off says nothing and drops the marks; each person has their own
 *   S5  told once: two passes at once say one message, and a mark put back with the same first end is not said twice
 *   S6  a mark on an item that is open again is left and the item counts as still being reviewed; what waits for the person is said so
 *   S7  the person's language: the one they write to their assistant in
 *   S8  the assistant sweep that runs on every tick says it, with no loop of its own; a newer mark joins the first's summary
 *   S9  a pass takes the people whose own interval is up before it cuts its list: people with long intervals never keep one with a short
 *       interval waiting
 *   Q1  the one a review was sent for (`origin: on_behalf`) is told in one summary of their own, at their own interval, with whom they asked and
 *       what failed; the reviewer's summary of the same reviews is told at the same time and cleared apart from it
 *   Q2  a review the person typed, or one that was stopped, has no mark for the requester; the person's reviews they typed are not counted open
 *   Q3  a review sent for the person whose reviewer has no name on the item (the personal agent leaves `acting_as_name` out when it is empty) names
 *       the reviewer by `acting_as`, as the rest of Claw does; with neither it says "a colleague"
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startWorld, type World } from "./support/assistant-world.js";

const skip = postgresSkipReason();
const MIN = 60_000;

describe("the review summary", { skip }, () => {
  let w: World;
  let digest: typeof import("../src/assistant/review-digest.js");
  let store: typeof import("../src/remote-agents/store.js");
  const T0 = Date.UTC(2026, 10, 24, 6, 0, 0);

  before(async () => {
    w = await startWorld({ CLAW_GITHUB_REVIEW_ENABLED: "true", CLAW_ASSISTANT_REVIEW_ITEMS: "true", CLAW_REMOTE_AGENTS_ENABLED: "true" });
    digest = await import("../src/assistant/review-digest.js");
    store = await import("../src/remote-agents/store.js");
  });
  after(async () => { await w?.stop(); });
  beforeEach(async () => {
    await w.q(`TRUNCATE claw_work_items, claw_work_item_events, claw_assistant_says, claw_assistant_messages, claw_assistants, claw_sessions,
      claw_remote_approval_settings, claw_notification_outbox, claw_notification_subscriptions CASCADE`);
  });

  let counter = 0;
  /** A review asked of `owner` that closed, as `freezeRequesterView` leaves it: the view, and the mark at `at` (null: no mark). */
  async function ended(owner: string, pr: { repo: string; number: number }, o: {
    at?: number | null; verdict?: string | null; merged?: boolean; requester?: string; label?: string; state?: string; outcome?: string | null; requested?: boolean;
    /** Sent for the requester by their coordinator: `params.origin`, the reviewer's name, and the requester's own mark at `requesterAt`. */
    onBehalf?: boolean; reviewer?: string | null; requesterAt?: number | null; lastReport?: string | null;
  } = {}): Promise<string> {
    counter += 1;
    const id = `kwi_digest_${counter}`;
    const seq = Number((await w.q("SELECT COALESCE(MAX(seq), 0)::int + 1 AS n FROM claw_work_items WHERE user_id = $1", [owner]))[0].n);
    const state = o.state ?? "done";
    const params: Record<string, unknown> = {
      pr: { owner: "AMD-AGI", ...pr }, acting_as: owner, review_only: false,
      ...(o.requested === false ? {} : { requested_by: o.requester ?? "alice", requester_label: o.label ?? "Ada Quinn" }),
      // (`reviewer: null`: the personal agent left the name out, as it does when it has none)
      ...(o.onBehalf ? { origin: "on_behalf", ...(o.reviewer === null ? {} : { acting_as_name: o.reviewer ?? "Bo Chen" }) } : {}),
      ...(o.requesterAt === null || o.requesterAt === undefined ? {} : { requester_digest: { at: o.requesterAt } }),
      ...(state === "done" ? { requester_view: { status: "done", pr_url: `https://github.com/AMD-AGI/${pr.repo}/pull/${pr.number}`, verdict: o.verdict === undefined ? "approve" : o.verdict, merged: o.merged ?? true } } : {}),
      ...(o.at === null || o.at === undefined ? {} : { review_digest: { at: o.at } }),
    };
    await w.q(
      `INSERT INTO claw_work_items (item_id, user_id, seq, title, board_state, outcome, worker_session_id, kind, params, closed_at, last_report_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'review', $8::jsonb, CASE WHEN $5 = 'done' THEN NOW() END, $9)`,
      [id, owner, seq, `Review ${pr.repo}#${pr.number}`, state, o.outcome === undefined ? (state === "done" ? "accepted" : null) : o.outcome, `sess-${id}`, JSON.stringify(params), o.lastReport ?? null],
    );
    return id;
  }
  const says = async (user: string) => (await w.q("SELECT text, say_id FROM claw_assistant_says WHERE user_id = $1 ORDER BY created_at", [user])) as Array<{ text: string; say_id: string }>;
  const params = async (id: string) => (await w.item(id)).params as Record<string, any>;
  const writes = async (user: string, text: string) => {
    const a = await w.user(user);
    await w.q("INSERT INTO claw_assistant_messages (session_id, message_id, user_id, content) VALUES ($1, $2, $3, $4)", [a.routerSid, `m-${counter++}`, user, text]);
  };

  test("S1 nothing before the interval after the first mark; then one message and the marks cleared; nothing marked, nothing said", async () => {
    await w.user("bob");
    const a = await ended("bob", { repo: "Primus-SaFE", number: 926 }, { at: T0 });
    const b = await ended("bob", { repo: "Primus-SaFE", number: 927 }, { at: T0 + 20 * MIN, verdict: "request_changes", merged: false });
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 14 * MIN), { told: 0, dropped: 0 }, "not before the shortest interval");
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 59 * MIN), { told: 0, dropped: 0 }, "not before an hour from the first");
    assert.deepEqual(await says("bob"), []);
    assert.ok("review_digest" in await params(a) && "review_digest" in await params(b), "the marks wait");
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 60 * MIN), { told: 1, dropped: 0 }, "an hour from the first: the second one joins it");
    const [one, ...rest] = await says("bob");
    assert.deepEqual(rest, [], "one message");
    assert.equal(one!.text, [
      "[Review summary] In the last 60 min, 2 pull requests Ada Quinn asked you to review have a result: 1 approved and merged, 1 changes requested.",
      "- Primus-SaFE#926: approved, merged",
      "- Primus-SaFE#927: changes requested",
      "Still being reviewed: 0. Nothing needs you.",
      "Details: /board  ·  How often: /approvals summary <minutes>|off",
    ].join("\n"));
    assert.ok(!("review_digest" in await params(a)) && !("review_digest" in await params(b)), "the marks are cleared with it");
    assert.equal((await params(a)).requester_view.verdict, "approve", "and the requester's view is as it was");
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 10 * 60 * MIN), { told: 0, dropped: 0 }, "nothing new, nothing said");
    assert.equal((await says("bob")).length, 1);
  });

  test("S2 five reviews of three pull requests, three of them of one, are one message of three lines (2026-11-24 14:53 to 15:49: fifteen lines)", async () => {
    await w.user("bob");
    await writes("bob", "请帮我看看");
    for (const [i, [number, verdict, merged]] of ([[926, "request_changes", false], [926, "request_changes", false], [926, "request_changes", false], [927, "request_changes", false], [928, "approve", true]] as const).entries()) {
      await ended("bob", { repo: "Primus-SaFE", number }, { at: T0 + i * 10 * MIN, verdict, merged });
    }
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 60 * MIN), { told: 1, dropped: 0 });
    const [one] = await says("bob");
    assert.equal(one!.text, [
      "【代审汇总】过去 60 分钟，Ada Quinn 请你代审的 3 个 PR 有结果了（共审 5 次）：已批准并合入 1，要求修改 2。",
      "- Primus-SaFE#926：要求修改（审了 3 次）",
      "- Primus-SaFE#927：要求修改",
      "- Primus-SaFE#928：批准，已合入",
      "还在审 0 个。不需要你处理。",
      "详情：/board　间隔：/approvals summary <分钟>|off",
    ].join("\n"));
  });

  test("S3 each end is said as it was: approved and merged, approved only, changes requested, comment only, merged by someone else, stopped, no conclusion", async () => {
    await w.user("bob");
    const cases: Array<[number, string | null, boolean]> = [[1, "approve", true], [2, "approve", false], [3, "request_changes", false], [4, "comment", false], [5, "comment", true], [6, null, false], [7, null, true]];
    for (const [number, verdict, merged] of cases) await ended("bob", { repo: "demo", number }, { at: T0 + number, verdict, merged });
    // One that closed stopped with nothing posted (it could not run, its pull request was closed, the requester stopped it).
    const stopped = await ended("bob", { repo: "demo", number: 8 }, { at: T0 + 8, verdict: null, merged: false, outcome: "stopped" });
    await w.q("UPDATE claw_work_items SET params = jsonb_set(params, '{requester_view,status}', '\"stopped\"') WHERE item_id = $1", [stopped]);
    await digest.runReviewDigestSweep(T0 + 61 * MIN);
    const text = (await says("bob"))[0]!.text;
    assert.deepEqual(text.split("\n").slice(1, 9), [
      "- demo#1: approved, merged", "- demo#2: approved, not merged", "- demo#3: changes requested", "- demo#4: comment only",
      "- demo#5: merged", "- demo#6: ended", "- demo#7: merged", "- demo#8: stopped",
    ]);
    assert.ok(text.split("\n")[0]!.endsWith(": 1 approved and merged, 2 merged, 1 approved, not merged, 1 changes requested, 1 comment only, 1 stopped, 1 ended."), text);
  });

  test("S4 /approvals summary: 240 waits four hours, 15 is the shortest, off says nothing and drops the marks; each person has their own", async () => {
    await w.user("bob"); await w.user("carol"); await w.user("dave");
    await store.setTerminalSummaryMinutes("bob", 240, null);
    await store.setTerminalSummaryMinutes("carol", 15, null);
    await store.setTerminalSummaryMinutes("dave", 0, null);
    const b = await ended("bob", { repo: "demo", number: 1 }, { at: T0 });
    const c = await ended("carol", { repo: "demo", number: 2 }, { at: T0 });
    const d = await ended("dave", { repo: "demo", number: 3 }, { at: T0 });
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 16 * MIN), { told: 1, dropped: 1 }, "carol's fifteen minutes are up; dave's off drops his");
    assert.deepEqual([(await says("bob")).length, (await says("carol")).length, (await says("dave")).length], [0, 1, 0]);
    assert.ok("review_digest" in await params(b), "bob's wait");
    assert.ok(!("review_digest" in await params(c)) && !("review_digest" in await params(d)));
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 239 * MIN), { told: 0, dropped: 0 });
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 240 * MIN), { told: 1, dropped: 0 });
    assert.match((await says("bob"))[0]!.text, /^\[Review summary\] In the last 4 h, /);
  });

  test("S5 told once: two passes at once say one message, and the same first end put back is not said a second time", async () => {
    await w.user("bob");
    const id = await ended("bob", { repo: "demo", number: 1 }, { at: T0 });
    const [x, y] = await Promise.all([digest.runReviewDigestSweep(T0 + 61 * MIN), digest.runReviewDigestSweep(T0 + 61 * MIN)]);
    assert.equal(x.told + y.told, 1);
    assert.equal((await says("bob")).length, 1);
    // The last guard: the message's key is the person and their first end, so the same first end is stored once.
    await w.q("UPDATE claw_work_items SET params = params || $2::jsonb WHERE item_id = $1", [id, JSON.stringify({ review_digest: { at: T0 } })]);
    await digest.runReviewDigestSweep(T0 + 62 * MIN);
    assert.equal((await says("bob")).length, 1, "stored once, by its key");
    assert.ok(!("review_digest" in await params(id)), "and the mark is cleared again");
  });

  test("S6 an item that is open again keeps its mark and counts as still being reviewed; what waits for the person is said", async () => {
    await w.user("bob");
    const done = await ended("bob", { repo: "demo", number: 1 }, { at: T0 });
    const reopened = await ended("bob", { repo: "demo", number: 2 }, { at: T0, state: "in_progress", outcome: null });
    await ended("bob", { repo: "demo", number: 3 }, { state: "needs_you", outcome: null, at: null });
    await ended("bob", { repo: "demo", number: 4 }, { state: "in_progress", outcome: null, at: null, requested: false });
    await digest.runReviewDigestSweep(T0 + 60 * MIN);
    const lines = (await says("bob"))[0]!.text.split("\n");
    assert.deepEqual(lines.slice(1, 3), ["- demo#1: approved, merged", "Still being reviewed: 1. 1 wait for you; see /board."]);
    assert.ok(!("review_digest" in await params(done)));
    assert.ok("review_digest" in await params(reopened), "its mark waits for it to close");
  });

  test("S7 the person's language is the one they write to their assistant in", async () => {
    await w.user("bob"); await w.user("carol");
    await writes("carol", "你好，帮我看一下 PR");
    await ended("bob", { repo: "demo", number: 1 }, { at: T0 });
    await ended("carol", { repo: "demo", number: 1 }, { at: T0 });
    await digest.runReviewDigestSweep(T0 + 60 * MIN);
    assert.match((await says("bob"))[0]!.text, /^\[Review summary\]/);
    assert.match((await says("carol"))[0]!.text, /^【代审汇总】/);
  });
  test("S8 the assistant sweep of every tick tells it, with no loop of its own; a newer mark joins the first one's summary", async () => {
    const { sweepAssistant } = await import("../src/assistant/sweep.js");
    await w.user("bob");
    const old = await ended("bob", { repo: "demo", number: 1 }, { at: Date.now() - 61 * MIN });
    const fresh = await ended("bob", { repo: "demo", number: 2 }, { at: Date.now() - 5 * MIN });
    await sweepAssistant();
    const [one, ...rest] = await says("bob");
    assert.deepEqual(rest, []);
    assert.ok(one!.text.startsWith("[Review summary] In the last 61 min, 2 pull requests"), one!.text);
    assert.ok(!("review_digest" in await params(old)) && !("review_digest" in await params(fresh)), "the second joins the first: they are one summary");
    await sweepAssistant();
    assert.equal((await says("bob")).length, 1);
  });

  test("S9 the people a pass takes are those whose own interval is up: long intervals do not fill it and keep a short one waiting", async () => {
    for (const u of ["bob", "carol", "dave"]) await w.user(u);
    await store.setTerminalSummaryMinutes("bob", 240, null);
    await store.setTerminalSummaryMinutes("dave", 240, null);
    // Two people on four hours, marked first, and one on the default hour, marked later: a pass of two people.
    await ended("bob", { repo: "demo", number: 1 }, { at: T0 });
    await ended("dave", { repo: "demo", number: 2 }, { at: T0 + MIN });
    await ended("carol", { repo: "demo", number: 3 }, { at: T0 + 10 * MIN });
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 71 * MIN, 2), { told: 1, dropped: 0 });
    assert.deepEqual([(await says("bob")).length, (await says("dave")).length, (await says("carol")).length], [0, 0, 1]);
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 241 * MIN, 2), { told: 2, dropped: 0 }, "and theirs, when theirs is up");
  });

  test("Q1 the one a review was sent for is told in a summary of their own, with whom they asked and what failed; the reviewer's is told apart from it", async () => {
    await w.user("alice"); await w.user("bob");
    // Alice's coordinator sent three reviews to Bob (asked in her name); two ended, one failed and waits, one still runs.
    const a = await ended("bob", { repo: "demo", number: 1 }, { at: T0, requesterAt: T0, onBehalf: true });
    const b = await ended("bob", { repo: "demo", number: 2 }, { at: T0 + 10 * MIN, requesterAt: T0 + 10 * MIN, onBehalf: true, verdict: "request_changes", merged: false });
    await ended("bob", { repo: "demo", number: 3 }, { state: "needs_you", outcome: null, onBehalf: true, lastReport: "failed" });
    await ended("bob", { repo: "demo", number: 4 }, { state: "in_progress", outcome: null, onBehalf: true });
    await ended("bob", { repo: "demo", number: 5 }, { state: "in_progress", outcome: null }); // asked by Alice herself, typed: not counted in hers
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 59 * MIN), { told: 0, dropped: 0 });
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 60 * MIN), { told: 2, dropped: 0 }, "hers and Bob's, each once");
    const [hers] = await says("alice");
    assert.equal(hers!.text, [
      "[Review summary] In the last 60 min, 2 pull requests you asked Bo Chen to review have a result: 1 approved and merged, 1 changes requested.",
      "- demo#1: approved, merged",
      "- demo#2: changes requested",
      "Still being reviewed: 1. 1 failed and wait for you to ask again; see /board.",
      "Details: /board  ·  How often: /approvals summary <minutes>|off",
    ].join("\n"));
    const [his] = await says("bob");
    assert.match(his!.text, /^\[Review summary\] In the last 60 min, 2 pull requests Ada Quinn asked you to review have a result/);
    assert.equal((await says("alice")).length + (await says("bob")).length, 2);
    for (const id of [a, b]) {
      const p = await params(id);
      assert.deepEqual(["review_digest" in p, "requester_digest" in p], [false, false], "both marks are cleared with their own summary");
    }
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 10 * 60 * MIN), { told: 0, dropped: 0 });
  });

  test("Q1b the requester's own interval decides, apart from the reviewer's: off drops hers and leaves his", async () => {
    await w.user("alice"); await w.user("bob");
    await store.setTerminalSummaryMinutes("alice", 0, null);
    const id = await ended("bob", { repo: "demo", number: 1 }, { at: T0, requesterAt: T0, onBehalf: true });
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 60 * MIN), { told: 1, dropped: 1 });
    assert.deepEqual([(await says("alice")).length, (await says("bob")).length], [0, 1]);
    const p = await params(id);
    assert.deepEqual(["review_digest" in p, "requester_digest" in p], [false, false]);
  });

  test("Q2 a review without a requester's mark is not in the requester's summary: one the person typed, one they stopped", async () => {
    await w.user("alice"); await w.user("bob");
    await ended("bob", { repo: "demo", number: 1 }, { at: T0 });
    await ended("bob", { repo: "demo", number: 2 }, { at: null, requesterAt: null, onBehalf: true, outcome: "stopped" });
    await digest.runReviewDigestSweep(T0 + 60 * MIN);
    assert.deepEqual([(await says("alice")).length, (await says("bob")).length], [0, 1]);
  });

  test("Q3 a reviewer with no name on the item is named by who the review acts as, as elsewhere in Claw; with neither, a colleague", async () => {
    await w.user("alice"); await w.user("bob");
    await ended("bob", { repo: "demo", number: 1 }, { at: T0, requesterAt: T0, onBehalf: true, reviewer: null });
    await ended("bob", { repo: "demo", number: 2 }, { at: T0, requesterAt: T0, onBehalf: true, reviewer: "" });
    assert.deepEqual(await digest.runReviewDigestSweep(T0 + 60 * MIN), { told: 2, dropped: 0 });
    const [hers] = await says("alice");
    assert.match(hers!.text, /^\[Review summary\] In the last 60 min, 2 pull requests you asked bob to review have a result/);
    await w.q("TRUNCATE claw_work_items, claw_assistant_says CASCADE");
    const id = await ended("bob", { repo: "demo", number: 3 }, { at: T0, requesterAt: T0, onBehalf: true, reviewer: null });
    await w.q("UPDATE claw_work_items SET params = params - 'acting_as' WHERE item_id = $1", [id]);
    await digest.runReviewDigestSweep(T0 + 60 * MIN);
    const [bare] = await says("alice");
    assert.match(bare!.text, /you asked a colleague to review/);
  });
});
