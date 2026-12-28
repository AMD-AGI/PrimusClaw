// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The two tables of code changes (`code-changes/routes.ts`). Plain tables and
 * indexes; idempotent, run from `initDb` on every start, after the task
 * artifacts' table (`task-artifacts/schema.ts`).
 *
 *   claw_code_changes           one row per change: the owner's id for it, the
 *                               normalised spec and its digest, and the run
 *                               options every attempt is started with
 *   claw_code_change_attempts   one row per attempt: its session and run, and
 *                               once it has ended its outcome. Its manifest and
 *                               the retention of its artifacts are the row of
 *                               its run's task in claw_task_artifacts.
 */
import type pg from "pg";
import pino from "pino";
import {
  taskManifestDigest,
  type CodeChangeArtifact, type CodeChangeOutcome, type TaskArtifactManifest,
} from "@claw/protocol";
import { MIGRATION_RETRY_CODES, type MigrationLockPolicy } from "../infra/migration-guard.js";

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
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_user_id, change_id, attempt)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_code_change_attempts_session ON claw_code_change_attempts(session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_code_change_attempts_run ON claw_code_change_attempts(run_id)`,
];

/** The columns an attempt kept before its manifest and retention moved to claw_task_artifacts. */
const MOVED_COLUMNS = ["manifest", "manifest_digest", "retention_state", "hold_until", "released_at", "settled_at"] as const;

/** A manifest as an attempt stored it before the move. */
interface StoredAttemptManifest {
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

/** The same artifacts and facts in the manifest every task has; its digest is computed again. */
export function taskManifestOfStored(m: StoredAttemptManifest): TaskArtifactManifest {
  return {
    version: 1,
    task_id: m.run_id,
    run_id: m.run_id,
    task_kind: "code_change",
    artifacts: m.artifacts,
    code_change: {
      change_id: m.change_id,
      attempt: m.attempt,
      spec_digest: m.spec_digest,
      base_commit: m.base_commit,
      outcome: m.outcome,
      violations: m.violations,
    },
  };
}

type Client = Pick<pg.PoolClient, "query">;

const logger = pino({ name: "db-migration" });

/** Whether any of the moved columns is still on claw_code_change_attempts. A catalog read: it takes no lock on the table. */
async function movedColumnsPresent(client: Client): Promise<boolean> {
  const present = await client.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = CURRENT_SCHEMA() AND table_name = 'claw_code_change_attempts' AND column_name = ANY($1)
      LIMIT 1`,
    [[...MOVED_COLUMNS]],
  );
  return present.rows.length > 0;
}

/**
 * Move the attempts' manifests and retention to claw_task_artifacts, once, in
 * one transaction: every attempt whose run is recorded gets the row of its
 * run's task, with its retention, hold and settlement times as stored, settled
 * or not; then the columns are dropped. An attempt whose run is not recorded
 * has no manifest and holds nothing, so it has no row to move: it gets one
 * when its run is recorded (`setAttemptRun`). Returns how many rows it wrote.
 *
 * Once the columns are gone it returns before it takes any lock. The move
 * itself waits at most `policy.lockTimeoutMs` for the table and is retried as
 * a whole, as `lockBoundedMigrationClient` retries one statement.
 */
export async function moveAttemptRetention(client: Client, policy: MigrationLockPolicy): Promise<number> {
  if (!(await movedColumnsPresent(client))) return 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await moveOnce(client, policy.lockTimeoutMs);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (!code || !MIGRATION_RETRY_CODES.has(code) || attempt >= policy.attempts) throw err;
      const pause = Math.min(policy.backoffMs * 2 ** (attempt - 1), policy.maxBackoffMs);
      logger.warn({ attempt, of: policy.attempts, code, pauseMs: pause }, "db.code_change_retention_move_lock_busy");
      await new Promise((r) => setTimeout(r, pause * (0.75 + Math.random() * 0.5)));
    }
  }
}

async function moveOnce(client: Client, lockTimeoutMs: number): Promise<number> {
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL lock_timeout = ${Math.max(1, Math.trunc(lockTimeoutMs))}`);
    await client.query("LOCK TABLE claw_code_change_attempts IN ACCESS EXCLUSIVE MODE");
    if (!(await movedColumnsPresent(client))) {
      await client.query("COMMIT");
      return 0;
    }
    const attempts = await client.query(
      `SELECT owner_user_id, session_id, run_id, manifest, retention_state, hold_until, released_at, settled_at
         FROM claw_code_change_attempts WHERE run_id IS NOT NULL`,
    );
    let moved = 0;
    for (const a of attempts.rows as Array<Record<string, unknown>>) {
      const manifest = a.manifest ? taskManifestOfStored(a.manifest as StoredAttemptManifest) : null;
      // A row already there is from an earlier move that a rollback undid: a
      // settlement in the columns since is the newer state.
      const r = await client.query(
        `INSERT INTO claw_task_artifacts
           (task_id, owner_user_id, session_id, manifest, manifest_digest, retention_state, hold_until, released_at, settled_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)
         ON CONFLICT (task_id) DO UPDATE SET
           manifest = EXCLUDED.manifest, manifest_digest = EXCLUDED.manifest_digest,
           retention_state = EXCLUDED.retention_state, hold_until = EXCLUDED.hold_until,
           released_at = EXCLUDED.released_at, settled_at = EXCLUDED.settled_at
         WHERE EXCLUDED.settled_at IS NOT NULL`,
        [a.run_id, a.owner_user_id, a.session_id, manifest ? JSON.stringify(manifest) : null,
          manifest ? taskManifestDigest(manifest) : null, a.retention_state, a.hold_until, a.released_at, a.settled_at],
      );
      moved += r.rowCount ?? 0;
    }
    await client.query("DROP INDEX IF EXISTS idx_code_change_attempts_held");
    await client.query(
      `ALTER TABLE claw_code_change_attempts ${MOVED_COLUMNS.map((c) => `DROP COLUMN IF EXISTS ${c}`).join(", ")}`,
    );
    await client.query("COMMIT");
    return moved;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export async function ensureCodeChangeSchema(client: Client, policy: MigrationLockPolicy): Promise<number> {
  for (const sql of CODE_CHANGE_SCHEMA_SQL) await client.query(sql);
  return moveAttemptRetention(client, policy);
}
