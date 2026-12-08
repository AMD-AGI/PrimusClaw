// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The two tables of code changes (`code-changes/routes.ts`). Plain tables and
 * indexes; idempotent, run from `initDb` on every start.
 *
 *   claw_code_changes           one row per change: the owner's id for it, the
 *                               normalised spec and its digest, and the run
 *                               options every attempt is started with
 *   claw_code_change_attempts   one row per attempt: its session and run, and
 *                               once it has ended its outcome, manifest and
 *                               the retention of its artifacts
 */
import type pg from "pg";

export const CODE_CHANGE_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS claw_code_changes (
    owner_user_id TEXT NOT NULL,
    change_id     TEXT NOT NULL,
    spec          JSONB NOT NULL,
    spec_digest   TEXT NOT NULL,
    run_options   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_user_id, change_id)
  )`,
  `CREATE TABLE IF NOT EXISTS claw_code_change_attempts (
    owner_user_id   TEXT NOT NULL,
    change_id       TEXT NOT NULL,
    attempt         INT NOT NULL,
    session_id      TEXT NOT NULL,
    run_id          TEXT,
    outcome         TEXT,
    violations      JSONB,
    detail          TEXT,
    manifest        JSONB,
    manifest_digest TEXT,
    retention_state TEXT,
    hold_until      TIMESTAMPTZ,
    released_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    settled_at      TIMESTAMPTZ,
    PRIMARY KEY (owner_user_id, change_id, attempt)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_code_change_attempts_session ON claw_code_change_attempts(session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_code_change_attempts_held ON claw_code_change_attempts(hold_until)
     WHERE retention_state = 'held'`,
];

export async function ensureCodeChangeSchema(client: pg.PoolClient): Promise<void> {
  for (const sql of CODE_CHANGE_SCHEMA_SQL) await client.query(sql);
}
