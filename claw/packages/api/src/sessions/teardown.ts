// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * One implementation of "delete this session", for both endpoints that offer it.
 *
 * There were two, and they disagreed about eight things. The standard route ran
 * nine hand-written steps; the Anthropic-compatible one published an interrupt,
 * dropped queued messages, and soft-deleted the row -- leaving the tombstone,
 * the KV lock, the parked sandbox handle, the event purge, and the soft delete
 * of turns, summaries and events undone, so a session deleted through that
 * endpoint kept its content and could still have work dispatched to it.
 *
 * The root cause is further down and not fixed here: `claw_tasks` and the
 * session tables carry no foreign keys, so nothing cascades and every deletion
 * has to be spelled out. Spelling it out twice is what guarantees the two
 * copies drift. Spelling it out once is the part that can be fixed today.
 *
 * The shape is two halves with one commit between them.
 *
 * {@link commitSessionDeletion} does everything that lives in this database, in
 * a single transaction: the queued messages go, the runs that were still open
 * are cancelled, the conversation is stamped `deleted_at`, the session is
 * hidden, and the work that is left over is written onto the row as
 * `cleanup_state = 'pending'`. Before that commit nothing has happened at all,
 * so any failure is a 503 over an untouched session; after it, the session is
 * gone as far as anybody can see and the deletion is a promise this process has
 * made.
 *
 * {@link runSessionCleanup} keeps that promise, outside the database: the
 * tombstone, the cleanup notification, the parked sandbox handle, the gate
 * locks, the event stream, the objects in S3, and the workspace reference. Every
 * step of it is idempotent and it has two callers -- this request and the
 * sweeper in sessions/cleanup-sweep.ts, each on a time budget of its own --
 * because a store that is unavailable for the length of one request is not a
 * reason to lose a delete. Whatever the request could not finish stays `pending` and the
 * sweeper finishes it.
 *
 * What that buys is the property the old order could not have: the session is
 * never visible and tombstoned at once, and a delete that answered 200 is never
 * a delete that stopped half way. What it costs is that 200 means "accepted and
 * guaranteed" rather than "finished", so a cleanup nothing can finish has to be
 * alerted on rather than noticed in a response -- see the stuck report in
 * sessions/cleanup-sweep.ts.
 *
 * The compute side is deliberately not in the cleanup body. Brain owns it, and
 * it has three ways to reach it that do not involve this process: the
 * `cleanup.*` notification, the `hands.<sid>` handle this parks with
 * `sessionDeleted` on it, and the platform's own idle collection once the
 * keepalive stops. This process has no admin credential for the platform, so a
 * sweeper here could not authenticate a workload delete at all -- see
 * sweepStaleHands in brain/src/sandbox/reaper.ts for the end of that path.
 */

import type { KV } from "nats";
import type { S3Client, ListObjectsV2CommandOutput } from "@aws-sdk/client-s3";
import { ListObjectsV2Command, DeleteObjectCommand } from "@aws-sdk/client-s3";
import {
  GRANT_CALL_TIMEOUT_MS, cleanupSubject, encodeCleanupPayload, parkHandsHandle, type ParkOutcome,
} from "@claw/protocol";
import pino from "pino";

import { db, inTransaction, PENDING_QUARANTINE_TABLE, type Querier } from "../infra/db.js";
import { applyTaskStatusTransition } from "../tasks/db.js";
import { sessionWorkspacePrefix, workspaceOwnerId } from "../workspace/prefix.js";
import { getS3Client, S3_LIST_PAGE_KEYS } from "../infra/s3-client.js";
import { metrics } from "../infra/metrics.js";
import { releaseSessionRefs, workspaceForSession } from "../workspace/store.js";
import { sc, nc, kv, kvTombstones, jsm, EVENT_STREAM } from "../infra/nats.js";
import { rememberSessionDeleted } from "./deleted-cache.js";
import { appGrantSigner } from "../grants/app-grant.js";
import { S3_BUCKET, envInt } from "../config.js";

const logger = pino({ name: "session-teardown" });

/** In-flight DeleteObject calls. Batched delete is unavailable; see below. */
const DELETE_CONCURRENCY = 16;

/**
 * A counting semaphore: at most `limit` calls running, the rest queued in order.
 *
 * What keeps the deletes of one session at {@link DELETE_CONCURRENCY} however many
 * directories of it are being walked at once, since the pool they go through is
 * shared with every request handler (see MAX_SOCKETS in infra/s3-client.ts).
 */
class Gate {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(limit: number) {
    this.free = limit;
  }

  /** `work` is told whether it had to wait for its slot, which is when what it was asked to do may be stale. */
  async run<T>(work: (queued: boolean) => Promise<T>): Promise<T> {
    const queued = this.free === 0;
    if (!queued) this.free -= 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work(queued);
    } finally {
      // A waiting call is handed this slot directly, so the count never shows it free.
      const next = this.waiting.shift();
      if (next) next();
      else this.free += 1;
    }
  }
}

/**
 * The least an S3 call is given to answer when its walk has almost no budget left.
 *
 * Below this a call is cut off before a healthy store could have replied, and the
 * walk would stop with nothing to show for it; above it a call can run past the
 * deadline by this much and no more. See {@link callWithinBudget}.
 */
const MIN_CALL_MS = 1_000;

/**
 * How long the deleting request may spend finishing the job itself.
 *
 * The request runs the cleanup inline because on a healthy cluster it takes
 * milliseconds and finishing it there means the pending queue is empty, which
 * is what makes "anything pending for more than a few minutes is a real fault"
 * a usable alert. It is not the mechanism, though: the sweeper is, and this
 * budget is what keeps the fast path from becoming a slow one. A store that has
 * stopped answering holds each of its own calls for as long as their timeouts
 * allow, and without a budget a delete of a session with six figures of objects
 * would hold the connection for as long as the walk takes.
 *
 * Five seconds because it is well past a healthy pass and well under what a
 * client waits out. Checked between steps, between pages of a listing, and
 * between delete batches inside a page, so the work stops at a boundary it can
 * be resumed from -- every step is idempotent, and the sweeper repeats the ones
 * that were skipped. The one thing it does cancel is an S3 call still waiting
 * when the time comes (see callWithinBudget), because a call that never returns
 * is a boundary that never arrives.
 */
const INLINE_CLEANUP_BUDGET_MS = envInt("SESSION_CLEANUP_INLINE_BUDGET_MS", 5_000, { min: 1 });

/**
 * How long a failed cleanup waits before the sweeper tries it again, and the
 * ceiling that backoff climbs to.
 *
 * Exponential from the tick interval, because the failures this retries are
 * whole-store outages: an S3 endpoint that refused one delete refuses the next
 * one a second later, and the retries of every session deleted that day arrive
 * together. Capped so that a store coming back is noticed within a quarter of
 * an hour rather than after the backoff of however many attempts have piled up.
 */
const CLEANUP_RETRY_BASE_SEC = envInt("SESSION_CLEANUP_RETRY_BASE_SEC", 60, { min: 1 });
/** Exported because the stuck report's threshold is derived from it. */
export const CLEANUP_RETRY_MAX_SEC = envInt("SESSION_CLEANUP_RETRY_MAX_SEC", 900, { min: 1 });

/**
 * Where a session's in-flight workspace snapshots live, which is deliberately
 * not under the session prefix {@link sessionWorkspacePrefix} builds.
 *
 * A run past thirty minutes copies the whole of `/workspace` here every half
 * hour, so that a terminal sync which fails has something to fall back on. It
 * sits outside the session prefix on purpose -- inside it, the restore, the
 * listing and the per-run archive would all rehydrate a snapshot into the
 * workspace it was taken from and upload it again. That is exactly why a delete
 * scoped to the session prefix has to name this one separately: the reason it is
 * invisible to every routine path is the reason it survived deletion, leaving a
 * complete copy of a deleted session's workspace in the bucket for every long
 * run it ever had.
 *
 * Brain builds `checkpoints/<user>/<sid>/<messageId>/` per run, so one level up
 * covers every run of the session -- provided the owner segment is the same one
 * Brain used. Nothing guarantees that: no type relates the two, and no test
 * exercises them together. It does not hold on the A2A path, where the session row
 * is inserted with the literal `"a2a"` as `user_id` while the task payload carries
 * the authenticated caller's id, and Brain builds the prefix from the payload -- so
 * for an authenticated A2A caller Brain writes under their real id and this looks
 * under `checkpoints/a2a/`. The workspace prefix diverges the same way for
 * the same reason; both are the pre-existing A2A ownership question rather than
 * anything this function can settle, and the mismatch is silent, because a delete
 * addressing an empty prefix reports nothing deleted and nothing failed.
 */
