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
 * The conclusions on the files are the run's: they describe what was read of that head, whatever review is made of it. The inline comments
 * and notes are a review's own, and are kept under a name the session gives that review (`review`): the final call names the same one
 * (`staged_review`) to carry them. A review that names none carries none, and the same review sent again after a lost answer names the
 * same set and carries the same comments, so it finds the review it posted. Nothing is marked used or taken back: which comments a review
 * carries is what its own call says.
 *
 * A review is made from the draft it reads, and nothing may change that draft until the review is out. A review that begins (`beginReview`)
 * marks the draft busy, and seals the set it names so that it does not change between the comments a review carried and the same review
 * sent again, in the one version-checked write its read is made from: a call that sends something ahead is refused while the draft is busy
 * or the name is sealed, and a call that read the draft before that cannot write over it. The review ends it (`endReview`): the busy mark
 * goes (it also lapses by itself, after {@link BUSY_SECONDS}, for a call that died), and a seal this review put there is lifted if the
 * review was refused before anything was posted; any other end leaves it (a name is cheap, and a new payload takes a new one).
 *
 * The conclusions are of the change they were judged against, and the draft says which: `coverage_digest` is the digest of the plan the entries
 * were read against (`CoveragePlan.digest`), written with them in the same statement, so that no plan installed later can stand for entries
 * it did not check. A call whose entries were read against another change than the entries kept is refused, and the final call compares the
 * digest with the change in front of it.
 *
 * A call is kept whole or not at all, and calls that arrive together lose nothing and cannot together pass a limit that each passes alone:
 * a call reads the draft, checks it against the limits, and writes the whole of its result in one statement that holds only while the draft
 * is still at the `version` it read (`writeDraft`); when another call got there first, it reads again and checks again. The changed files the
 * entries are judged against (`plan`) are only a cache of what GitHub said, kept by their own statement so that a refused call does not read
 * them again.
 *
 * A draft not touched for {@link DRAFT_KEEP_DAYS} days is not there: it is not read, and the next call that sends something ahead drops it.
 */
import { randomUUID } from "node:crypto";
import type { CoveragePlan } from "./coverage.js";
import type { Queryable } from "./store.js";

export interface DraftKey { sessionId: string; repo: string; pr: number; headSha: string }

/** An entry for one file (`path`) or for a group (`group`, as {@link parseGroup} read it). */
export interface StagedEntry { path?: string; group?: string; status: "reviewed" | "skipped"; note: string }

/** The inline comments and notes of one review. */
export interface ReviewText { comments: unknown[]; notes: unknown[] }

export interface Draft {
  /** Counts the writes: a write holds only while the draft is still at the version it was made from. */
  version: number;
  plan: CoveragePlan | null;
  coverage: StagedEntry[];
  /** The comments and notes sent ahead, by the name of the review they are for. */
  texts: Record<string, ReviewText>;
  /** The names of the sets a review has taken to carry (see the header): they are not changed. */
  sealed: string[];
  /** The digest of the change the entries in `coverage` were judged against; null when there are none. */
  coverageDigest: string | null;
  /** A review is being made from this draft (and the mark has not lapsed). */
  busy: boolean;
  /** Who holds the mark: the token `beginReview` gave the review, which renews it and is the only one that takes it off. */
  busyBy: string | null;
}

/** How long a draft stays marked busy for a review that is being made; a review that ends takes the mark off at once. */
export const BUSY_SECONDS = 300;
/** How long a run's draft is kept without being touched. */
export const DRAFT_KEEP_DAYS = 7;
/** The most entries one run keeps: more than a pull request has files (risk.ts MAX_FILES_READ), with room for its groups. */
export const MAX_STAGED_ENTRIES = 4000;
/** The most reviews of one run that have comments or notes sent ahead. */
export const MAX_STAGED_REVIEWS = 20;

