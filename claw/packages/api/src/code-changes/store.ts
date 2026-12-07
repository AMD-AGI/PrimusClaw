// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The rows of code changes and their attempts. Every read and write names the
 * owner: a change another user made is not found.
 */
import type { CodeChangeManifest, CodeChangeSpec, CodeChangeVerdict } from "@claw/protocol";
import { CODE_CHANGE_HOLD_DAYS } from "../config.js";
import { db } from "../infra/db.js";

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
  manifest: CodeChangeManifest | null;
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

export async function listAttempts(owner: string, changeId: string): Promise<AttemptRow[]> {
  const r = await db.query(
    "SELECT * FROM claw_code_change_attempts WHERE owner_user_id = $1 AND change_id = $2 ORDER BY attempt",
    [owner, changeId],
  );
  return r.rows.map(attemptOf);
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
 * False when the attempt is no longer this session's without a run: it was
 * taken back as abandoned (`reclaimAbandonedStart`) or already has its run.
 */
export async function setAttemptRun(owner: string, changeId: string, attempt: number, sessionId: string, runId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_code_change_attempts SET run_id = $4
      WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3 AND session_id = $5 AND run_id IS NULL`,
    [owner, changeId, attempt, runId, sessionId],
  );
  if ((r.rowCount ?? 0) === 0) return false;
  await db.query(
    "UPDATE claw_sessions SET config = jsonb_set(config, '{code_change,run_id}', to_jsonb($2::text)) WHERE session_id = $1 AND config ? 'code_change'",
    [sessionId, runId],
  );
  return true;
}

/** Take back an attempt whose run was never started, so the same number can be asked for again. */
export async function deleteUnstartedAttempt(owner: string, changeId: string, attempt: number, sessionId: string): Promise<void> {
  await db.query(
    "DELETE FROM claw_code_change_attempts WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3 AND session_id = $4 AND run_id IS NULL",
    [owner, changeId, attempt, sessionId],
  );
}

/**
 * Record how an attempt ended and start holding its artifacts. Written once:
 * a second settle of the same attempt changes nothing, so two readers that
 * settle it at the same time agree on the first.
 */
export async function settleAttempt(
  row: AttemptRow, verdict: CodeChangeVerdict, manifest: CodeChangeManifest, digest: string,
): Promise<AttemptRow> {
  await db.query(
    `UPDATE claw_code_change_attempts
        SET outcome = $4, violations = $5::jsonb, detail = $6, manifest = $7::jsonb, manifest_digest = $8,
            retention_state = 'held', hold_until = NOW() + ($9::int * INTERVAL '1 day'), settled_at = NOW()
      WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3 AND outcome IS NULL`,
    [row.owner_user_id, row.change_id, row.attempt, verdict.outcome, JSON.stringify(verdict.violations),
      verdict.detail, JSON.stringify(manifest), digest, CODE_CHANGE_HOLD_DAYS],
  );
  const r = await db.query(
    "SELECT * FROM claw_code_change_attempts WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3",
    [row.owner_user_id, row.change_id, row.attempt],
  );
  return attemptOf(r.rows[0]);
}

/**
 * Release the hold, if it is still held, has not run out, and is the hold of
 * the manifest the caller names. The same conditions as `decideRelease`, kept
 * in the statement so a release racing the expiry or a second release is
 * decided by the row.
 */
export async function releaseAttempt(row: AttemptRow, digest: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_code_change_attempts SET retention_state = 'released', released_at = NOW()
      WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3
        AND retention_state = 'held' AND hold_until > NOW() AND manifest_digest = $4`,
    [row.owner_user_id, row.change_id, row.attempt, digest],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Whether a session belongs to an attempt whose artifacts are still to be
 * held: running (its artifacts are still to come), or ended and held and not
 * run out. An attempt that never got a run has none to come.
 */
export async function sessionHoldsArtifacts(sessionId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM claw_code_change_attempts
      WHERE session_id = $1
        AND ((outcome IS NULL AND run_id IS NOT NULL) OR (retention_state = 'held' AND hold_until > NOW()))
      LIMIT 1`,
    [sessionId],
  );
  return r.rows.length > 0;
}

/** Attempts whose run is recorded and that are not settled, oldest first: what the expiry sweep settles if no caller does. */
export async function listUnsettledAttempts(limit: number): Promise<AttemptRow[]> {
  const r = await db.query(
    `SELECT * FROM claw_code_change_attempts
      WHERE outcome IS NULL AND run_id IS NOT NULL
      ORDER BY created_at LIMIT $1`,
    [limit],
  );
  return r.rows.map(attemptOf);
}

/** The held attempts whose hold ran out, oldest first: what the expiry sweep deletes the artifacts of. */
export async function listExpiredHolds(limit: number): Promise<AttemptRow[]> {
  const r = await db.query(
    `SELECT * FROM claw_code_change_attempts
      WHERE retention_state = 'held' AND hold_until <= NOW()
      ORDER BY hold_until LIMIT $1`,
    [limit],
  );
  return r.rows.map(attemptOf);
}

/**
 * Record that an expired hold's artifacts are deleted. Only a hold that is
 * still held and has run out moves: a release cannot reach one that ran out,
 * so the two never cross, and a second sweep of the same row changes nothing.
 */
export async function markHoldExpired(row: AttemptRow): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_code_change_attempts SET retention_state = 'expired'
      WHERE owner_user_id = $1 AND change_id = $2 AND attempt = $3
        AND retention_state = 'held' AND hold_until <= NOW()`,
    [row.owner_user_id, row.change_id, row.attempt],
  );
  return (r.rowCount ?? 0) > 0;
}