export function sessionCheckpointPrefix(ownerId: string, sessionId: string): string {
  return `checkpoints/${workspaceOwnerId(ownerId)}/${sessionId}/`;
}

/**
 * Reject an id that would widen the prefix.
 *
 * The prefix is the entire safety argument for a bulk delete, so an id
 * carrying a slash, or an empty one, has to be refused rather than
 * interpolated: `users//sessions//` is harmless, but it is one edit away from
 * addressing every object of every user, and nothing downstream would notice.
 *
 * An owner id is resolved through {@link workspaceOwnerId} before it gets here,
 * so "empty" no longer describes a session whose `user_id` column is blank --
 * those objects exist, under `default`, and are deleted. What is left to refuse
 * is an id that is absent altogether or shaped like a path.
 */
export function isUsableId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("/");
}

/**
 * Delete every object belonging to a session's workspace.
 *
 * Unlike the sync-time prune, this exempts nothing. The prune spares
 * `.uploads/`, `.zip-cache/`, `.transcripts/` and past-run archives because they
 * outlive the current contents of `/workspace`; they do not outlive the session
 * itself, and leaving them would mean a deleted session still had files in S3 --
 * exactly the compliance hole this closes. Everything under the session prefix
 * goes, which is why a new reserved directory needs nothing added here.
 *
 * Two prefixes, because a session's objects are written under two: the workspace
 * and the in-flight checkpoints that {@link sessionCheckpointPrefix} explains.
 * Anything filed outside both is not covered by this and has to be added here,
 * which is the property worth remembering when a new writer picks a prefix.
 *
 * Throws on an id it will not interpolate. Returning a count would say the same
 * thing an empty prefix says -- nothing deleted, nothing failed -- and the
 * caller would take it for a session that had no files and record the cleanup
 * as finished, leaving every object of a deleted session in the bucket: the
 * compliance hole this exists to close, reached by the one path that reports
 * success while doing nothing.
 *
 * `deadline` is an epoch-millisecond stop time for the walk, which both the
 * inline caller and the sweeper set. Reaching it -- between calls, or during one,
 * which is cut off -- leaves objects behind and says so, rather than reporting a
 * partial walk as a complete one -- the distinction the caller records as "still
 * pending".
 *
 * `walkers` is how many directories of the session are listed at once, one by
 * default. The sweeper raises it: it is the only caller with a budget long enough
 * for the listings to be what it waits on (see {@link deletePrefix}).
 *
 * @returns how many objects were removed, how many refused to go, and whether
 *          both prefixes were walked to the end.
 */
export async function deleteSessionWorkspaceObjects(
  ownerId: string | null,
  sessionId: string,
  deadline?: number,
  opts: { walkers?: number } = {},
): Promise<{ deleted: number; failed: number; complete: boolean }> {
  const owner = workspaceOwnerId(ownerId);
  if (!isUsableId(owner) || !isUsableId(sessionId)) {
    throw new Error(
      `refusing to delete a workspace with an unusable id (owner=${JSON.stringify(owner)}, `
      + `session=${JSON.stringify(sessionId)}): the prefix is the whole safety argument`,
    );
  }
  const s3 = getS3Client();
  const prefixes = [
    sessionWorkspacePrefix(owner, sessionId),
    sessionCheckpointPrefix(owner, sessionId),
  ];

  let deleted = 0;
  let failed = 0;
  let complete = true;
  for (const prefix of prefixes) {
    if (pastDeadline(deadline)) { complete = false; break; }
    const outcome = await deletePrefix(s3, prefix, sessionId, deadline, opts.walkers);
    deleted += outcome.deleted;
    failed += outcome.failed;
    complete &&= outcome.complete;
  }

  logger.info({ sessionId, prefixes, deleted, failed, complete }, "session.workspace_deleted");
  return { deleted, failed, complete };
}

/** Whether a caller's stop time, if it set one, has passed. */
function pastDeadline(deadline?: number): boolean {
  return deadline !== undefined && Date.now() >= deadline;
}

/** An S3 call the walk gave up on because its stop time came, not because the store failed it. */
class BudgetReached extends Error {
  constructor() {
    super("the cleanup budget ran out during an S3 call");
    this.name = "BudgetReached";
  }
}

/**
 * Make one S3 call, cut off when the walk's stop time comes.
 *
 * The deadline is checked between calls, which bounds a walk of fast calls and
 * says nothing about one that does not return. A call has its own timeouts, but
 * they are the client's -- thirty seconds, and the SDK tries a failed call three
 * times -- so a single listing that hangs could hold a pass for ninety seconds
 * against a budget of thirty, with the sweeper tick and the lease reapers behind
 * it waiting. Aborting the call with a signal bounds it, retries included: the
 * SDK stops retrying an aborted request.
 *
 * A call cut off this way reaches the caller as {@link BudgetReached}, which is
 * the budget and not a failure: nothing is known to have gone wrong, so the walk
 * reports itself incomplete and the next pass resumes it. A call given no
 * deadline is not bounded here, as before.
 */
async function callWithinBudget<T>(
  deadline: number | undefined,
  send: (options?: { abortSignal: AbortSignal }) => Promise<T>,
): Promise<T> {
  if (deadline === undefined) return send();
  const abortSignal = AbortSignal.timeout(Math.max(MIN_CALL_MS, deadline - Date.now()));
  try {
    return await send({ abortSignal });
  } catch (err) {
    if (abortSignal.aborted) throw new BudgetReached();
    throw err;
  }
}

/** Order two keys the way S3 does, by their UTF-8 bytes, which a JS string comparison does not. */
function compareKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/**
 * Where the next page of a truncated listing starts, as a `StartAfter` key.
 *
 * After the last entry of the page, which is an object key or a common prefix --
 * whichever sorts later, since S3 returns the two kinds in separate lists.
 *
 * A key is itself the answer. A common prefix `p/` is not quite one, because
 * what starting after `p/` does depends on the store. S3 leaves a common prefix
 * out of a result when it is not greater than `StartAfter`, so `p/` and
 * everything rolled up into it are skipped. A store that filters the keys by
 * `StartAfter` first and rolls up what is left lists the keys under `p/` again,
 * summarised as `p/`, and a walk that had left any of them behind -- an object
 * that refused to go -- would be handed the directory again. `p/` followed by
 * the largest code point there is is the first position past everything under
 * `p/` on both: a key under `p/` would need that character in its name to sort
 * after it, and a sibling like `p0`, which sorts just past the directory, still
 * follows it and is listed. (`p0` itself is no answer, because `StartAfter` is
 * exclusive and that would skip an object of that name.)
 * A listing that still does not move on is refused by {@link deletePrefix}.
 */
function resumeAfter(page: ListObjectsV2CommandOutput): string | undefined {
  const keys = (page.Contents ?? []).map((obj) => obj.Key).filter((k): k is string => !!k);
  const prefixes = (page.CommonPrefixes ?? []).map((c) => c.Prefix).filter((p): p is string => !!p);
  const lastKey = keys.length ? keys.reduce((a, b) => (compareKeys(a, b) >= 0 ? a : b)) : undefined;
  const lastPrefix = prefixes.length ? prefixes.reduce((a, b) => (compareKeys(a, b) >= 0 ? a : b)) : undefined;
  if (lastPrefix !== undefined && (lastKey === undefined || compareKeys(lastPrefix, lastKey) > 0)) {
    return `${lastPrefix}\u{10FFFF}`;
  }
  return lastKey;
}

