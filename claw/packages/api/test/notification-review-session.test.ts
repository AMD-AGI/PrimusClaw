// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a run's end announces for the session of a review item (`recordRunFinished`), on a real Postgres with the assistant on: the
 * review tells its own outcome (the requester's end line, the reviewer's summary), so a completed run is not announced a second time as
 * "Run completed"; a failed run is. A session that is not a review item's (an ordinary one, and one bound to a pull request that no item backs)
 * is announced as before. Skipped without DATABASE_URL, and a skip is not a pass.
 *
 *   R1 the session of a review item, asked of someone or the owner's own: completed is not announced, failed is
 *   R2 an ordinary session, and one with `review_target` that no item runs in, are announced when completed (a long run that opted in)
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const skip = postgresSkipReason();

describe("run notifications of review item sessions", { skip }, () => {
  let h: AdmissionCluster;
  let outbox: typeof import("../src/notifications/outbox.js");
  const q = (text: string, params: unknown[] = []) => h.app.db.db.query(text, params);

  before(async () => {
    h = await startAdmissionCluster({ CLAW_NOTIFICATIONS_ENABLED: "true", CLAW_ASSISTANT_ENABLED: "true", NOTIFY_MIN_RUN_SECONDS: "60" });
    const crypto = await import("../src/crypto/user-env.js");
    crypto.initUserEnvCrypto();
    outbox = await import("../src/notifications/outbox.js");
    await q(
      "INSERT INTO claw_notification_subscriptions (subscription_id, owner_user_id, url, secret_enc) VALUES ($1, 'u1', 'https://hooks.example.com/claw', $2)",
      [outbox.newSubscriptionId(), crypto.encryptUserEnvValue("sub-secret")],
    );
  });
  after(async () => { await h?.stop(); });

  const target = { owner: "AMD-AGI", repo: "demo", number: 7 };
  let n = 0;
  /** A finished run of a session with `config`; `item`: a review item runs in it. Returns what its end announced. */
  async function finished(config: Record<string, unknown>, item: "none" | "asked" | "own", outcome: "completed" | "failed"): Promise<string[]> {
    n += 1;
    const sid = `s-${n}`;
    await q("DELETE FROM claw_notification_outbox");
    await q("INSERT INTO claw_sessions (session_id, name, user_id, mode, config) VALUES ($1, 'review', 'u1', 'claw', $2::jsonb)", [sid, JSON.stringify({ notify_on_finish: true, ...config })]);
    await q(
      `INSERT INTO claw_tasks (task_id, session_id, name, status, started_at, completed_at, metadata)
       VALUES ($1, $2, 'run', $3, NOW() - INTERVAL '120 seconds', NOW(), '{}'::jsonb)`,
      [`t-${n}`, sid, outcome],
    );
    if (item !== "none") {
      await q(
        `INSERT INTO claw_work_items (item_id, user_id, seq, title, board_state, worker_session_id, kind, params)
         VALUES ($1, 'u1', $2, 'Review demo#7', 'done', $3, 'review', $4::jsonb)`,
        [`kwi_${n}`, n, sid, JSON.stringify({ pr: target, acting_as: "u1", ...(item === "asked" ? { requested_by: "u2" } : {}) })],
      );
    }
    await outbox.recordRunFinished({ sessionId: sid, taskIds: [`t-${n}`], outcome, ...(outcome === "failed" ? { failureReason: "boom" } : {}) });
    return ((await q("SELECT payload FROM claw_notification_outbox ORDER BY id")).rows as Array<{ payload: { type: string } }>).map((r) => r.payload.type);
  }

  test("R1 the session of a review item: completed is not announced, failed is", async () => {
    const review = { acting_as: "u1", review_target: target };
    assert.deepEqual(await finished(review, "asked", "completed"), []);
    assert.deepEqual(await finished(review, "own", "completed"), []);
    assert.deepEqual(await finished(review, "asked", "failed"), ["run.failed"]);
    assert.deepEqual(await finished(review, "own", "failed"), ["run.failed"]);
  });

  test("R2 an ordinary session, and one bound to a pull request that no item runs in, are announced as before", async () => {
    assert.deepEqual(await finished({}, "none", "completed"), ["run.completed"]);
    assert.deepEqual(await finished({ acting_as: "u1", review_target: target }, "none", "completed"), ["run.completed"]);
    assert.deepEqual(await finished({ acting_as: "u1", review_target: target }, "none", "failed"), ["run.failed"]);
  });
});
