// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The rows of code changes and their attempts. Every read and write names the
 * owner: a change another user made is not found. An attempt's manifest and
 * the retention of its artifacts are the row of its run's task in
 * claw_task_artifacts, read with the attempt and written with it.
 */
import type { CodeChangeSpec, CodeChangeVerdict, TaskArtifactManifest } from "@claw/protocol";
import { TASK_ARTIFACT_HOLD_DAYS } from "../config.js";
import { db } from "../infra/db.js";
import { sessionHoldsArtifacts } from "../task-artifacts/rows.js";

export interface CodeChangeRunOptions {
  workspaceId?: string;
  image?: string;
  resource?: Record<string, unknown>;
}

export interface CodeChangeRow {
  owner_user_id: string;
  change_id: string;
  spec: CodeChangeSpec;
  spec_digest: string;
  run_options: CodeChangeRunOptions;
  created_at: string;
}

export interface AttemptRow {
  owner_user_id: string;
  change_id: string;
  attempt: number;
  session_id: string;
  run_id: string | null;
  outcome: CodeChangeVerdict["outcome"] | null;
  violations: string[] | null;
  detail: string | null;
  manifest: TaskArtifactManifest | null;
  manifest_digest: string | null;
  retention_state: "held" | "released" | "expired" | null;
  hold_until: string | null;
  released_at: string | null;
  created_at: string;
  settled_at: string | null;
}

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);

function attemptOf(r: Record<string, unknown>): AttemptRow {
  return {
    ...(r as unknown as AttemptRow),
    hold_until: iso(r.hold_until),
    released_at: iso(r.released_at),
    created_at: iso(r.created_at) ?? "",
    settled_at: iso(r.settled_at),
  };
}

/**
 * The change under this owner and id: the one just written, or the one already
 * there. The caller compares digests: the same id with another spec is not
 * the same change.
 */
export async function upsertChange(
  owner: string, spec: CodeChangeSpec, digest: string, options: CodeChangeRunOptions,
): Promise<{ row: CodeChangeRow; created: boolean }> {
  const inserted = await db.query(
    `INSERT INTO claw_code_changes (owner_user_id, change_id, spec, spec_digest, run_options)
     VALUES ($1, $2, $3::jsonb, $4, $5::jsonb)
     ON CONFLICT (owner_user_id, change_id) DO NOTHING
     RETURNING *`,
    [owner, spec.change_id, JSON.stringify(spec), digest, JSON.stringify(options)],
  );
  if (inserted.rows[0]) return { row: changeOf(inserted.rows[0]), created: true };
  const row = await getChange(owner, spec.change_id);
  if (!row) throw new Error("code change vanished between insert and read");
  return { row, created: false };
}

function changeOf(r: Record<string, unknown>): CodeChangeRow {
  return { ...(r as unknown as CodeChangeRow), created_at: iso(r.created_at) ?? "" };
}

export async function getChange(owner: string, changeId: string): Promise<CodeChangeRow | null> {
  const r = await db.query("SELECT * FROM claw_code_changes WHERE owner_user_id = $1 AND change_id = $2", [owner, changeId]);
  return r.rows[0] ? changeOf(r.rows[0]) : null;
}

/** An attempt with its task's manifest and retention, which it has once its run is recorded. */
const SELECT_ATTEMPTS = `SELECT a.*, t.manifest, t.manifest_digest, t.retention_state, t.hold_until, t.released_at, t.settled_at
  FROM claw_code_change_attempts a LEFT JOIN claw_task_artifacts t ON t.task_id = a.run_id`;

export async function listAttempts(owner: string, changeId: string): Promise<AttemptRow[]> {
  const r = await db.query(
    `${SELECT_ATTEMPTS} WHERE a.owner_user_id = $1 AND a.change_id = $2 ORDER BY a.attempt`,
    [owner, changeId],
  );
  return r.rows.map(attemptOf);
}

/** The attempt whose run is this task, under its owner. */
export async function getAttemptByRun(owner: string, runId: string): Promise<AttemptRow | null> {
  const r = await db.query(`${SELECT_ATTEMPTS} WHERE a.owner_user_id = $1 AND a.run_id = $2`, [owner, runId]);
  return r.rows[0] ? attemptOf(r.rows[0]) : null;
}