/**
 * Delete everything under one prefix, a directory at a time.
 *
 * Walked with a delimiter, depth first, rather than as one flat listing. The
 * reason is the store's and not the API's: MinIO answers a listing out of a
 * metadata cache it fills by walking the drives, and the first page of a
 * recursive listing waits for that cache's first block -- thousands of entries,
 * so for any workspace smaller than that the whole subtree is read before a
 * single key comes back, whatever `MaxKeys` asked for. Measured on production
 * for a deleted session that never finished deleting: 4,470 objects in 978
 * directories, a first hundred-key page of 161 s against a thirty-second
 * request timeout, so every attempt failed on its first listing having deleted
 * nothing, and failed the same way on every retry. A listing with a delimiter
 * reads one directory; the same prefix walked that way took 979 listings, the
 * slowest 7.5 s. What bounds a request is then the widest directory and not the
 * whole workspace, which is a bound a session can only exceed by putting
 * thousands of files side by side.
 *
 * Each page's keys are deleted, and the subdirectories that page named are
 * walked, before the next page of the same directory is asked for. Holding a
 * directory's subdirectories until all of its pages were listed would let a
 * pass spend its whole budget listing a level that holds only directories and
 * stop having deleted nothing -- which the cleanup records as no progress and
 * backs off, the stuck row again by another route. Walked this way, a pass
 * reaches a file after one listing per level, and one cut short by the
 * deadline has removed whole subtrees, so the next pass -- which lists from the
 * top again -- finds less than this one did. MinIO drops a directory once its
 * last object goes, so emptied subtrees are not even listed again. Safe to
 * interleave for the same reason a flat walk was: the next page starts after the
 * last entry returned, so deleting entries already listed does not disturb it.
 *
 * A page is followed with `StartAfter` and not with the continuation token the
 * store hands back. Measured on production, a directory of a few hundred objects
 * listed fine until its third page, and then the request with the token never
 * answered -- thirty seconds, three times over, for a session whose objects were
 * otherwise all deletable -- while the same directory listed page by page with
 * `StartAfter`, each a fresh listing, took about three seconds a page, twelve
 * pages running. So that is what is asked. The cost is that a page ending on a
 * directory has to say where "after" is, which {@link resumeAfter} does, and that
 * a listing which fails to advance is refused here, because the token that would
 * have ended it is no longer in the loop.
 *
 * Each call carries the walk's deadline as an abort signal ({@link callWithinBudget}),
 * so one that hangs cannot outlast it; a listing cut off that way is the budget,
 * and the walk stops as complete-false like any other stop at the deadline.
 *
 * Every directory followed is a common prefix the store returned for a listing
 * under `prefix`, so it extends `prefix`; one that does not, or that does not
 * grow, is refused rather than followed. The prefix is the whole safety argument
 * for this delete, and it is checked here rather than trusted.
 *
 * `walkers` listings are in flight at once. A walk is a chain of small listings
 * -- a directory is one request, a few hundred milliseconds, and the sessions
 * that were left pending after a retention batch have a few thousand directories
 * of one or two objects each -- so a walk with one listing in flight spends its
 * whole budget waiting: 400 to 800 objects a pass, however fast the deletes. The
 * store, measured read-only on production, kept the mean of such a listing at 135
 * to 148 milliseconds with four, eight and sixteen in flight, and served 25, 54
 * and 69 of them a second. The work is a stack of listings, each one a directory or what is left of one, and
 * a walker takes the top: with one walker that is the depth-first walk above,
 * page by page, and with more they take what the others have named. A directory
 * is still paged by one listing at a time, because each page starts where the
 * last one ended, so a single wide directory does not go faster; what overlaps
 * is its next page with the deletes of this one, and with every other directory.
 * The deletes of the whole walk share {@link DELETE_CONCURRENCY} slots, so the
 * number of walkers is the number of listings in flight and not of deletes.
 *
 * Stopping is the same at any number of walkers. The deadline is checked before
 * each listing, and it, a delete that was cut off and a call aborted at it all
 * end the walk with what is left on the stack; a listing that fails ends it too,
 * and is raised once every walker has settled.
 */
async function deletePrefix(
  s3: S3Client,
  prefix: string,
  sessionId: string,
  deadline?: number,
  walkers = 1,
): Promise<{ deleted: number; failed: number; complete: boolean }> {
  let deleted = 0;
  let failed = 0;
  /** What is left to list: a directory from its first page, or from where its last listed page ended. */
  interface Listing { dir: string; after?: string }
  // Last in, first out, so that what a page names is listed before the rest of the
  // directory it came from: the walk descends before it widens.
  const stack: Listing[] = [{ dir: prefix }];
  const deletes = new Gate(DELETE_CONCURRENCY);
  let active = 0;
  let cutOff = false;
  let stopped = false;
  let failure: { error: unknown } | undefined;
  let idle: Array<() => void> = [];
  const wake = (): void => {
    const waiting = idle;
    idle = [];
    for (const resume of waiting) resume();
  };

  /** One listing and what it leads to: the next page and the subdirectories go on the stack, the keys go. */
  const walkOne = async (listing: Listing): Promise<void> => {
    let page: ListObjectsV2CommandOutput;
    try {
      page = await callWithinBudget(deadline, (options) => s3.send(
        new ListObjectsV2Command({
          Bucket: S3_BUCKET,
          Prefix: listing.dir,
          Delimiter: "/",
          StartAfter: listing.after,
          MaxKeys: S3_LIST_PAGE_KEYS,
        }),
        options,
      ));
    } catch (err) {
      if (err instanceof BudgetReached) {
        cutOff = true;
        return;
      }
      throw err;
    }
    if (page.IsTruncated) {
      const resume = resumeAfter(page);
      if (resume === undefined || (listing.after !== undefined && compareKeys(resume, listing.after) <= 0)) {
        throw new Error(
          `a listing of ${listing.dir} says there is more and does not move past `
          + `${JSON.stringify(listing.after ?? listing.dir)}; refusing to ask for the same page again`,
        );
      }
      stack.push({ dir: listing.dir, after: resume });
    }
    // Pushed after the rest of this directory, and in reverse, so that the first
    // subdirectory is the next to be listed, as it was when one walker did it all.
    const below = (page.CommonPrefixes ?? [])
      .map((common) => common.Prefix)
      .filter((sub): sub is string => !!sub && sub.startsWith(listing.dir) && sub.length > listing.dir.length);
    for (let i = below.length - 1; i >= 0; i--) stack.push({ dir: below[i] });
    // Before the keys are deleted, so that a walker with nothing to do lists the
    // next page, or a subdirectory, while this one deletes.
    wake();
    const keys = (page.Contents ?? [])
      .map((obj) => obj.Key)
      .filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
    const outcome = await deleteObjects(s3, keys, sessionId, deadline, deletes);
    deleted += outcome.deleted;
    failed += outcome.failed;
    if (!outcome.complete) cutOff = true;
  };

  const walker = async (): Promise<void> => {
    for (;;) {
      if (stopped) return;
      const listing = stack.pop();
      if (listing === undefined) {
        // Nothing to list now, but a listing in flight may name more.
        if (active === 0) return;
        await new Promise<void>((resolve) => idle.push(resolve));
        continue;
      }
      if (pastDeadline(deadline)) {
        stack.push(listing);
        cutOff = true;
        stopped = true;
        wake();
        return;
      }
      active += 1;
      try {
        await walkOne(listing);
      } catch (error) {
        failure ??= { error };
        stopped = true;
      } finally {
        active -= 1;
        if (cutOff) stopped = true;
        wake();
      }
    }
  };

  // Every walker is waited for, including after one has failed: this returns only
  // once nothing it started is still deleting, so a failed walk is not still
  // running behind the error that reports it.
  await Promise.all(Array.from({ length: Math.max(1, Math.floor(walkers)) }, walker));
  if (failure) throw failure.error;
  return { deleted, failed, complete: !cutOff && stack.length === 0 };
}

