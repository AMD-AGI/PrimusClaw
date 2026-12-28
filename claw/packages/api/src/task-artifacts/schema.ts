// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The table of task artifacts: one row per task whose run is recorded and
 * leaves artifacts, from that moment on. Plain table and indexes; idempotent,
 * run from `initDb` on every start.
 *
 *   claw_task_artifacts   the task's owner and session, and once it is settled
 *                         its manifest and the retention of its artifacts.
 *                         A row with no `settled_at` is a task whose artifacts
 *                         are still to come.
 */
import type pg from "pg";

export const TASK_ARTIFACT_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS claw_task_artifacts (
    task_id         TEXT PRIMARY KEY,
    owner_user_id   TEXT NOT NULL,
    session_id      TEXT NOT NULL,
    manifest        JSONB,
    manifest_digest TEXT,
    retention_state TEXT,
    hold_until      TIMESTAMPTZ,
    released_at     TIMESTAMPTZ,
    settled_at      TIMESTAMPTZ,
    error           TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_artifacts_session ON claw_task_artifacts(session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_task_artifacts_held ON claw_task_artifacts(hold_until)
     WHERE retention_state = 'held'`,
];

export async function ensureTaskArtifactSchema(client: Pick<pg.PoolClient, "query">): Promise<void> {
  for (const sql of TASK_ARTIFACT_SCHEMA_SQL) await client.query(sql);
}