/** Claim an attempt number for a session. False when another request has claimed it. */
export async function insertAttempt(
  owner: string, changeId: string, attempt: number, sessionId: string,
): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO claw_code_change_attempts (owner_user_id, change_id, attempt, session_id)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [owner, changeId, attempt, sessionId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Record the attempt's run, on the attempt and in its session's config, where
 * it tells dispatch that a later turn of the session is not the attempt's.
 * The same statement writes the row of the run's task in claw_task_artifacts,
 * so an attempt never has a run without it: from then on its artifacts are to
 * come, and its session is held. False when the attempt is no longer this
 * session's without a run: it was taken back as abandoned
 * (`reclaimAbandonedStart`) or already has its run.
 */
export async function setAttemptRun(owner: string, changeId: string, attempt: number, sessionId: string, runId: string): Promise<boolean> {
  const r = await db.query(
    `WITH a AS (
       UPDATE claw_code_change_attempts SET run_id = $4
        WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3 AND session_id = $5 AND run_id IS NULL
       RETURNING owner_user_id, session_id, run_id
     ), t AS (
       INSERT INTO claw_task_artifacts (task_id, owner_user_id, session_id)
       SELECT run_id, owner_user_id, session_id FROM a
       ON CONFLICT (task_id) DO NOTHING
     )
     SELECT COUNT(*)::int AS n FROM a`,
    [owner, changeId, attempt, runId, sessionId],
  );
  if (((r.rows[0] as { n?: number } | undefined)?.n ?? 0) === 0) return false;
  await db.query(
    "UPDATE claw_sessions SET config = jsonb_set(config, '{code_change,run_id}', to_jsonb($2::text)) WHERE session_id = $1 AND config ? 'code_change'",
    [sessionId, runId],
  );
  return true;
}

/**
 * Write the missing row of the run's task for every attempt that has a run and
 * none, as `setAttemptRun` would have: a replica from before claw_task_artifacts,
 * still serving during a rolling release, records only the run id. Narrowed to
 * one owner's change, one run or one session when given. Idempotent; returns
 * how many rows it wrote.
 */
export async function adoptAttemptTasks(
  scope: { owner?: string; changeId?: string; runId?: string; sessionId?: string } = {},
): Promise<number> {
  const params: string[] = [];
  const where = ["a.run_id IS NOT NULL", "NOT EXISTS (SELECT 1 FROM claw_task_artifacts t WHERE t.task_id = a.run_id)"];
  const narrow = (column: string, value: string | undefined) => {
    if (value === undefined) return;
    params.push(value);
    where.push(`a.${column} = $${params.length}`);
  };
  narrow("owner_user_id", scope.owner);
  narrow("change_id", scope.changeId);
  narrow("run_id", scope.runId);
  narrow("session_id", scope.sessionId);
  const r = await db.query(
    `INSERT INTO claw_task_artifacts (task_id, owner_user_id, session_id)
     SELECT a.run_id, a.owner_user_id, a.session_id FROM claw_code_change_attempts a WHERE ${where.join(" AND ")}
     ON CONFLICT (task_id) DO NOTHING`,
    params,
  );
  return r.rowCount ?? 0;
}

/** Whether a code change's session holds artifacts, its attempts' task rows written first. */
export async function codeChangeSessionHoldsArtifacts(sessionId: string): Promise<boolean> {
  await adoptAttemptTasks({ sessionId });
  return sessionHoldsArtifacts(sessionId);
}

/** Take back an attempt whose run was never started, so the same number can be asked for again. */
export async function deleteUnstartedAttempt(owner: string, changeId: string, attempt: number, sessionId: string): Promise<void> {
  await db.query(
    "DELETE FROM claw_code_change_attempts WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3 AND session_id = $4 AND run_id IS NULL",
    [owner, changeId, attempt, sessionId],
  );
}

/**
 * Record how an attempt ended and start holding its artifacts, on the attempt
 * and its task's row in one statement. Written once: a second settle of the
 * same attempt changes nothing, so two readers that settle it at the same time
 * agree on the first.
 */
export async function settleAttempt(
  row: AttemptRow, verdict: CodeChangeVerdict, manifest: TaskArtifactManifest, digest: string,
): Promise<AttemptRow> {
  await db.query(
    `WITH t AS (
       UPDATE claw_task_artifacts
          SET manifest = $7::jsonb, manifest_digest = $8, retention_state = 'held',
              hold_until = NOW() + ($9::int * INTERVAL '1 day'), settled_at = NOW()
        WHERE task_id = $10 AND settled_at IS NULL
        RETURNING task_id
     )
     UPDATE claw_code_change_attempts
        SET outcome = $4, violations = $5::jsonb, detail = $6
      WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3 AND outcome IS NULL AND EXISTS (SELECT 1 FROM t)`,
    [row.owner_user_id, row.change_id, row.attempt, verdict.outcome, JSON.stringify(verdict.violations),
      verdict.detail, JSON.stringify(manifest), digest, TASK_ARTIFACT_HOLD_DAYS, row.run_id],
  );
  const r = await db.query(
    `${SELECT_ATTEMPTS} WHERE a.owner_user_id = $1 AND a.change_id = $2 AND a.attempt = $3`,
    [row.owner_user_id, row.change_id, row.attempt],
  );
  return attemptOf(r.rows[0]);
}

/** Attempts whose run is recorded and that are not settled, oldest first: what the expiry sweep settles if no caller does. */
export async function listUnsettledAttempts(limit: number): Promise<AttemptRow[]> {
  const r = await db.query(
    `${SELECT_ATTEMPTS} WHERE a.outcome IS NULL AND t.task_id IS NOT NULL AND t.settled_at IS NULL
      ORDER BY a.created_at LIMIT $1`,
    [limit],
  );
  return r.rows.map(attemptOf);
}