/**
 * Delete a set of keys, a few at a time, reporting rather than throwing.
 *
 * One object per call. MinIO requires a Content-MD5 header on the batch
 * endpoint that aws-sdk v3 does not attach, so DeleteObjects fails every time
 * with "Missing required header for this request: Content-Md5".
 */
async function deleteObjects(
  s3: S3Client,
  keys: string[],
  sessionId: string,
  deadline: number | undefined,
  gate: Gate,
): Promise<{ deleted: number; failed: number; complete: boolean }> {
  let deleted = 0;
  let failed = 0;
  for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
    if (pastDeadline(deadline)) return { deleted, failed, complete: false };
    const batch = keys.slice(i, i + DELETE_CONCURRENCY);
    const results = await Promise.allSettled(
      // Through the gate, which is shared by every walker of the session: sixteen
      // at once is the limit of the session and not of each directory. A delete
      // that waited for its slot until after the deadline is not started, and is
      // the budget running out, as one cut off in the air is.
      batch.map((Key) => gate.run((queued) => {
        if (queued && pastDeadline(deadline)) throw new BudgetReached();
        return callWithinBudget(deadline, (options) => s3.send(
          new DeleteObjectCommand({ Bucket: S3_BUCKET, Key }),
          options,
        ));
      })),
    );
    let cutOff = false;
    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      if (result.status === "fulfilled") {
        deleted++;
      } else if (result.reason instanceof BudgetReached) {
        // Not known to have failed, and not known to have gone: the call was cut
        // off at the deadline, so the key is left for the next pass to list.
        cutOff = true;
      } else {
        failed++;
        logger.warn(
          { sessionId, key: batch[j], err: errorText(result.reason) },
          "session.workspace_delete_object_failed",
        );
      }
    }
    if (cutOff) return { deleted, failed, complete: false };
  }
  return { deleted, failed, complete: true };
}

/**
 * The delete was not confirmed.
 *
 * The only failure a caller of this module can act on, and the only one it
 * raises: the transaction either commits or does not, so there is no
 * half-deleted session to describe. Almost always nothing was touched at all --
 * the session is still there with every row it had, and the same request run
 * again is what finishes the job once the database is back. A `COMMIT` that
 * failed after the server had written it is the exception, and there the session
 * is already deleted, with `cleanup_state` committed beside it so the sweeper
 * finishes the rest; the retry then answers 404, which is the right answer.
 *
 * Either way the caller's move is the same, which is why this is one exception
 * and a 503 -- where the plain error a route cannot recognise would be a 500
 * telling the caller to stop.
 *
 * Everything after the commit is retried by the sweeper instead of raised,
 * because by then the answer to the client is already 200 and the retry is not
 * theirs to make.
 */
export class TeardownRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeardownRefused";
  }
}

/** Whatever a rejected promise carried, as something safe to log. */
function errorText(reason: unknown): string {
  return (reason as Error | undefined)?.message ?? String(reason);
}

/** What came of trying to mark a session deleted in both buckets. */
export type TombstoneOutcome = "written" | "legacy_missing" | "failed";

/**
 * Mark a session deleted, in both places that answer the question.
 *
 * The durable bucket is the one that outlives every window a message can come
 * back from; the registry copy is what a Brain replica from before that bucket
 * existed still reads, and during a rolling upgrade both kinds are running. The
 * registry copy expires on its own five-minute TTL and needs no cleanup.
 *
 * First in the cleanup body, because it is the step whose absence is unsafe
 * rather than untidy. A message accepted before the delete can come back for as
 * long as its stream retains it -- a task for the length of the redelivery
 * budget, an event for the event stream's retention, which is a day by default
 * and whatever an operator widened it to on a cluster that keeps history for an
 * audit window -- and with nothing to check against, Brain dispatches it into a
 * session that is gone, or the event consumer writes conversation content back
 * under it. The transaction that precedes the cleanup has already dropped the
 * queue and cancelled the open runs, so what this closes is the window for
 * deliveries that were already in flight.
 *
 * The registry copy is not required. Five minutes against a redelivery window
 * measured in hours makes it a bridge for replicas mid-upgrade rather than
 * protection, and losing it is worth a line, not a retry of the whole body.
 *
 * It is also written second, and only if the first one landed. Issued together,
 * the registry copy survives the durable write failing -- and Brain treats
 * either mark as the session being gone, so the cleanup would look partly done
 * while the mark that actually outlives a redelivery is missing.
 */
export async function writeSessionTombstones(
  durableKv: KV,
  legacyKv: KV,
  sessionId: string,
): Promise<TombstoneOutcome> {
  try {
    await durableKv.put(`deleted.${sessionId}`, sc.encode("1"));
  } catch (err) {
    logger.error(
      { sessionId, err: errorText(err) },
      "session.tombstone_write_failed (a message already in flight would be dispatched "
      + "into this deleted session until the cleanup is retried)",
    );
    return "failed";
  }
  // This replica's event consumer would otherwise keep a live answer for up to
  // ten seconds and admit the trailing exec_complete the cleanup notification
  // is about to provoke. Other replicas hear that notification; this one has
  // to remember here, because the write landed before the publish.
  rememberSessionDeleted(sessionId);
  try {
    await legacyKv.put(`deleted.${sessionId}`, sc.encode("1"));
  } catch (err) {
    logger.warn(
      { sessionId, err: errorText(err) },
      "session.tombstone_legacy_copy_failed",
    );
    return "legacy_missing";
  }
  return "written";
}

/**
 * Tell the fleet to stop this session and let go of what it is holding.
 *
 * One message, deliberately: it carries both "stop the running task" and
 * "destroy the resources". Two core-NATS publishes would make "only one
 * arrived" reachable -- either the task keeps running against destroyed
 * resources, or the resources leak while the task stops.
 *
 * This is also where the Anthropic route used to differ: it published a bare
 * interrupt, which stops the task and leaks everything attached to it.
 *
 * @returns whether the notification went out.
 */
function notifyCleanup(sessionId: string, platformKey: string): boolean {
  try {
    nc.publish(cleanupSubject(sessionId), sc.encode(encodeCleanupPayload({ platformKey })));
    return true;
  } catch {
    return false;
  }
}

/**
 * The gate keys a session's runs can be holding a lock under.
 *
 * Both of them, because which one a run took is not this process's decision to
 * know: the gate keys on the workspace now, `RUN_GATE_KEY=session` is still a
 * supported deployment, and a message from an API too old to bind workspaces
 * falls back to the session key -- during a rollout the two coexist. Brain's
 * workspace reaper reads the same union for the same reason.
 *
 * The workspace key comes first because on a default deployment it is the only
 * one that exists. Deleting `lock.<sid>` alone therefore deleted nothing at
 * all, and the lock the interrupted run really holds was left for the registry
 * TTL to clear -- during which everything that reads a lock as "a run is alive
 * here" believes it, including the reaper that would otherwise reclaim the
 * directory of the session just deleted.
 */
export function sessionGateLockKeys(sessionId: string, workspaceId?: string): string[] {
  const keys = workspaceId ? [`lock.ws.${workspaceId}`] : [];
  keys.push(`lock.${sessionId}`);
  return keys;
}

/**
 * Drop the gate locks, so nothing waits behind a session that is gone.
 *
 * The workspace is looked up with released references included, because the
 * question here is where this session's files are rather than what it is still
 * using. Two ways the narrow lookup misses it: an idle sweep can have released
 * the session's reference while a run of its own holds one and a lock to go with
 * it, and every retry of this cleanup arrives after an earlier attempt released
 * the references itself -- so the sweeper, which is the caller that exists for
 * the locks nobody else will drop, is exactly the one the narrow lookup would
 * fail. On the request's own path the references are still live at this point,
 * the release being three steps later.
 *
 * A lookup that fails is reported as a failure rather than as a session that
 * never had a workspace. The two are the same absent row from here, and the
 * difference is whether the key that matters was addressed at all.
 *
 * @returns whether every lock this session could hold was accounted for.
 */
