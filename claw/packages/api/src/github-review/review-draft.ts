// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The part of a large review a session sends ahead of its `gh_review_submit`, kept by the server (`gh_review_add_coverage`).
 *
 * A review of hundreds of files has more to say than one tool call can carry, so the conclusions on the changed files, and the inline
 * comments and notes, may arrive in several calls. They are kept per review run: one session's reading of one head commit of one pull
 * request, the same pair a review's marker names (`runId`). Nothing here posts anything and every check stays in the service, which reads
 * the whole of it again at the final call.
 *
 * Every write is one statement, so calls that arrive together (a model may send several in one turn) lose nothing, and every write is
 * idempotent: an entry for a file or a group replaces the one before it, and a comment or note already there is not added twice. What a
 * review that was posted carried is marked used (`markUsed`), so a later review of the same head does not post it again, while the same
 * review sent again after a lost answer is still given it, and finds the one it posted.
 */
import type { CoveragePlan } from "./coverage.js";
import type { Queryable } from "./store.js";

export interface DraftKey { sessionId: string; repo: string; pr: number; headSha: string }

/** An entry for one file (`path`) or for a group (`group`, as {@link parseGroup} read it). */
export interface StagedEntry { path?: string; group?: string; status: "reviewed" | "skipped"; note: string }

export interface Draft {
  plan: CoveragePlan | null;
  coverage: StagedEntry[];
  comments: unknown[];
  notes: unknown[];
  /** The key of the review that took the comments and notes (`markUsed`); null while they are still to be sent. */
  usedBy: string | null;
}

/** How long a run's draft is kept without being touched. */
export const DRAFT_KEEP_DAYS = 7;
/** The most entries one run keeps: more than a pull request has files (risk.ts MAX_FILES_READ), with room for its groups. */
export const MAX_STAGED_ENTRIES = 4000;

const keyParams = (k: DraftKey): unknown[] => [k.sessionId, k.repo.toLowerCase(), k.pr, k.headSha];
const entryKey = (e: StagedEntry): string => (e.group !== undefined ? `g:${e.group}` : `f:${e.path ?? ""}`);

/** Drops the drafts nobody has touched for {@link DRAFT_KEEP_DAYS} days: a review item is at most a few hours old, and its session is gone long before. */
export async function purgeDrafts(db: Queryable): Promise<void> {
  await db.query("DELETE FROM claw_github_review_drafts WHERE updated_at < NOW() - ($1::bigint * INTERVAL '1 day')", [DRAFT_KEEP_DAYS]);
}

export async function readDraft(db: Queryable, key: DraftKey): Promise<Draft | null> {
  const r = await db.query(
    `SELECT plan, coverage, comments, notes, posted_key FROM claw_github_review_drafts
      WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4`, keyParams(key));
  const row = r.rows[0] as { plan: CoveragePlan | null; coverage: Record<string, StagedEntry> | null; comments: unknown[] | null; notes: unknown[] | null; posted_key: string | null } | undefined;
  if (!row) return null;
  const coverage = row.coverage ?? {};
  return {
    plan: row.plan ?? null,
    // In the order of the keys, so that the same entries read back the same way however they arrived.
    coverage: Object.keys(coverage).sort().map((k) => coverage[k] as StagedEntry),
    comments: row.comments ?? [],
    notes: row.notes ?? [],
    usedBy: row.posted_key ?? null,
  };
}

/** The changed files the run's coverage is judged against, kept once: later calls do not read them from GitHub again. */
export async function putPlan(db: Queryable, key: DraftKey, plan: CoveragePlan): Promise<void> {
  await db.query(
    `INSERT INTO claw_github_review_drafts AS d (session_id, repo, pr, head_sha, plan) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (session_id, repo, pr, head_sha) DO UPDATE SET plan = COALESCE(d.plan, EXCLUDED.plan), updated_at = NOW()`,
    [...keyParams(key), JSON.stringify(plan)]);
}

/** Adds conclusions, one entry for each file or group: an entry for one that is there replaces it. */
export async function addEntries(db: Queryable, key: DraftKey, entries: readonly StagedEntry[]): Promise<void> {
  const object: Record<string, StagedEntry> = {};
  for (const e of entries) object[entryKey(e)] = e;
  await db.query(
    `INSERT INTO claw_github_review_drafts AS d (session_id, repo, pr, head_sha, coverage) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (session_id, repo, pr, head_sha) DO UPDATE SET coverage = d.coverage || EXCLUDED.coverage, updated_at = NOW()`,
    [...keyParams(key), JSON.stringify(object)]);
}

/**
 * Adds inline comments and notes, without the ones already kept. They replace what was kept when `restart` says so, and when the
 * review that took the earlier ones has been posted: those were its own.
 */
export async function addText(db: Queryable, key: DraftKey, text: { comments: readonly unknown[]; notes: readonly unknown[]; restart: boolean }): Promise<void> {
  const fresh = (column: "comments" | "notes"): string => `CASE WHEN $7::boolean OR d.posted_key IS NOT NULL THEN EXCLUDED.${column} ELSE d.${column} || COALESCE((
        SELECT jsonb_agg(t.e ORDER BY t.n) FROM jsonb_array_elements(EXCLUDED.${column}) WITH ORDINALITY AS t(e, n)
         WHERE NOT d.${column} @> jsonb_build_array(t.e)), '[]'::jsonb) END`;
  await db.query(
    `INSERT INTO claw_github_review_drafts AS d (session_id, repo, pr, head_sha, comments, notes) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
     ON CONFLICT (session_id, repo, pr, head_sha) DO UPDATE SET comments = ${fresh("comments")}, notes = ${fresh("notes")}, posted_key = NULL, updated_at = NOW()`,
    [...keyParams(key), JSON.stringify(text.comments), JSON.stringify(text.notes), text.restart]);
}

/** Says which review took the comments and notes: the one sent again keeps them, any other does not (see the header). */
export async function markUsed(db: Queryable, key: DraftKey, reviewKey: string): Promise<void> {
  await db.query(
    "UPDATE claw_github_review_drafts SET posted_key = $5, updated_at = NOW() WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4",
    [...keyParams(key), reviewKey]);
}
