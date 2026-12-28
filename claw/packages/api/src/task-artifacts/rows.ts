// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The rows of `claw_task_artifacts`. A row is written when a task's run is
 * recorded, by the statement that records it, and settled once when the run
 * has ended. Every read a caller makes names the owner: another user's task
 * is not found.
 */
import { codeChangeArtifactKey, type TaskArtifactManifest } from "@claw/protocol";
import { db } from "../infra/db.js";
import { sessionWorkspacePrefix } from "../workspace/prefix.js";
import type { RetentionColumns } from "./retention.js";

export interface TaskArtifactRow extends RetentionColumns {
  task_id: string;
  owner_user_id: string;
  session_id: string;
  manifest: TaskArtifactManifest | null;
  manifest_digest: string | null;
  settled_at: string | null;
  error: string | null;
}

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);

export function taskArtifactRowOf(r: Record<string, unknown>): TaskArtifactRow {
  return {
    ...(r as unknown as TaskArtifactRow),
    hold_until: iso(r.hold_until),
    released_at: iso(r.released_at),
    settled_at: iso(r.settled_at),
  };
}

/**
 * Where a task's artifacts are in the object store: the key of `name`, or with
 * `name` empty the prefix they all share. Null for a task not yet settled, or
 * of a kind that keeps none.
 */
export function taskArtifactKey(row: Pick<TaskArtifactRow, "owner_user_id" | "session_id" | "manifest">, name: string): string | null {
  if (row.manifest?.task_kind !== "code_change") return null;
  return codeChangeArtifactKey(sessionWorkspacePrefix(row.owner_user_id, row.session_id), name);
}

export async function getTaskArtifacts(owner: string, taskId: string): Promise<TaskArtifactRow | null> {
  const r = await db.query("SELECT * FROM claw_task_artifacts WHERE owner_user_id = $1 AND task_id = $2", [owner, taskId]);
  return r.rows[0] ? taskArtifactRowOf(r.rows[0]) : null;
}

/**
 * Release the hold, if it is still held, has not run out, and is the hold of
 * the manifest the caller names. The same conditions as `decideRelease`, kept
 * in the statement so a release racing the expiry or a second release is
 * decided by the row.
 */
export async function releaseTaskArtifacts(row: TaskArtifactRow, digest: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_task_artifacts SET retention_state = 'released', released_at = NOW()
      WHERE task_id = $1 AND owner_user_id = $2
        AND retention_state = 'held' AND hold_until > NOW() AND manifest_digest = $3`,
    [row.task_id, row.owner_user_id, digest],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Whether a session has a task whose artifacts are still to be held: not yet
 * settled (its artifacts are still to come), or held and not run out.
 */
export async function sessionHoldsArtifacts(sessionId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM claw_task_artifacts
      WHERE session_id = $1
        AND (settled_at IS NULL OR (retention_state = 'held' AND hold_until > NOW()))
      LIMIT 1`,
    [sessionId],
  );
  return r.rows.length > 0;
}

/** The held rows whose hold ran out, oldest first: what the expiry sweep deletes the artifacts of. */
export async function listExpiredHolds(limit: number): Promise<TaskArtifactRow[]> {
  const r = await db.query(
    `SELECT * FROM claw_task_artifacts
      WHERE retention_state = 'held' AND hold_until <= NOW()
      ORDER BY hold_until LIMIT $1`,
    [limit],
  );
  return r.rows.map(taskArtifactRowOf);
}

/**
 * Record that an expired hold's artifacts are deleted. Only a hold that is
 * still held and has run out moves: a release cannot reach one that ran out,
 * so the two never cross, and a second sweep of the same row changes nothing.
 */
export async function markHoldExpired(row: TaskArtifactRow): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_task_artifacts SET retention_state = 'expired'
      WHERE task_id = $1 AND retention_state = 'held' AND hold_until <= NOW()`,
    [row.task_id],
  );
  return (r.rowCount ?? 0) > 0;
}
