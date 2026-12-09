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
 * Every write is one statement, so a call is kept whole or not at all and calls that arrive together (a model may send several in one
 * turn) lose nothing, and every write is idempotent: an entry for a file or a group replaces the one before it, and a comment or note
 * already there is not added twice. The changed files the entries are judged against (`plan`) are only a cache of what GitHub said, kept
 * by their own statement so that a refused call does not read them again.
 *
 * Comments and notes belong to the review that takes them. When a review is out, `markTaken` moves exactly the ones it carried out of
 * what is still to be sent, in the same statement that keeps what it carried under its key (`taken`); comments that arrived meanwhile stay
 * for the next review. The same review sent again after a lost answer, even when later reviews have taken comments since, is given back
 * exactly what it carried, and so finds the review it posted.
 *
 * A draft not touched for {@link DRAFT_KEEP_DAYS} days is not there: it is not read, and the next call that sends something ahead drops it.
 */
import type { CoveragePlan } from "./coverage.js";
import type { Queryable } from "./store.js";

export interface DraftKey { sessionId: string; repo: string; pr: number; headSha: string }

/** An entry for one file (`path`) or for a group (`group`, as {@link parseGroup} read it). */
export interface StagedEntry { path?: string; group?: string; status: "reviewed" | "skipped"; note: string }

export interface Draft {
  plan: CoveragePlan | null;
  coverage: StagedEntry[];
  /** The inline comments and notes still to be sent with a review. */
  comments: unknown[];
  notes: unknown[];
  /** What each review that took comments or notes carried, by the review's key. */
  taken: Record<string, { comments: unknown[]; notes: unknown[] }>;
}

/** How long a run's draft is kept without being touched. */
export const DRAFT_KEEP_DAYS = 7;
/** The most reviews of one run whose comments are remembered for a retry; past it the memory starts over with the review that took comments last. */
const MAX_TAKEN_REVIEWS = 20;
/** The most entries one run keeps: more than a pull request has files (risk.ts MAX_FILES_READ), with room for its groups. */
export const MAX_STAGED_ENTRIES = 4000;

const keyParams = (k: DraftKey): unknown[] => [k.sessionId, k.repo.toLowerCase(), k.pr, k.headSha];
const entryKey = (e: StagedEntry): string => (e.group !== undefined ? `g:${e.group}` : `f:${e.path ?? ""}`);

/** The elements of the array in `column` that are not in the array parameter `param`, in their order (containment, as an element is an object). */
const without = (column: string, param: string): string => `COALESCE((
        SELECT jsonb_agg(t.e ORDER BY t.n) FROM jsonb_array_elements(${column}) WITH ORDINALITY AS t(e, n)
         WHERE NOT ${param}::jsonb @> jsonb_build_array(t.e)), '[]'::jsonb)`;

/** Drops the drafts nobody has touched for {@link DRAFT_KEEP_DAYS} days: a review item is at most a few hours old, and its session is gone long before. */
export async function purgeDrafts(db: Queryable): Promise<void> {
  await db.query("DELETE FROM claw_github_review_drafts WHERE updated_at < NOW() - ($1::bigint * INTERVAL '1 day')", [DRAFT_KEEP_DAYS]);
}

export async function readDraft(db: Queryable, key: DraftKey): Promise<Draft | null> {
  const r = await db.query(
    `SELECT plan, coverage, comments, notes, taken FROM claw_github_review_drafts
      WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4 AND updated_at >= NOW() - ($5::bigint * INTERVAL '1 day')`, [...keyParams(key), DRAFT_KEEP_DAYS]);
  const row = r.rows[0] as {
    plan: CoveragePlan | null; coverage: Record<string, StagedEntry> | null; comments: unknown[] | null; notes: unknown[] | null;
    taken: Draft["taken"] | null;
  } | undefined;
  if (!row) return null;
  const coverage = row.coverage ?? {};
  return {
    plan: row.plan ?? null,
    // In the order of the keys, so that the same entries read back the same way however they arrived.
    coverage: Object.keys(coverage).sort().map((k) => coverage[k] as StagedEntry),
    comments: row.comments ?? [],
    notes: row.notes ?? [],
    taken: row.taken ?? {},
  };
}

/** The changed files the run's coverage is judged against, kept once: later calls do not read them from GitHub again. */
export async function putPlan(db: Queryable, key: DraftKey, plan: CoveragePlan): Promise<void> {
  await db.query(
    `INSERT INTO claw_github_review_drafts AS d (session_id, repo, pr, head_sha, plan) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (session_id, repo, pr, head_sha) DO UPDATE SET plan = COALESCE(d.plan, EXCLUDED.plan), updated_at = NOW()`,
    [...keyParams(key), JSON.stringify(plan)]);
}

/**
 * One call's part of a review, in one statement: conclusions (an entry for a file or group that is there replaces it), and comments and
 * notes without the ones already kept. `restart` drops the comments and notes kept so far and keeps only these, and forgets which reviews
 * took earlier ones: a review sent after a restart is a new review, whatever its text, never the retry of one sent before it.
 */
export async function addToDraft(
  db: Queryable, key: DraftKey, part: { entries: readonly StagedEntry[]; comments: readonly unknown[]; notes: readonly unknown[]; restart: boolean },
): Promise<void> {
  const entries: Record<string, StagedEntry> = {};
  for (const e of part.entries) entries[entryKey(e)] = e;
  const appended = (column: "comments" | "notes"): string => `CASE WHEN $8::boolean THEN EXCLUDED.${column} ELSE d.${column} || COALESCE((
        SELECT jsonb_agg(t.e ORDER BY t.n) FROM jsonb_array_elements(EXCLUDED.${column}) WITH ORDINALITY AS t(e, n)
         WHERE NOT d.${column} @> jsonb_build_array(t.e)), '[]'::jsonb) END`;
  await db.query(
    `INSERT INTO claw_github_review_drafts AS d (session_id, repo, pr, head_sha, coverage, comments, notes) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb)
     ON CONFLICT (session_id, repo, pr, head_sha) DO UPDATE SET coverage = d.coverage || EXCLUDED.coverage,
       comments = ${appended("comments")}, notes = ${appended("notes")},
       taken = CASE WHEN $8::boolean THEN '{}'::jsonb ELSE d.taken END, updated_at = NOW()`,
    [...keyParams(key), JSON.stringify(entries), JSON.stringify(part.comments), JSON.stringify(part.notes), part.restart]);
}

/**
 * Says which review took these comments and notes: they leave what is to be sent, and are kept as what that review carried. The ones that
 * came after the draft was read stay.
 */
export async function markTaken(db: Queryable, key: DraftKey, reviewKey: string, taken: { comments: readonly unknown[]; notes: readonly unknown[] }): Promise<void> {
  await db.query(
    `UPDATE claw_github_review_drafts SET comments = ${without("comments", "$6")}, notes = ${without("notes", "$7")},
            taken = CASE WHEN (SELECT count(*) FROM jsonb_object_keys(taken)) >= $8::int THEN '{}'::jsonb ELSE taken END
                    || jsonb_build_object($5::text, jsonb_build_object('comments', $6::jsonb, 'notes', $7::jsonb)),
            updated_at = NOW()
      WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4`,
    [...keyParams(key), reviewKey, JSON.stringify(taken.comments), JSON.stringify(taken.notes), MAX_TAKEN_REVIEWS]);
}