async function deleteGateLocks(sessionId: string): Promise<boolean> {
  const ws = await workspaceForSession(sessionId, { includeReleased: true })
    .catch(() => "unreadable" as const);
  const workspaceId = ws === "unreadable" ? undefined : ws?.workspace_id;
  let complete = ws !== "unreadable";
  for (const key of sessionGateLockKeys(sessionId, workspaceId)) {
    await kv.delete(key).catch(() => { complete = false; });
  }
  return complete;
}

/**
 * Revoke the sandbox grants of the session's hosted application runs.
 *
 * A grant is what the application creates its own sandboxes with -- GPU ones,
 * typically -- and revoking it is what reclaims them: Agent Sandbox marks the
 * grant revoked (its keys fail at once) and deletes every sandbox made under it.
 * Brain revokes it too, as a step of finishing the run, but that step used to
 * wait for the application's SIGTERM grace, fifteen minutes by default, during
 * which a deleted session held its GPUs. Nothing about a deleted session needs
 * those sandboxes, so the grant goes here, with the rest of the session.
 *
 * The row is stamped first, so a Brain still running the application does not
 * extend or re-sign a grant that is being revoked; a revoke that then fails
 * leaves the step unfinished and the sweeper repeats it. Repeating is safe: the
 * service answers a revoked or unknown grant with success. A run already `ended`
 * had its grant revoked by the Brain that ended it, and is not asked about again.
 *
 * Without a signing key this process cannot reach the grant service, and there is
 * then nothing here to do: the Brain's finishing step is the only revoke.
 *
 * @returns whether every grant was confirmed revoked.
 */
export async function revokeSessionAppGrants(sessionId: string, deadline?: number): Promise<boolean> {
  const signer = teardownGrantSigner.current();
  if (!signer) return true;
  const rows = (await db.query(
    `UPDATE claw_app_runs SET grant_revoked_at = COALESCE(grant_revoked_at, NOW()), updated_at = NOW()
      WHERE session_id = $1 AND grant_id IS NOT NULL AND state <> 'ended'
      RETURNING task_id, grant_id`,
    [sessionId],
  )).rows as Array<{ task_id: string; grant_id: string }>;
  if (rows.length === 0) return true;
  // All at once, under one bound: the caller's budget, and never below a second.
  // A revoke cut short has still marked the grant revoked on the service, whose
  // reaper finishes reclaiming its sandboxes; the retry only confirms it.
  const timeoutMs = deadline === undefined
    ? GRANT_CALL_TIMEOUT_MS
    : Math.max(1_000, Math.min(GRANT_CALL_TIMEOUT_MS, deadline - Date.now()));
  const signal = AbortSignal.timeout(timeoutMs);
  const results = await Promise.allSettled(rows.map((row) => signer.revoke(row.grant_id, signal)));
  let complete = true;
  results.forEach((result, i) => {
    const { task_id: taskId, grant_id: grantId } = rows[i]!;
    if (result.status === "fulfilled") {
      logger.info({ sessionId, taskId, grantId }, "session.app_grant_revoked");
      return;
    }
    complete = false;
    logger.warn({ sessionId, taskId, grantId, err: errorText(result.reason) }, "session.app_grant_revoke_failed");
  });
  return complete;
}

/** Where the cleanup gets its grant client; a seam so a test can stand in for the service. */
export const teardownGrantSigner = {
  current: (): Pick<NonNullable<ReturnType<typeof appGrantSigner>>, "revoke"> | null => appGrantSigner(),
};

/**
 * The steps of the cleanup that leave this process, in one object.
 *
 * A seam, because the order is the part that was wrong and the part no test
 * could see: the tombstone had its own unit test, passed it, and was still
 * written after the sandbox had been destroyed. Reading the function is not
 * enough to keep that from coming back -- a step added in the wrong place
 * looks exactly like a step added in the right one.
 *
 * The KV, S3 and workspace-bookkeeping calls are here for a second reason.
 * Every one of them reaches something a unit test has no copy of, so without a
 * seam the cleanup cannot be run at all -- and whether it ran to the end is what
 * decides between a session whose deletion is finished and one the sweeper has
 * to come back for.
 */
export const teardownPorts = {
  writeTombstones: (sessionId: string): Promise<TombstoneOutcome> =>
    writeSessionTombstones(kvTombstones, kv, sessionId),
  notifyCleanup,
  purgeSessionEvents: async (sessionId: string): Promise<void> => {
    await jsm.streams.purge(EVENT_STREAM, { filter: `events.${sessionId}` } as never);
  },
  deleteGateLocks,
  revokeAppGrants: revokeSessionAppGrants,
  deleteWorkspaceObjects: deleteSessionWorkspaceObjects,
  releaseWorkspaceRefs: releaseSessionRefs,
  parkHands: (sessionId: string): Promise<ParkOutcome> =>
    parkHandsForIdleReclaim(kv, sessionId),
};

export interface TeardownInput {
  sessionId: string;
  /**
   * The row's `user_id`, which owns the files -- not the caller's id. Nullable
   * because it is the column: both routes hand it over as they read it, and
   * {@link workspaceOwnerId} resolves a blank or absent one to the segment the
   * writers filed the objects under.
   */
  ownerId: string | null;
  /**
   * The caller's SaFE key, when there is a caller.
   *
   * It rides on the cleanup notification so a Brain replica that has no
   * `hands.<sid>` entry of its own can still authenticate the workload delete.
   * Absent when the sweeper is the caller, which is why Brain reads the key from
   * the parked handle as well -- see readSessionPlatformKey there.
   */
  platformKey?: string;
}

/**
 * Everything the deletion does inside this database, as one transaction.
 *
 * These four writes used to be four statements among nine other steps, each
 * deciding for itself whether its failure blocked the delete. They belong to one
 * store and they answer one question -- is this session gone? -- so a partial
 * result is not a state anybody has a use for. Together they are also the
 * commitment: past the commit the session is gone to every reader, and the work
 * left outside this database is recorded on the row rather than left to whether
 * this request survives.
 *
 * The order inside the transaction does not matter, because nothing observes it.
 * What each write is for does:
 *
 *   - the queued messages have no soft delete and no sweeper of their own, and
 *     each row carries the body of a message with the env and key snapshot it
 *     was queued with;
 *   - the open runs are cancelled because nothing else will close them. Their
 *     `exec_complete` will not arrive -- Brain drops the task on the tombstone
 *     -- and the deadline backstop skips chat rows, so they used to sit at
 *     `preparing` for ever. Cancelled rather than failed: the run did not go
 *     wrong, it was taken away;
 *   - `deleted_at` on the three content tables is the only gate on a deleted
 *     session's conversation, since the context builder filters the history on
 *     `claw_conversation_turns.deleted_at`;
 *   - the session row is what makes it invisible, and carries the work item.
 *
 * `COALESCE` on `deleted_at` rather than a `deleted_at IS NULL` guard, so that a
 * second commit over a session already deleted rebuilds the work item without
 * moving the delete's timestamp -- which is what every retention window is
 * measured from. Both routes filter on `deleted_at IS NULL` and answer 404 before
 * they reach this, so the second commit is not a path anything takes today; the
 * guard is here because the timestamp is not this statement's to move, and a
 * caller that does not look first should not be able to move it.
 *
 * The work item is due one inline budget from now rather than immediately, which
 * is how the caller about to run the cleanup itself and the sweeper stay out of
 * each other's way. Due now, a tick landing in the next few milliseconds would
 * take the same session and run the same seven steps beside the request -- safe,
 * every one of them being idempotent, but it walks the same S3 prefixes twice and
 * lets the loser record an error against a cleanup the winner had finished. By
 * the time this is due the inline attempt has either finished, in which case the
 * row is `done` and no longer selected, or written a schedule of its own.
 *
 * `onlyIf` is for a caller that chose the session from a scan rather than
 * from a request -- the retention pass in sessions/retention.ts. It is asked
 * after the session row is locked, inside the same transaction, so what it
 * checks of that row cannot change between its answer and the commit: a run of
 * the session cannot start and it cannot be unarchived, both of which write
 * that row. Rows of other sessions it reads (a team member's) it locks itself. When it
 * answers false nothing is written and this returns false.
 *
 * Every deletion -- a user's own or retention's -- takes
 * {@link ARCHIVED_DELETION_LOCK_ID} first, for its transaction: retention's daily
 * limit counts every archived session deleted in the last 24 hours (nothing on
 * the row says who deleted it), and asks that count again under this lock, in
 * `onlyIf`, so a user's delete committed while retention was deciding is in it.
 * Every deletion and not only an archived one, because a session can be
 * archived between a check and the deletion that follows it. The hold is one
 * short transaction.
 * Taken before the session row, by every holder, so the two cannot wait on each
 * other in the opposite order.
 *
 * @returns true when the deletion committed, false when `onlyIf` declined it.
 * @throws {TeardownRefused} when the transaction did not commit, in which case
 *         the session and every row it has are exactly as they were.
 */
