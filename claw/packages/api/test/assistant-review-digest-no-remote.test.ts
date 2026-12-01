// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The review summary where remote agents are not enabled (assistant/review-digest.ts): `/approvals summary` has nothing to set the
 * interval with there and the table it is kept in does not exist, so the summary comes every 60 minutes and the sweep does not fail
 * for want of the table. Over a real Postgres with the production schema; skipped without DATABASE_URL, and a skip is not a pass.
 *
 *   X1 the table of the terminal summary's interval is absent, and the summary is told at the default 60 minutes, not before
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startWorld, type World } from "./support/assistant-world.js";

const skip = postgresSkipReason();

describe("the review summary without remote agents", { skip }, () => {
  let w: World;
  before(async () => { w = await startWorld({ CLAW_GITHUB_REVIEW_ENABLED: "true", CLAW_ASSISTANT_REVIEW_ITEMS: "true" }); });
  after(async () => { await w?.stop(); });

  test("X1 the interval is the default where nothing can set it", async () => {
    const digest = await import("../src/assistant/review-digest.js");
    assert.equal((await w.q("SELECT to_regclass('claw_remote_approval_settings') AS t"))[0].t, null, "no remote agents, no such table");
    await w.user("bob");
    const at = Date.UTC(2026, 10, 24, 6, 0, 0);
    await w.q(
      `INSERT INTO claw_work_items (item_id, user_id, seq, title, board_state, outcome, worker_session_id, kind, params, closed_at)
       VALUES ('kwi_nr_1', 'bob', 1, 'Review demo#1', 'done', 'accepted', 'sess-nr-1', 'review', $1::jsonb, NOW())`,
      [JSON.stringify({
        pr: { owner: "AMD-AGI", repo: "demo", number: 1 }, acting_as: "bob", requested_by: "alice", requester_label: "Alice A",
        requester_view: { status: "done", pr_url: "https://github.com/AMD-AGI/demo/pull/1", verdict: "comment", merged: false }, review_digest: { at },
      })],
    );
    assert.deepEqual(await digest.runReviewDigestSweep(at + 59 * 60_000), { told: 0, dropped: 0 });
    assert.deepEqual(await digest.runReviewDigestSweep(at + 60 * 60_000), { told: 1, dropped: 0 });
    const said = await w.q("SELECT text FROM claw_assistant_says WHERE user_id = 'bob'");
    assert.deepEqual(said.map((r) => String(r.text).split("\n")[1]), ["- demo#1: comment only"]);
  });
});