const keyParams = (k: DraftKey): unknown[] => [k.sessionId, k.repo.toLowerCase(), k.pr, k.headSha];
export const entryKey = (e: StagedEntry): string => (e.group !== undefined ? `g:${e.group}` : `f:${e.path ?? ""}`);

/** The name of a review's comments: a few plain characters, so that it is no key an object treats specially in a way a test has not seen. */
export const isReviewName = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(s);

/** The comments and notes sent ahead for a review of this name, if any (an own entry of the map: a name is never looked up on the prototype). */
export function textOf(draft: Pick<Draft, "texts">, name: string): ReviewText | undefined {
  return Object.hasOwn(draft.texts, name) ? draft.texts[name] : undefined;
}

/** Forgets the changed files the run's coverage is judged against, so that the next call that sends coverage reads them again (a restart of the coverage). */
export async function dropPlan(db: Queryable, key: DraftKey): Promise<void> {
  await db.query(
    "UPDATE claw_github_review_drafts SET plan = NULL, version = version + 1, updated_at = NOW() WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4",
    keyParams(key));
}

/** Drops the drafts nobody has touched for {@link DRAFT_KEEP_DAYS} days: a review item is at most a few hours old, and its session is gone long before. */
export async function purgeDrafts(db: Queryable): Promise<void> {
  await db.query("DELETE FROM claw_github_review_drafts WHERE updated_at < NOW() - ($1::bigint * INTERVAL '1 day')", [DRAFT_KEEP_DAYS]);
}