/**
 * Serialises session deletions, for retention's daily count of archived ones; see
 * {@link commitSessionDeletion}. Shares one namespace with every advisory lock in
 * this database (`LEADER_LOCK_IDS`, `SCHEMA_MIGRATION_LOCK_ID`).
 */
export const ARCHIVED_DELETION_LOCK_ID = 8_264_179_233_105;

export async function commitSessionDeletion(
  sessionId: string,
  opts: { onlyIf?: (query: Querier) => Promise<boolean> } = {},
): Promise<boolean> {
  let queueExits: Array<{
    prior_status: string;
    origin: string | null;
    dispatch: string | null;
    queued_since: string | null;
  }>;
  try {
    queueExits = await inTransaction(async (query: Querier) => {
      await query("SELECT pg_advisory_xact_lock($1)", [ARCHIVED_DELETION_LOCK_ID]);
      // Before anything is written, so that what it checks -- the queue among
      // it -- is still there to be seen. Under the session lock, taken here
      // first for that reason; the lock taken again below is then a no-op.
      if (opts.onlyIf) {
        await query("SELECT 1 FROM claw_sessions WHERE session_id = $1 FOR UPDATE", [sessionId]);
        if (!(await opts.onlyIf(query))) throw DECLINED;
      }
      await query("DELETE FROM claw_pending_messages WHERE session_id = $1", [sessionId]);
      // And what was quarantined out of that queue, which holds the same text.
      await query(`DELETE FROM ${PENDING_QUARANTINE_TABLE} WHERE session_id = $1`, [sessionId]);
      // The prior state, locked before the transition writes over it. The
      // doorbell queue-exit metric below is taken from what these rows were,
      // and an UPDATE's RETURNING can only answer with what they became.
      // `FOR UPDATE` is what makes the two statements one decision: the rows
      // the transition then matches are exactly these, held for the
      // transaction.
      // The session lock, in a statement of its own.
      //
      // It was a CTE at first, on the argument that `live`'s scalar dependency
      // forces the session to be locked before any task it returns. True, and
      // not enough: when the task scan returns nothing the planner never
      // executes the CTE's LockRows at all -- Postgres reports it as `never
      // executed` -- so a deletion whose tasks are all invisible took no
      // session lock, and the UPDATE that follows then locked a task that had
      // committed in the meantime while holding nothing. Restore, holding the
      // session and waiting for that task, closed the cycle; 40P01 was
      // reproduced from exactly that.
      //
      // A separate statement cannot be optimised away, which is the whole
      // point: the order has to hold when there is nothing to find.
      await query(
        `SELECT 1 FROM claw_sessions WHERE session_id = $1 FOR UPDATE`,
        [sessionId],
      );
      const cancelled = await query(
        `SELECT status AS prior_status, origin,
                metadata->>'dispatch' AS dispatch,
                metadata->>'queued_since' AS queued_since
           FROM claw_tasks
          WHERE session_id = $1
            AND status IN ('waiting_deps','waiting_external','queued','preparing','running','cancelling')
          FOR UPDATE`,
        [sessionId],
      );
      // Through the shared transition rather than its own UPDATE, so a run
      // cancelled by a delete accrues its queued time and stamps its run-time
      // epoch like every other ending does.
      await applyTaskStatusTransition("cancelled", {
        extra: {
          failure_reason: "session_deleted",
          error_message: "the session this run belonged to was deleted",
        },
        where: "session_id = $1 AND status IN "
          + "('waiting_deps','waiting_external','queued','preparing','running','cancelling')",
        params: [sessionId],
        query,
      });
      for (const table of CONTENT_TABLES) {
        await query(
          `UPDATE ${table} SET deleted_at = NOW() WHERE session_id = $1 AND deleted_at IS NULL`,
          [sessionId],
        );
      }
      // A quarantined event's copy is raw conversation content with no deleted_at of its own: it goes with the session.
      await query("DELETE FROM claw_event_quarantine WHERE session_id = $1", [sessionId]);
      await query(
        `UPDATE claw_sessions
            SET deleted_at = COALESCE(deleted_at, NOW()),
                -- The gate, made honest on the way out. A value of running
                -- means a turn is executing, and the statement above has just
                -- cancelled every non-terminal run this session had, so by this
                -- line none is. Left alone it stays that way forever:
                -- reapStuckSessions deliberately skips deleted rows (there is no
                -- gate left to open), so nothing else ever corrects it. Harmless
                -- to dispatch, which cannot reach a deleted session at all --
                -- and misleading to everything else, which is how 130 rows on
                -- this deployment came to read running with nothing running.
                --
                -- CASE rather than a plain assignment: failed and interrupted
                -- say how the conversation ended, and that is worth keeping.
                -- Only the claim that something is still going is false here.
                agent_status = CASE WHEN agent_status = 'running'
                                    THEN 'idle' ELSE agent_status END,
                agent_gate_message_id = NULL,
                updated_at = NOW(),
                cleanup_state = 'pending',
                cleanup_attempts = 0,
                cleanup_next_at = NOW() + ($2::int * INTERVAL '1 millisecond'),
                cleanup_error = NULL
          WHERE session_id = $1`,
        [sessionId, INLINE_CLEANUP_BUDGET_MS],
      );
      return cancelled.rows as typeof queueExits;
    });
  } catch (err) {
    if (err === DECLINED) return false;
    throw new TeardownRefused(
      `session ${sessionId} was not confirmed deleted: the transaction that hides it `
      + `and drops its rows did not commit (${errorText(err)}). Retry the delete -- `
      + "either nothing has been changed and the retry does the work, or the commit "
      + "landed and the retry says so with a 404.",
    );
  }
  for (const row of queueExits) {
    if (row.prior_status === "queued" && row.origin === "chat" && row.dispatch === "doorbell") {
      metrics.observeQueueExit("chat", row.queued_since, "cancelled");
    }
  }
  return true;
}

/** Thrown inside the transaction to roll it back when `onlyIf` declines. */
const DECLINED = Symbol("session deletion declined by its precondition");

/** The tables whose rows a deleted session hides behind `deleted_at`. */
const CONTENT_TABLES = [
  "claw_session_summaries",
  "claw_conversation_turns",
  "claw_session_events",
] as const;

/**
 * What a cleanup reports when it ran out of time rather than went wrong.
 *
 * Kept apart from the step labels because the two ask for opposite things from
 * the schedule: a store that refused should be tried again slowly, and a walk
 * that was making progress when the clock stopped should be tried again at once.
 * Which is why it is only reported when there was progress -- see
 * {@link NO_PROGRESS} for the other half, and {@link recordCleanupOutcome} for
 * what the schedule does with each.
 */
export const BUDGET_EXHAUSTED = "budget";

/**
 * What a cleanup reports when the clock ran out before it had deleted anything.
 *
 * Told apart from {@link BUDGET_EXHAUSTED} because only one of the two is a
 * cleanup worth coming straight back to. A pass that reached the files and
 * then hit its deadline *having deleted something* is long, and re-running it
 * at once continues it. Reaching the files step is not the same as progress:
 * listing two empty prefixes and stopping before the second one, or listing a
 * page and then running out of time before any DeleteObject, deleted nothing,
 * and treating that as the budget hides it from the stuck report (which
 * requires an attempt) and parks the row at the tail of the due set. That
 * pass is recorded as a failure: it takes the backoff, it counts as an
 * attempt, and counting is what puts it in the stuck report.
 */
export const NO_PROGRESS = "no_progress";

/**
 * How a step ended: finished, out of time with work behind it, or neither.
 *
 * `"budget"` is only for a step that stopped at a boundary of its own having
 * got somewhere, with work left and nothing failed -- the S3 walk is the only
 * one long enough to need it.
 */
type StepOutcome = boolean | typeof BUDGET_EXHAUSTED | typeof NO_PROGRESS;

/** One thing the cleanup has to make true, and what to call it when it does not. */
interface CleanupStep {
  label: string;
  run: () => Promise<StepOutcome>;
  /** The event this step logged under before, where retiring one would retire an alert. */
  event?: string;
  /**
   * Stop the rest of this pass when this step does not finish.
   *
   * The default is to keep going: each later step is independently worth doing
   * and a store that is down should not hold the others. The tombstone is the
   * exception -- it is what later events and tasks are checked against, and
   * destroying the sandbox or the files while that mark is missing is the
   * race the step exists to close. A later pass retries from the top.
   */
  haltOnFailure?: boolean;
}

/**
 * Say that a step did not finish, however it failed to.
 *
 * One line for both, because from here they are the same outcome and the
 * difference is already in the record: a step that returned false has logged
 * whatever it knows at the site that knows it, and one that threw carries the
 * error. Naming them apart would only mean an operator had two events to
 * subscribe to for one condition -- and the step that has an event of its own
 * keeps it on both paths, which is the point of carrying it.
 */
function reportUnfinished(step: CleanupStep, sessionId: string, err?: unknown): void {
  logger.warn({ err, sessionId, step: step.label }, step.event ?? "session.cleanup_step_unfinished");
}

/**
 * The cleanup, in order, as the list of things that have to end up true.
 *
 * A list rather than a sequence of statements because the order is the part
 * that was wrong before and the part no test could see, and because both
 * callers -- the request and the sweeper -- have to run exactly the same one.
 *
 * Each step is idempotent, which is what lets a partial run be repeated rather
 * than reconciled: a tombstone written twice is the same tombstone, a lock
 * deleted twice is the same absence, and a prefix already emptied lists nothing.
 */
function cleanupSteps(
  input: TeardownInput,
  deadline?: number,
  tally: { objects: number } = { objects: 0 },
  walkers?: number,
): CleanupStep[] {
  const { sessionId, ownerId, platformKey } = input;
  return [
    // First, and the only step whose absence is unsafe rather than untidy: it is
    // what a redelivered task or event is checked against. See
    // writeSessionTombstones. A lost legacy copy is not counted -- it expires in
    // five minutes anyway, and a bucket that has gone for good would otherwise
    // hold this session pending for ever.
    {
      label: "tombstone",
      haltOnFailure: true,
      run: async () => (await teardownPorts.writeTombstones(sessionId)) !== "failed",
    },
    // One message carrying both "stop the running task" and "destroy the
    // resources": two publishes would make "only one arrived" reachable.
    {
      label: "cleanup_notify",
      run: async () => teardownPorts.notifyCleanup(sessionId, platformKey ?? ""),
    },
    // The handle is parked rather than deleted, which is what makes the
    // notification above an optimisation rather than the mechanism: a parked
    // entry carries `sessionDeleted`, and Brain's sweeps act on that with no
    // message needed. It is also the only route left to this session's GPU
    // clusters, since the key that authenticates their delete lives in it.
    {
      label: "hands_park",
      run: async () => (await teardownPorts.parkHands(sessionId)) !== "failed",
    },
    // The gate locks, which the transaction's cancelled runs no longer release
    // themselves. Every reader treats a lock as a live run on those files,
    // including the collector that would otherwise never reclaim the directory.
    { label: "lock_release", run: () => teardownPorts.deleteGateLocks(sessionId) },
    // The hosted application runs' grants, and the sandboxes made under them.
    // Before the slow steps, because what it frees is GPUs; see revokeSessionAppGrants.
    { label: "app_grants", run: () => teardownPorts.revokeAppGrants(sessionId, deadline) },
    {
      label: "events_purge",
      run: async () => {
        await teardownPorts.purgeSessionEvents(sessionId);
        return true;
      },
    },
    // The files. `complete` is not the same question as `failed`: a walk cut
    // short by the budget deleted everything it reached and left the rest, which
    // is a cleanup to come back to at once rather than one that went wrong -- so
    // it is reported as the budget and not as this step, and the schedule reads
    // it as progress. Reaching the step without deleting anything is not
    // progress: the next pass has the same work it started with, and calling
    // that the budget parks the row behind every other due deletion and keeps
    // it out of the stuck report.
    {
      label: "workspace_objects",
      event: "session.workspace_delete_failed",
      run: async () => {
        const outcome = await teardownPorts.deleteWorkspaceObjects(ownerId, sessionId, deadline, { walkers });
        tally.objects += outcome.deleted;
        if (outcome.failed > 0) return false;
        if (outcome.complete) return true;
        return outcome.deleted > 0 ? BUDGET_EXHAUSTED : NO_PROGRESS;
      },
    },
    // Last, and after the objects it is about: the reference is what tells the
    // collector these files are still in use, and a deleted session never
    // releases anything again on its own. Released with no retention lease at
    // all, because the lease exists for files that might still be wanted -- an
    // accidental delete, a download in progress -- and this is the deliberate
    // delete the S3 copy has already been removed for. The shared-filesystem
    // copy then goes on the collector's next pass, into a trash directory it
    // holds for another day, which is where the second thoughts live now.
    {
      label: "workspace_refs",
      run: async () =>
        (await teardownPorts.releaseWorkspaceRefs(sessionId, { retentionDays: 0 })) !== "failed",
    },
  ];
}

/**
 * Finish a deletion everywhere outside this database.
 *
 * Called twice for the same session in the normal case -- once by the request
 * that committed the deletion, once more only if that attempt left something --
 * and any number of times when a store is down. Nothing here reports a failure
 * upwards: the client has already been told the session is deleted, and the
 * caller's only job is to write down whether the sweeper has to come back.
 *
 * `budgetMs` bounds the attempt. Both callers set one -- the request so it does
 * not hold a client, the sweeper so one dead endpoint cannot spend a whole tick
 * that has run-liveness reapers waiting behind it -- and they differ only in how
 * much. The budget is checked between steps rather than enforced with a cancel,
 * so what it produces is a shorter list of finished steps and never a
 * half-finished one; the step that walks S3 checks it between pages for the same
 * reason, and cancels only a call that is still waiting when it comes.
 *
 * `walkers` is how many directories of the session's files are listed at once
 * (see {@link deletePrefix}). The sweeper sets it, which is where the budget is
 * long enough for the listings to be what a walk waits on; the request leaves it
 * at one, so a burst of deletes is not a burst of listings.
 *
 * @returns what did not finish: the labels of the steps that failed,
 *          {@link BUDGET_EXHAUSTED} if it ran out of time having deleted
 *          objects, {@link NO_PROGRESS} if it ran out having deleted none.
 *          Empty means done.
 */