export async function readDraft(db: Queryable, key: DraftKey): Promise<Draft | null> {
  const r = await db.query(
    `SELECT version, plan, coverage, texts, sealed, coverage_digest, (busy_until IS NOT NULL AND busy_until > NOW()) AS busy, busy_by FROM claw_github_review_drafts
      WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4 AND updated_at >= NOW() - ($5::bigint * INTERVAL '1 day')`, [...keyParams(key), DRAFT_KEEP_DAYS]);
  const row = r.rows[0] as {
    version: number; plan: CoveragePlan | null; coverage: Record<string, StagedEntry> | null; texts: Record<string, ReviewText> | null; sealed: string[] | null;
    coverage_digest: string | null; busy: boolean | null; busy_by: string | null;
  } | undefined;
  if (!row) return null;
  const coverage = row.coverage ?? {};
  return {
    version: Number(row.version),
    plan: row.plan ?? null,
    // In the order of the keys, so that the same entries read back the same way however they arrived.
    coverage: Object.keys(coverage).sort().map((k) => coverage[k] as StagedEntry),
    texts: row.texts ?? {},
    sealed: row.sealed ?? [],
    coverageDigest: row.coverage_digest ?? null,
    busy: row.busy === true,
    busyBy: row.busy_by ?? null,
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
 * Writes the draft as it is to be after a call, in one statement, if it is still the one that was read (`expected`, its version; null when
 * there was none). False when another call wrote first: read again, check again, and write again.
 */
export async function writeDraft(
  db: Queryable, key: DraftKey, expected: number | null,
  next: { coverage: readonly StagedEntry[]; texts: Readonly<Record<string, ReviewText>>; sealed: readonly string[]; coverageDigest: string | null; busyBy?: string | null },
): Promise<boolean> {
  const coverage: Record<string, StagedEntry> = {};
  for (const e of next.coverage) coverage[entryKey(e)] = e;
  const values = [JSON.stringify(coverage), JSON.stringify(next.texts), JSON.stringify(next.sealed), next.coverageDigest, next.busyBy ?? null, BUSY_SECONDS];
  if (expected === null) {
    const r = await db.query(
      `INSERT INTO claw_github_review_drafts (session_id, repo, pr, head_sha, coverage, texts, sealed, coverage_digest, busy_by, busy_until, version)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9::text, CASE WHEN $9::text IS NOT NULL THEN NOW() + ($10::bigint * INTERVAL '1 second') ELSE NULL END, 1)
       ON CONFLICT (session_id, repo, pr, head_sha) DO NOTHING`,
      [...keyParams(key), ...values]);
    return (r.rowCount ?? 0) > 0;
  }
  const r = await db.query(
    `UPDATE claw_github_review_drafts SET coverage = $5::jsonb, texts = $6::jsonb, sealed = $7::jsonb, coverage_digest = $8,
            busy_by = $9::text, busy_until = CASE WHEN $9::text IS NOT NULL THEN NOW() + ($10::bigint * INTERVAL '1 second') ELSE NULL END, version = version + 1, updated_at = NOW()
      WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4 AND version = $11`,
    [...keyParams(key), ...values, expected]);
  return (r.rowCount ?? 0) > 0;
}

const BEGIN_ATTEMPTS = 8;

/** What `beginReview` answers: no draft, a draft that is busy, no set of the name asked for, or the draft the review is made from. */
export type Begun =
  | { status: "none" }
  | { status: "busy" }
  | { status: "no_set"; draft: Draft }
  | { status: "ok"; draft: Draft; set: ReviewText | undefined; sealedNow: boolean; token: string };

/**
 * Begins a review made from the draft: marks it busy under a token of its own and, when the review names a set, seals it, in one write made
 * from the draft that is returned, so that what the review carries is exactly that and nothing sent ahead changes it until the review ends.
 * The review renews the mark while it works (`renewBusy`) and is the only one that takes it off. A set that is sealed already is returned as
 * it is, with `sealedNow` false: whoever sealed it first may have posted the review, and this one must not lift the seal.
 */
export async function beginReview(db: Queryable, key: DraftKey, name: string | null): Promise<Begun> {
  for (let attempt = 0; attempt < BEGIN_ATTEMPTS; attempt++) {
    const draft = await readDraft(db, key);
    if (!draft) return { status: "none" };
    if (draft.busy) return { status: "busy" };
    const set = name === null ? undefined : textOf(draft, name);
    if (name !== null && !set) return { status: "no_set", draft };
    const sealedNow = name !== null && !draft.sealed.includes(name);
    const sealed = sealedNow ? [...draft.sealed, name as string] : draft.sealed;
    const token = randomUUID();
    if (await writeDraft(db, key, draft.version, { coverage: draft.coverage, texts: draft.texts, sealed, coverageDigest: draft.coverageDigest, busyBy: token })) {
      return { status: "ok", draft: { ...draft, sealed, busy: true, busyBy: token, version: draft.version + 1 }, set, sealedNow, token };
    }
  }
  return { status: "busy" };
}

/**
 * Keeps the busy mark of a review that is still being made from lapsing; false when it is no longer this review's. It counts as a write, so that
 * a call that read the draft while the mark had lapsed cannot write it after the mark was renewed.
 */
export async function renewBusy(db: Queryable, key: DraftKey, token: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_github_review_drafts SET busy_until = NOW() + ($6::bigint * INTERVAL '1 second'), version = version + 1
      WHERE session_id = $1 AND repo = $2 AND pr = $3 AND head_sha = $4 AND busy_by = $5`, [...keyParams(key), token, BUSY_SECONDS]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Ends a review made from the draft: its busy mark goes, and the seal of the name goes with it when `lift` names it (a review refused before
 * anything was posted). Both only if the mark is still the review's own: a review that lost its lease (it lapsed, and another review began)
 * takes nothing off and lifts nothing, since the other may have posted with that set.
 */
export async function endReview(db: Queryable, key: DraftKey, token: string, lift: string | null): Promise<void> {
  for (let attempt = 0; attempt < BEGIN_ATTEMPTS; attempt++) {
    const draft = await readDraft(db, key);
    if (!draft) return;
    if (draft.busyBy !== token) return;
    const sealed = lift === null ? draft.sealed : draft.sealed.filter((n) => n !== lift);
    if (await writeDraft(db, key, draft.version, { coverage: draft.coverage, texts: draft.texts, sealed, coverageDigest: draft.coverageDigest, busyBy: null })) return;
  }
}