export async function runSessionCleanup(
  input: TeardownInput,
  opts: { budgetMs?: number; walkers?: number } = {},
): Promise<string[]> {
  const { sessionId } = input;
  const deadline = opts.budgetMs === undefined ? undefined : Date.now() + opts.budgetMs;
  const incomplete: string[] = [];
  // What this pass has deleted so far. It, and not having reached the files, is
  // what makes running out of time the budget: see the boundary below.
  const tally = { objects: 0 };
  let started = false;
  for (const step of cleanupSteps(input, deadline, tally, opts.walkers)) {
    // The budget bounds transitions between atomic steps. Always start the
    // first one: a process can be descheduled after computing a short deadline,
    // and skipping the tombstone would turn scheduler delay into an unsafe
    // cleanup attempt that did no work at all.
    if (started && pastDeadline(deadline)) {
      // Running out between steps is only worth retrying at once if this pass
      // deleted objects. The five steps in front of the files return true on a
      // healthy cluster without deleting anything, and a caller can hand a
      // session a budget that ends before them -- a sweep pass whose first
      // session starts with a millisecond left -- calling that the budget would
      // hide a cleanup that never reaches S3, and would clear the backoff a real
      // failure had just set. The same goes for a walk that reached the files and
      // found them gone: it listed two empty prefixes and got nowhere, and the
      // record treats the budget as progress -- it clears the failures counted
      // before it -- so it may not be said of a pass that did none.
      incomplete.push(tally.objects > 0 ? BUDGET_EXHAUSTED : NO_PROGRESS);
      break;
    }
    started = true;
    let outcome: StepOutcome = false;
    let failure: unknown;
    try {
      outcome = await step.run();
    } catch (err) {
      failure = err;
    }
    if (outcome === true) continue;
    if (outcome === BUDGET_EXHAUSTED) {
      incomplete.push(BUDGET_EXHAUSTED);
      break;
    }
    if (outcome === NO_PROGRESS) {
      incomplete.push(NO_PROGRESS);
      break;
    }
    reportUnfinished(step, sessionId, failure);
    incomplete.push(step.label);
    if (step.haltOnFailure) break;
  }
  return incomplete;
}

/**
 * Write down what the cleanup managed, so the sweeper knows whether to return.
 *
 * Three answers, and the state itself is only ever written on the first: a row
 * stays `pending` until a run of the whole body finishes, which is what makes the
 * pending set exactly the set of unfinished deletions.
 *
 *   - finished: 'done', with no schedule left;
 *   - out of time with work behind it: due again immediately, not counted
 *     as an attempt, and the failures counted before it are cleared -- the
 *     counter is how many attempts in a row got nowhere, and this one did get
 *     somewhere. A walk that stopped on the clock is only this when it had
 *     already deleted something -- reaching the files step, or listing an empty
 *     prefix, is not progress, and those report {@link NO_PROGRESS} so they
 *     take the backoff and show up in the stuck report. Not counting a walk
 *     that was actually in the files also keeps a merely-large session out of
 *     that report, which is right: it is not stuck, it is long.
 *   - something failed: the backoff below, and counted, because how many
 *     attempts a session took is the difference between a cluster that is slow
 *     and one that is stuck.
 *
 * Failing to record is not failing the cleanup. The work is done or it is not,
 * and this only decides when somebody looks again -- a row whose update was lost
 * keeps whatever `cleanup_next_at` it had, so the sweeper picks it up on a tick
 * of the same order. Logged at error on the completing path, though: that is the
 * one where the state is now wrong in the expensive direction, a finished
 * cleanup that will be run again.
 */
export async function recordCleanupOutcome(
  sessionId: string,
  incomplete: string[],
): Promise<void> {
  try {
    if (!incomplete.length) {
      await db.query(
        `UPDATE claw_sessions
            SET cleanup_state = 'done',
                cleanup_attempts = cleanup_attempts + 1,
                cleanup_next_at = NULL,
                cleanup_error = NULL
          WHERE session_id = $1`,
        [sessionId],
      );
      return;
    }
    if (incomplete.every((label) => label === BUDGET_EXHAUSTED)) {
      // Progress ends the run of failures the counter is counting: the row is
      // due again at once, and what it failed at before this pass is history. A
      // counter kept across it would leave a session that failed nine times
      // while the store misbehaved, and is now deleting a few hundred objects a
      // pass, in the stuck report until it finished, saying retrying is not
      // fixing it while every retry is. The next failure backs off from the base
      // interval again, which is right for what it is: a store that failed
      // after answering, not a continuation of the outage before.
      await db.query(
        `UPDATE claw_sessions
            SET cleanup_attempts = 0,
                cleanup_next_at = NOW(),
                cleanup_error = $2
          WHERE session_id = $1`,
        [sessionId, BUDGET_EXHAUSTED],
      );
      return;
    }
    // The backoff is computed from the value the row already holds, since every
    // SET here reads the old row: the first retry waits the base interval and
    // each one after it twice as long, up to the ceiling.
    await db.query(
      `UPDATE claw_sessions
          SET cleanup_attempts = cleanup_attempts + 1,
              cleanup_error = $2,
              cleanup_next_at = NOW() + (
                LEAST($3::float8 * POWER(2, LEAST(cleanup_attempts, 16)), $4::float8)
                * INTERVAL '1 second'
              )
        WHERE session_id = $1`,
      [sessionId, incomplete.join(","), CLEANUP_RETRY_BASE_SEC, CLEANUP_RETRY_MAX_SEC],
    );
  } catch (err) {
    logger.error(
      { err: errorText(err), sessionId, incomplete },
      "session.cleanup_state_not_recorded",
    );
  }
}

/**
 * Delete a session: commit the deletion, then finish as much of it as fits.
 *
 * The commit is the whole of the caller's risk. Before it nothing has happened
 * and a failure is theirs to retry; after it the session is deleted whatever
 * becomes of this process, and what the inline attempt buys is that on a healthy
 * cluster the job is finished by the time the response is written -- which keeps
 * the pending set empty, and an empty pending set is what makes "anything
 * pending" worth alerting on.
 *
 * @throws {TeardownRefused} when the transaction did not commit. Nothing has
 *         been changed, and the same request run again is the repair -- which is
 *         a 503 rather than the 500 an unrecognised error becomes.
 * @returns the steps left for the sweeper, empty when the deletion is finished.
 */
export async function teardownSession(input: TeardownInput): Promise<string[]> {
  const { sessionId } = input;
  // Counted here rather than at the two routes, for the reason this module
  // exists: a second copy of the accounting is a second thing to drift.
  try {
    await commitSessionDeletion(sessionId);
  } catch (err) {
    metrics.onSessionDeleted("error");
    throw err;
  }
  const incomplete = await runSessionCleanup(input, { budgetMs: INLINE_CLEANUP_BUDGET_MS });
  await recordCleanupOutcome(sessionId, incomplete);
  if (incomplete.length) {
    // Warn rather than error: the deletion is recorded and the sweeper owns it
    // from here. What is worth paging about is a cleanup that stays pending, and
    // that report belongs to the sweeper, which is the only thing that can tell
    // a slow one from a stuck one.
    logger.warn({ sessionId, incomplete }, "session.cleanup_deferred");
  }
  metrics.onSessionDeleted("ok");
  return incomplete;
}

/**
 * Leave a deleted session's `hands.<sid>` handle behind as an idle marker so
 * Brain's multi-node idle sweeper can still reclaim its GPU clusters.
 *
 * Those clusters are reached only through the cleanup.* notification, an
 * unretried core-NATS publish: when no Brain replica is up at that moment it is
 * lost, and an entry deleted here would leave them running until the workload's
 * own timeout. Parked, sweepIdleMultiNodeClusters finds them via the platformKey
 * this entry carries.
 *
 * The shape it leaves behind is shared with Brain's own park, in @claw/utils --
 * the sweep selects on those fields, so the two agreeing is the whole point. Only
 * the reporting differs, and it differs here because this is the one path with no
 * second chance behind it.
 */
export async function parkHandsForIdleReclaim(
  kvStore: KV,
  sessionId: string,
): Promise<ParkOutcome> {
  const { outcome, error } = await parkHandsHandle(kvStore, sessionId);
  switch (outcome) {
    case "parked":
      logger.info({ sessionId }, "session.hands_parked_for_idle_reclaim");
      break;
    case "gone":
    case "superseded":
      // A Brain replica handled the cleanup and rewrote or removed the entry
      // first. That is the good outcome -- it got further than parking would
      // have -- so it is not reported as a failure.
      logger.info({ sessionId }, "session.hands_park_superseded");
      break;
    case "failed":
      // Nothing else picks this up on its own. The clusters are only reachable
      // through the entry this failed to write, so losing it costs the reclaim
      // path and leaves them to the workload's own timeout. Reported rather than
      // raised, like every step: the deletion is already committed, and what a
      // failure here buys is the sweeper coming back to park it.
      logger.warn(
        { err: (error as Error)?.message || String(error), sessionId },
        "session.hands_park_failed",
      );
      break;
  }
  return outcome;
}
