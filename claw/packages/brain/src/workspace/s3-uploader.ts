// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET, S3_REGION, S3_API_ENDPOINT, S3_SANDBOX_ENDPOINT,
  S3_PRUNE_MAX_OBJECTS,
} from "../config.js";
import { HandsClient, isHandsNetworkError, isHandsToolTimeout } from "../clients/hands.js";
import { isSessionDeletedLocally } from "../infra/deleted-sessions.js";
import { s3Excludes, findExcludeArgs } from "./excludes.js";
import {
  TRUNCATED_FOOTER,
  holdAfterFailedRestore,
  invalidateSyncManifest,
  isRestoreHeld,
  planUploadDelta,
  releaseRestoreHold,
  seedSyncManifest,
  withoutAddresses,
} from "./sync-delta.js";
import {
  configuredGitLimits,
  enforceListedGit,
  ensureGitSkeleton,
  gitFindArgs,
  gitPruneExempt,
  gitReport,
  hasGitComponent,
  planGit,
  type GitLimits,
  type GitReport,
} from "./git-dirs.js";
import { DELIVERY_DIR, isCodeChangeStorePath } from "@claw/protocol";
import pino from "pino";

const logger = pino({ name: "s3-uploader" });

/** Max age for a presigned PUT URL. Short by design — we resign on retry. */
const PRESIGN_EXPIRES_SEC = 300;
/** Upload rounds total (initial + retries). */
const MAX_UPLOAD_ROUNDS = 3;
/** Per-batch file count cap. Caps the JSON body sent to Hands so we stay under
 *  Hands' fastify body limit (~1MB) even when /workspace has hundreds of files
 *  and presigned URLs are ~700B each. Empirically 100 paths × ~800B ≈ 80KB. */
const UPLOAD_BATCH_SIZE = 100;
/**
 * Bounds on one `download_from_s3` call: files, and bytes of the file list as
 * sent. Hands takes a request body of 1 MiB at most (Fastify's default) and
 * answers anything larger with 413. Each file costs its workspace path plus a
 * presigned URL -- the object key again and a few hundred bytes of signature
 * query -- so the restore of a 3,632-file clone, sent as one call, never reached
 * the sandbox. The file bound is the upload's, and keeps one call's sequential
 * fetches short enough that its URLs, signed just before it is sent, do not
 * expire on the way (PRESIGN_EXPIRES_SEC); the byte bound keeps a call under the
 * limit however long its paths are.
 */
const DOWNLOAD_BATCH_SIZE = 100;
const DOWNLOAD_BATCH_MAX_BYTES = 256 * 1024;
/** Download sub-batches in flight at once; as UPLOAD_BATCH_CONCURRENCY. */
const DOWNLOAD_BATCH_CONCURRENCY = 4;
/** Sub-batches in flight at once. Hands uploads the files of one batch one after
 *  another, so a round of N batches took N times a batch; running a few side by
 *  side keeps that from growing with the workspace without opening more than a
 *  handful of PUTs against the object store per sync. */
const UPLOAD_BATCH_CONCURRENCY = 4;
/** Sandbox liveness probe timeout. Long enough to absorb a TCP retry, short
 *  enough that a dead sandbox fails fast instead of holding the sync open for
 *  the deadline of the `find` below. */
const SANDBOX_PROBE_TIMEOUT_SEC = 5;
/** Hard cap for the workspace-listing `find` call. Without this, a half-dead
 *  sandbox (TCP up, MCP server hung) blocks the whole sync for whatever a bash
 *  call's ceiling allows — an hour, where background shells are off. */
const FIND_TIMEOUT_SEC = 60;
/** S3/MinIO returns 503 SlowDownWrite (and occasionally 429) as write
 *  backpressure when the cluster's write throughput is saturated — observed
 *  only as short bursts when several large workspaces checkpoint at once. It
 *  is transient, so throttled retry rounds are spaced out with exponential
 *  backoff + full jitter instead of hammering the same overloaded backend. */
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 8000;
/** In-flight DeleteObject calls; see pruneRemovedObjects for why not batched. */
const PRUNE_CONCURRENCY = 16;
/**
 * Fences around the workspace listing.
 *
 * Pruning deletes every object with no counterpart in this listing, so a
 * listing that is short for any reason other than the user deleting files is
 * a request to delete live data. Four things shorten it, and none of them
 * were distinguishable from a genuine deletion before:
 *
 *   - `find` exits non-zero having walked only part of the tree. The command
 *     used to end in `|| true`, which discarded precisely that.
 *   - Hands caps bash output at BASH_OUTPUT_BYTES (10MB) using a ring buffer
 *     that drops from the *front*. A trailing marker survives that untouched,
 *     which is why the head fence is the one that catches it.
 *   - The call times out and stdout comes back as a fragment.
 *   - A file is named so that it prints as a closing fence. Filenames may
 *     contain newlines and the agent chooses them, so the region between the
 *     fences is attacker-controlled text; see parseWorkspaceListing.
 *
 * Both fences must be present, the closing one must be a line of its own with a
 * zero exit status on it, and every line between them must be a path. When any
 * of that fails the upload still proceeds -- the files we did find are worth
 * storing -- but nothing is deleted on the authority of a listing that cannot
 * vouch for itself.
 */
const LS_BEGIN = "__claw_ls_begin__";
const LS_END = "__claw_ls_end__";
/**
 * The trailing fence as a whole line and nothing else: the marker, a colon, and
 * `find`'s exit status. Built from the marker so the two cannot drift.
 *
 * A prefix match was not enough. The region between the fences is filenames,
 * and a filename is chosen by whatever ran in the sandbox -- so matching
 * loosely, or matching the first candidate rather than the last, hands the
 * agent a way to say where the listing ends.
 */
const LS_END_LINE = new RegExp(`^${LS_END}:(\\d+)$`);

/**
 * The tag that lets a lifecycle rule address workspace objects at all.
 *
 * The existing rules match `imports/staging/` by prefix and two tags set by
 * the API (`origin=user-upload`, `origin=zip-cache`). Workspace objects carry
 * neither, and their prefix -- `users/<uid>/sessions/<sid>/` -- cannot be
 * expressed as a lifecycle filter, because those take a literal prefix with no
 * wildcard and the only common ancestor is `users/`. So without a tag there is
 * no rule that can be written; with one, there is.
 *
 * Note that this only makes such a rule *possible*. None is added here: an
 * expiry on workspace objects would delete the last remaining copy of a
 * dormant session, since the shared-disk reaper already takes its snapshot at
 * seven days. What the retention should be is a product decision.
 */
const WORKSPACE_TAG = "origin=workspace";

/**
 * Escape hatch, not a rollout gate.
 *
 * Tagging needs no cooperation from the uploader: the presigner hoists
 * `x-amz-tagging` into the query string rather than signing it as a header
 * (verified -- `X-Amz-SignedHeaders` comes back as just `host`), so the URL
 * carries the tag on its own and Hands sends exactly what it sent before. That
 * also rules out the opposite approach: passing the header alongside would be
 * an unsigned `x-amz-*` header on a presigned request, which S3 rejects
 * outright.
 *
 * The flag exists for the one uncertainty left, which is whether this object
 * store applies a hoisted tagging parameter or ignores it. Ignoring it costs
 * an untagged object; anything worse can be switched off without a rollback.
 */
const TAGGING_ENABLED = process.env.S3_WORKSPACE_TAGGING !== "false";

interface UploadBatchResult {
  ok: string[];
  failed: Array<{ path: string; status: number; error: string }>;
  total: number;
}

/** Structured outcome of `syncWorkspaceToS3` so the caller can decide what
 *  user-facing event to emit. The function still throws on unrecoverable
 *  early errors (probe failure, find failure) so existing try/catch sites
 *  remain backward compatible. */
export interface SyncWorkspaceResult {
  uploaded: number;
  totalFiles: number;
  failedCount: number;
  /** True when all retries used up but some files still failed. */
  exhausted: boolean;
  /** True when /workspace had zero files at sync time (sandbox tear-down
   *  in progress, or a genuinely empty workspace). */
  empty: boolean;
  /** Files left out of the upload because the last sync that landed already put
   *  them in S3 as they are now. `uploaded + unchanged + failedCount` is
   *  `totalFiles`; absent when every file was a candidate. */
  unchanged?: number;
  /**
   * What the sync did about the workspace's git repositories, when it left any out
   * or could not measure them; absent when every `.git` went up. `note` is the
   * sentence the user is shown.
   */
  git?: GitReport;
  /**
   * Set when a restore into this sandbox failed (`holdAfterFailedRestore`), so
   * the sync deleted nothing and uploaded only files the prefix did not have:
   * how many listed files it left out because an object of that name is already
   * saved. `uploaded + unchanged + failedCount + withheld` is `totalFiles`.
   * Absent otherwise.
   */
  withheld?: number;
  /**
   * True when the sync stopped because its session was deleted, before it began
   * or after a round of uploads failed: there is nothing to keep and nothing went
   * wrong, so it is neither `exhausted` nor a failure to tell the user about.
   * `empty` is true beside it, for a caller that does not read this field and
   * already takes an empty result to mean no snapshot was left; absent otherwise.
   */
  sessionDeleted?: true;
}

/** What a sync reports when its session was deleted: the one shape the entry check and the upload loop share. */
function sessionDeletedResult(): SyncWorkspaceResult {
  return { uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true, sessionDeleted: true };
}

/**
 * Whether a sync that did not fail leaves a snapshot of the workspace in the
 * prefix it wrote to.
 *
 * `uploaded > 0` used to say so, and stopped being true when the upload became a
 * delta: a sync that finds everything already there uploads nothing and leaves
 * the prefix exactly as whole as it was. The in-flight checkpoint reads this to
 * know there is something to recover from, and a redelivered run writes to the
 * same checkpoint prefix as the one before it.
 */
export function syncLeftSnapshot(r: SyncWorkspaceResult): boolean {
  return !r.empty && (r.uploaded > 0 || (r.unchanged ?? 0) > 0);
}

let _s3: S3Client | null = null;

function getS3Client(): S3Client {
  if (!_s3) {
    _s3 = new S3Client({
      region: S3_REGION,
      endpoint: S3_API_ENDPOINT || undefined,
      forcePathStyle: true,
      credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
    });
  }
  return _s3;
}

let _presigner: S3Client | null = null;

/** The client that signs the URLs a sandbox fetches: the same credentials,
 *  addressed at S3_SANDBOX_ENDPOINT, because a presigned URL carries the host
 *  it was signed for and the sandbox must be able to reach it. */
function getPresignClient(): S3Client {
  if (S3_SANDBOX_ENDPOINT === S3_API_ENDPOINT) return getS3Client();
  if (!_presigner) {
    _presigner = new S3Client({
      region: S3_REGION,
      endpoint: S3_SANDBOX_ENDPOINT || undefined,
      forcePathStyle: true,
      credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
    });
  }
  return _presigner;
}

/** Generate a pre-signed PUT URL for uploading to S3. */
export async function presignPut(
  s3Key: string,
  tagging?: string,
  expiresIn = PRESIGN_EXPIRES_SEC,
): Promise<string> {
  const client = getPresignClient();
  const cmd = new PutObjectCommand({ Bucket: S3_BUCKET, Key: s3Key, Tagging: tagging });
  return getSignedUrl(client, cmd, { expiresIn });
}

/** Generate a pre-signed GET URL for downloading from S3. */
export async function presignGet(s3Key: string, expiresIn = PRESIGN_EXPIRES_SEC): Promise<string> {
  const client = getPresignClient();
  const cmd = new GetObjectCommand({ Bucket: S3_BUCKET, Key: s3Key });
  return getSignedUrl(client, cmd, { expiresIn });
}

function localPathToS3Key(localPath: string, s3Prefix: string): string {
  return `${s3Prefix}${localPath.replace("/workspace/", "")}`;
}

/** Build upload list with freshly signed URLs (caller passes relative-time windows). */
async function buildUploadList(paths: string[], s3Prefix: string, tagging?: string) {
  const list: Array<{ local_path: string; presigned_url: string }> = [];
  for (const p of paths) {
    list.push({
      local_path: p,
      presigned_url: await presignPut(localPathToS3Key(p, s3Prefix), tagging),
    });
  }
  return list;
}

/** One upload sub-batch: sends UPLOAD_BATCH_SIZE paths to Hands at most. */
async function uploadSubBatch(
  hands: HandsClient,
  paths: string[],
  s3Prefix: string,
  tagging?: string,
): Promise<UploadBatchResult> {
  const files = await buildUploadList(paths, s3Prefix, tagging);
  const raw = await hands.callTool("upload_to_s3", { files });
  try {
    const parsed = JSON.parse(raw) as UploadBatchResult;
    if (Array.isArray(parsed.ok) && Array.isArray(parsed.failed)) return parsed;
  } catch { /* fall through */ }
  // Legacy/unparseable response: treat everything as failed so the retry loop
  // picks it up — better than silently dropping.
  return { ok: [], failed: paths.map(p => ({ path: p, status: -1, error: "unparseable response" })), total: paths.length };
}

/** One upload round: chunk the path list into UPLOAD_BATCH_SIZE-sized sub-
 *  batches so a single MCP request body never exceeds Hands' fastify limit
 *  (root cause of the 413 / FST_ERR_CTP_BODY_TOO_LARGE failure mode). */
async function uploadRound(
  hands: HandsClient,
  paths: string[],
  s3Prefix: string,
  tagging?: string,
): Promise<UploadBatchResult> {
  const slices: string[][] = [];
  for (let i = 0; i < paths.length; i += UPLOAD_BATCH_SIZE) {
    slices.push(paths.slice(i, i + UPLOAD_BATCH_SIZE));
  }
  // One result per slice, written to its own slot, so the order of `ok` and
  // `failed` does not depend on which batch happened to finish first.
  const results: UploadBatchResult[] = new Array(slices.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < slices.length) {
      const idx = next++;
      const slice = slices[idx];
      try {
        results[idx] = await uploadSubBatch(hands, slice, s3Prefix, tagging);
      } catch (e: unknown) {
        // A whole sub-batch threw (transport error, 413, etc.). Treat every
        // path in the slice as failed so the outer retry loop reschedules
        // them; otherwise we'd silently drop them.
        const msg = (e as { message?: string })?.message ?? String(e);
        results[idx] = {
          ok: [],
          failed: slice.map((p) => ({ path: p, status: -1, error: msg.slice(0, 200) })),
          total: slice.length,
        };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(UPLOAD_BATCH_CONCURRENCY, slices.length) }, worker),
  );
  const ok: string[] = [];
  const failed: UploadBatchResult["failed"] = [];
  for (const r of results) {
    ok.push(...r.ok);
    failed.push(...r.failed);
  }
  return { ok, failed, total: paths.length };
}

/** True when a round's failures look like S3 write backpressure / a transient
 *  status the server wants us to retry after a pause (503 SlowDownWrite, 429),
 *  as opposed to a hard 4xx we should not spin on. */
function isThrottleFailure(failed: UploadBatchResult["failed"]): boolean {
  return failed.some(
    f => f.status === 503 || f.status === 429 ||
      /slowdown|throttl|too many requests/i.test(f.error ?? ""),
  );
}

/** Exponential backoff with full jitter, capped at RETRY_MAX_DELAY_MS.
 *  `round` is 1-based; the chosen delay is uniform in [0, exp] so concurrent
 *  sessions that hit the same throttle window de-correlate their retries. */
function throttleBackoffMs(round: number): number {
  const exp = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (round - 1));
  return Math.floor(Math.random() * exp);
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Remove objects under the session prefix that the workspace no longer has.
 *
 * Without this the S3 copy is not a snapshot at all. Uploads only ever added,
 * so what accumulated under a session prefix was the union of every file that
 * had ever existed there -- and a file the user deleted came back the next time
 * the session was rehydrated. Nothing anywhere deleted a workspace object:
 * there was no `DeleteObject` call in this file, the lifecycle rules match by
 * tag or by an unrelated prefix, and the upload sweeper only touches
 * `.uploads/`.
 *
 * Five things are deliberately never deleted here:
 *
 *   - `.uploads/`, which has its own expiry.
 *   - `.zip-cache/`, likewise.
 *   - `.transcripts/`, which Brain writes to and no sandbox ever has, so every
 *     prune sees the whole directory as stale.
 *   - `.deliveries/`, likewise: the copies `deliver_file` gave the user.
 *   - `claw-<timestamp>/` archive directories, which are the point-in-time
 *     copies of past runs. They are supposed to outlive the current workspace.
 *
 * Takes the whole listing rather than the derived key set so that the proof
 * that the listing is complete cannot be left behind at a call site: an
 * unfenced listing reaches here and stops here.
 *
 * `exempt` is for a part of the workspace this sync did not look at, as opposed
 * to one it looked at and found empty: the objects of a repository whose size
 * could not be measured are not listed, and that is not the user deleting them.
 * It spares those objects and nothing else, so one repository nobody can measure
 * does not freeze the prune of every other file.
 *
 * `recorded` is the sync manifest's account of what the prefix holds, when it
 * has one it can stand behind (`UploadDelta.recorded`). Given it, the objects to
 * delete are named from it and the prefix is not listed: a listing costs a round
 * trip per thousand objects and, on the MinIO this runs against, about 30 ms an
 * object, so it was most of the time a finished turn kept its session busy.
 *
 * `complete` is whether the prefix is left holding nothing a later prune would
 * have to find by listing: nothing stale deferred or failed, nothing spared for a
 * repository that could not be measured. Only then may the next sync name its
 * deletions from the record instead.
 */
async function pruneRemovedObjects(
  sessionId: string,
  s3Prefix: string,
  listing: WorkspaceListing,
  exempt: (rel: string) => boolean = () => false,
  recorded: ReadonlySet<string> | null = null,
): Promise<{ deleted: number; complete: boolean }> {
  if (!listing.trusted) {
    logger.warn(
      { sessionId, s3Prefix, reason: listing.reason, listed: listing.files.length },
      "s3.prune.skipped_untrusted_listing",
    );
    return { deleted: 0, complete: false };
  }
  const expectedKeys = new Set(listing.files.map((f) => localPathToS3Key(f, s3Prefix)));
  const client = getS3Client();
  const stale: string[] = [];
  let spared = 0;
  let total = 0;
  const consider = (key: string): void => {
    total++;
    if (expectedKeys.has(key)) return;
    if (isPruneExempt(key.slice(s3Prefix.length))) return;
    if (exempt(key.slice(s3Prefix.length))) { spared++; return; }
    stale.push(key);
  };
  if (recorded) {
    for (const rel of recorded) consider(`${s3Prefix}${rel}`);
  } else {
    let token: string | undefined;
    do {
      const page = await client.send(new ListObjectsV2Command({
        Bucket: S3_BUCKET,
        Prefix: s3Prefix,
        ContinuationToken: token,
      }));
      for (const obj of page.Contents ?? []) {
        if (obj.Key) consider(obj.Key);
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  if (stale.length === 0) return { deleted: 0, complete: spared === 0 };

  const { doomed, deferred } = prunePlan(stale);
  if (deferred > 0) {
    logger.warn(
      { sessionId, s3Prefix, stale: stale.length, deleting: doomed.length, deferred, total },
      "s3.prune.capped",
    );
  }

  // One object per call. The batch endpoint (POST ?delete) would be the obvious
  // choice, but MinIO requires a Content-MD5 header on it that aws-sdk v3 does
  // not attach, so every batch comes back "Missing required header for this
  // request: Content-Md5" -- a prune written that way would have failed on
  // every sync and only ever shown up as a warning. Single-object DeleteObject
  // carries no such requirement; the upload sweeper has been deleting this way
  // in production all along. Concurrency keeps it comparable to a batch.
  let deleted = 0;
  for (let i = 0; i < doomed.length; i += PRUNE_CONCURRENCY) {
    const batch = doomed.slice(i, i + PRUNE_CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((Key) => client.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key }))),
    );
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === "fulfilled") {
        deleted++;
      } else {
        // A failed prune leaves objects that should have gone, which is the
        // state this has been in all along. Not worth failing a sync whose
        // uploads succeeded.
        logger.warn(
          {
            sessionId,
            key: batch[j],
            err: (r.reason as { message?: string })?.message ?? String(r.reason),
          },
          "s3.prune.delete_failed",
        );
      }
    }
  }
  logger.info({ sessionId, s3Prefix, deleted, total, listed: !recorded }, "s3.pruned");
  return { deleted, complete: spared === 0 && deferred === 0 && deleted === stale.length };
}

/**
 * Where Brain writes run transcripts, relative to the session prefix.
 *
 * A reserved directory rather than a flat `<runId>.jsonl` beside the workspace,
 * because a name is not a fact anyone here can check: a run id is `claw-<ts>`
 * from chat, the task id from a DAG node, and whatever the client sent for A2A,
 * so no pattern tells a transcript from a `results.jsonl` a user's own run
 * wrote. Guessing was wrong in both directions at once -- the prune had to spare
 * every flat `.jsonl`, so a file the user deleted was restored again for ever,
 * and transcripts landed in `/workspace`, to be re-listed on every turn and
 * copied into every per-run archive. A reserved directory settles the question
 * instead, and `WORKSPACE_EXCLUDES` is what reserves it: the sandbox listing
 * drops this name, so a user who creates it does not end up with files under a
 * directory neither filter will ever restore or prune.
 *
 * Exported because the writer is in tasks/runner.ts and the two filters below
 * are here: a transcript written outside this directory is one the prune deletes
 * on the next sync.
 *
 * Which is what the transcripts already written flat are, and they are left that
 * way: ordinary workspace files, restored and listed and pruned when the user
 * deletes them, under the same rate limit in `prunePlan` that every file they sit
 * beside is deleted under. Sparing them would take a guess at the name, and the
 * only guess available -- every flat `.jsonl` -- spared the user's own
 * `results.jsonl` too, which then came back on the next restore however often
 * they deleted it. Their exposure is now the one every file in a workspace has
 * rather than a rule of their own.
 */
export const TRANSCRIPT_PREFIX = ".transcripts/";

/** Paths under the session prefix that belong to another lifecycle. */
export function isPruneExempt(rel: string): boolean {
  return rel.startsWith(".uploads/")
    || rel.startsWith(".zip-cache/")
    || rel.startsWith(TRANSCRIPT_PREFIX)
    || rel.startsWith(`${DELIVERY_DIR}/`)
    || isCodeChangeStorePath(rel)
    || isArchiveRelPath(rel);
}

/** A workspace listing together with whether it may be believed. */
export interface WorkspaceListing {
  files: string[];
  /** Whether this listing may be used to decide what no longer exists. */
  trusted: boolean;
  /** Why not, when it may not. */
  reason?: string;
}

/**
 * Read a fenced listing back, and decide whether it proved itself.
 *
 * See LS_BEGIN for what the fences are for. The fences are validated rather
 * than searched for, because the text between them is filenames and a filename
 * can contain a newline: a file called `x\n__claw_ls_end__:0` prints as two
 * lines, the second indistinguishable from the real trailing fence. Taking the
 * first candidate ended the region there, so the listing became whatever the
 * agent had put before its forgery and every genuine path after it read as a
 * file the user had deleted -- which is a request to delete it from S3, issued
 * by choosing a filename. The last candidate is the real one, since everything
 * `find` prints comes before the closing `echo`.
 *
 * A line inside the region that is not a path is not dropped either, which is
 * the other half of the same problem: dropping it is what let a forgery pass for
 * a clean listing, since the marker the attacker planted disappeared and the
 * remainder still read as a tidy list of paths. The paths themselves are still
 * uploaded, as they are for every other kind of doubt here -- what is refused is
 * using the listing to decide what no longer exists.
 *
 * What Hands adds to the output of its own accord falls outside the fenced
 * region, so none of it can be read as a path -- and the one thing it adds
 * there is worth more than that. Hands appends `[stdout truncated; N bytes
 * dropped]` exactly when it dropped bytes, so its presence is not a hint about
 * truncation but a statement of it, and it is read first.
 *
 * That closes the forgery this function is mostly about, rather than narrowing
 * it. The counting below rests on a truncated listing leaving a partial line in
 * front of a planted marker, which it usually does -- but the ring buffer cuts
 * on a byte, the attacker chooses both the filenames and their lengths, and a
 * cut landing exactly on the newline before a planted marker leaves nothing in
 * front of it to count. The footer does not depend on where the cut fell. The
 * counting stays as the layer beneath it.
 */
export function parseWorkspaceListing(raw: string): WorkspaceListing {
  const lines = raw.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const begin = lines.indexOf(LS_BEGIN);
  let end = -1;
  let exitCode = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = LS_END_LINE.exec(lines[i]);
    if (m) {
      end = i;
      exitCode = Number(m[1]);
      break;
    }
  }

  const files: string[] = [];
  // An empty line is not evidence of anything -- a name ending in a newline
  // produces one -- so only lines with content on them have to be paths.
  let stray = 0;
  for (const line of lines.slice(begin >= 0 ? begin + 1 : 0, end >= 0 ? end : undefined)) {
    if (line.startsWith("/workspace/")) files.push(line);
    else if (line !== "") stray++;
  }
  // Content in front of the opening fence, which is the head-side mirror of the
  // forged trailing fence: the `echo` is the first thing the command runs, so on
  // a healthy listing there is nothing there. When the ring buffer drops the
  // front of the output the real fence goes with it, and the first candidate left
  // is whatever comes next -- including a line a filename could have printed.
  // Searching backwards is not the fix here, since the real fence is the first
  // one; what makes the difference is that the truncated `find` output still
  // sitting in front of the forgery is counted rather than skipped.
  for (const line of lines.slice(0, Math.max(begin, 0))) {
    if (line !== "") stray++;
  }

  // Hands' own account of what it lost, and the only signal here that does not
  // have to be inferred from what the output looks like afterwards.
  if (lines.some((l) => TRUNCATED_FOOTER.test(l))) {
    return { files, trusted: false, reason: "listing_truncated" };
  }
  if (begin < 0) return { files, trusted: false, reason: "listing_head_dropped" };
  if (end < 0) return { files, trusted: false, reason: "listing_unterminated" };
  if (exitCode !== 0) return { files, trusted: false, reason: `find_exit_${exitCode}` };
  if (stray) return { files, trusted: false, reason: "listing_unexpected_lines" };
  return { files, trusted: true };
}

/**
 * An untrusted listing that yielded nothing, thrown instead of reported empty.
 *
 * `empty` is how the caller tells the user their run produced no files, so
 * returning it for a listing that never parsed reports a failed sync as a
 * finished one -- the single outcome indistinguishable from success. Throwing
 * puts it on the path a listing call that never came back already takes.
 *
 * Named rather than a bare `Error` because the caller derives the user-facing
 * `workspace_sync_failed` reason from the error's type, and a bare one arrives
 * as the literal string "Error", which names nothing anybody can act on. Which
 * of these failures happened is the listing's own verdict -- `find_exit_1`,
 * `listing_head_dropped` -- and it is in the message. The class name is the whole
 * of that coupling: the caller reads it off whatever it caught, so renaming this
 * renames what the user is shown.
 *
 * That path also copies the newest in-flight checkpoint back into the session
 * prefix, and this keeps it deliberately. The copy cannot un-delete anything: a
 * sync that throws prunes nothing, so the session prefix still holds the state
 * from before this run, in which every file the user deleted mid-run is present
 * regardless. What the copy adds is the files this run created, which exist
 * nowhere else once the workspace cannot be listed -- and the commonest way of
 * arriving here is exactly that, a sandbox tearing down with `/workspace`
 * already unmounted. The one case it does resurrect is a file created and then
 * deleted inside this same run with a checkpoint written between the two, which
 * no listing this process is willing to trust could settle either way.
 */
class WorkspaceListingUntrusted extends Error {
  constructor(reason: string | undefined) {
    super(`workspace listing could not be trusted: ${reason}`);
    this.name = "WorkspaceListingUntrusted";
  }
}

/**
 * How much of the stale set a single sync may remove.
 *
 * Now that the listing has to prove it is complete before it is believed at
 * all, the job left for a limit is not to second-guess it but to bound the
 * rate: a mistake in the fencing or the exemptions should cost a bounded
 * number of objects and leave `s3.prune.capped` in the log for someone to
 * find. Whatever is deferred is still stale on the next sync, so a genuine
 * large deletion converges over a few of them.
 *
 * The guard this replaces refused the whole prune above a proportion of the
 * prefix, which did not converge: the stale set that tripped it was the same
 * size on every subsequent sync, so a workspace that lost more than half its
 * files at once was never reconciled again, and the deleted files kept coming
 * back on restore.
 */
export function prunePlan(stale: string[]): { doomed: string[]; deferred: number } {
  const doomed = stale.slice(0, S3_PRUNE_MAX_OBJECTS);
  return { doomed, deferred: stale.length - doomed.length };
}

async function logUploadManifestToHandsLog(
  hands: HandsClient,
  sessionId: string,
  s3Prefix: string,
  files: string[],
): Promise<void> {
  try {
    await hands.callTool("log_s3_upload_manifest", { sessionId, s3Prefix, files });
  } catch (e: unknown) {
    logger.warn({ err: e, sessionId }, "s3.upload_manifest_log_failed");
  }
}

/**
 * Sync workspace files to S3 via pre-signed URLs.
 * Brain generates URLs (has S3 credentials), Hands uploads directly (no credentials needed).
 * Failed uploads are retried with freshly signed URLs up to MAX_UPLOAD_ROUNDS.
 *
 * Throws when the sandbox is unreachable at probe time, when the workspace
 * listing call fails, and when the listing comes back unusable with nothing in
 * it (see WorkspaceListingUntrusted) — caller should catch and emit a
 * `sandboxStatus` `workspace_sync_failed` event. Returns a structured result on
 * a happy path (including partial / exhausted / empty cases) so the caller can
 * decide whether to surface a `workspace_sync_partial` / `workspace_sync_empty`
 * event to the user. A session deleted before the sync begins, or while its
 * uploads are failing, ends it at once with `sessionDeleted` set, which is not a
 * failure and says nothing to the user.
 */
export async function syncWorkspaceToS3(
  hands: HandsClient,
  sessionId: string,
  userId: string,
  options?: { s3PrefixOverride?: string; gitLimits?: GitLimits; gitProbeTimeoutSec?: number },
): Promise<SyncWorkspaceResult> {
  // A run being torn down still has a final flush on its way, and the delete
  // that stopped it has already listed the prefix. Landing now would re-create
  // objects belonging to a session that no longer exists, which nothing
  // downstream would ever notice. Reported as empty, and as deleted, because
  // that is what it is from the caller's side: a tear-down in progress, nothing
  // to keep.
  if (isSessionDeletedLocally(sessionId)) {
    logger.info({ sessionId }, "s3.sync_skipped_session_deleted");
    return sessionDeletedResult();
  }

  const s3Prefix = options?.s3PrefixOverride
    ?? `users/${userId}/sessions/${sessionId}/`;

  // Sandbox liveness probe before any heavy work. This catches the most
  // common ghost-session pattern (sandbox pod GC'd while Brain still holds
  // its KV entry / hands_url): without the probe, a dead-MCP request is only
  // given up on when the `find` below reaches its own deadline, which is the
  // timeout it asks for plus transport slack — minutes of the sync spent
  // waiting on a sandbox that is already gone.
  await hands.callTool("bash", {
    command: "echo ok",
    timeout: SANDBOX_PROBE_TIMEOUT_SEC,
  });

  // Which git repositories are carried (workspace/git-dirs.ts). Decided before the
  // listing because the listing is what the upload, the delta's `stat` and the
  // prune are all derived from, so all of them have to see the same files.
  //
  // `gitProbeTimeoutSec` is for a caller with less time than the default allows: the
  // SIGTERM sync, whose whole budget is smaller than one default measurement.
  const gitLimits = options?.gitLimits ?? configuredGitLimits();
  const measured = await planGit(
    hands, "/workspace", s3Excludes(), gitLimits, undefined, options?.gitProbeTimeoutSec,
  );
  let excludeArgs = `${findExcludeArgs(s3Excludes())} ${gitFindArgs(measured)}`;

  // List files in workspace via Hands. The skips come from the one list in
  // workspace/excludes.ts, shared with the shared-filesystem sync -- the two
  // used to disagree about most of their contents, so restoring from S3 and
  // restoring from the shared disk gave different workspaces, and S3 was
  // carrying gigabytes of ROCm kernel objects and compile caches that are
  // regenerated on first use. `.skills/` is the one deliberate difference and
  // is still uploaded, all but the user's personal skills under it; see that
  // module for why.
  //
  // Fenced on both sides so the prune can tell a complete listing from a
  // curtailed one; see LS_BEGIN. The trailing `echo` also keeps the shell's
  // own exit status at zero, which matters because Hands reformats a non-zero
  // exit into an `exit N\nstdout: ...` envelope that no longer parses as a
  // list of paths.
  const fileList = await hands.callTool("bash", {
    command:
      `echo ${LS_BEGIN}; find /workspace -type f ${excludeArgs}`
      + ` 2>/dev/null; echo "${LS_END}:$?"`,
    timeout: FIND_TIMEOUT_SEC,
  });
  const listing = parseWorkspaceListing(fileList);
  // A listing that left a repository out because it could not measure it is still
  // a complete listing of everything else: the `find` ran to its fence. So the
  // delta below is as good as ever (the upload is not a full re-upload of the
  // workspace on every turn for as long as `du` is slow), and the prune is as good
  // as ever for everything but that repository's objects, which it must not take
  // as deleted -- it would remove a repository's saved history for a failed `du`.
  //
  // The listing is also what says how many files each repository really has, which
  // is what an upload pays for, and the agent was working between the measurement
  // and it: see `enforceListedGit`. What that leaves out is left out of everything
  // below, and joins the repositories the saved copy of which is kept.
  const held = enforceListedGit(listing.files, measured, gitLimits);
  const git = held.decision;
  const files = held.files;
  const report = gitReport(git, gitLimits, "/workspace");
  const gitResult: Pick<SyncWorkspaceResult, "git"> = report ? { git: report } : {};
  const pruneExempt = gitPruneExempt(git, "/workspace");
  if (git !== measured) excludeArgs = `${findExcludeArgs(s3Excludes())} ${gitFindArgs(git)}`;
  if (!listing.trusted) {
    logger.warn(
      { sessionId, s3Prefix, reason: listing.reason, listed: listing.files.length },
      "s3.sync.listing_untrusted",
    );
    // A listing that did not parse and yielded nothing is not an empty
    // workspace; see WorkspaceListingUntrusted for what reporting it as one
    // costs, and for what the failure path then does.
    if (!listing.files.length) {
      throw new WorkspaceListingUntrusted(listing.reason);
    }
  }
  // The listing's, not the upload's: a workspace whose only files are in
  // repositories left out has nothing to upload, and is not an empty one.
  if (!listing.files.length) {
    // A fenced, zero-exit listing with nothing in it: `find` walked /workspace
    // and there was nothing to find. The sandbox tearing down with /workspace
    // unmounted no longer reaches here -- `find` exits non-zero on a missing
    // directory, which is `find_exit_1` and refused above -- so this is a run
    // that genuinely produced no files. Still logged, because the user will read
    // it as artifacts that went missing and the correlation is worth having.
    logger.warn({ sessionId, s3Prefix }, "s3.sync.empty_workspace");
    // With what was left out, which is the reason when the only thing the workspace
    // holds is a repository over a bound: the listing never saw it.
    return { uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true, ...gitResult };
  }
  if (files.length) await logUploadManifestToHandsLog(hands, sessionId, s3Prefix, files);

  // Only what changed since the last sync that landed, when the sandbox can say;
  // everything otherwise. `files` stays the authority for what exists, so the
  // prune below is exactly what it was. Only for a listing that proved itself: a
  // doubtful one is uploaded whole, as before, and decides nothing about what is
  // already in S3.
  //
  // A doubtful listing also takes the record away before anything is uploaded:
  // the upload puts objects under the prefix the record does not name, and a
  // later prune by that record would never delete them.
  //
  // A sandbox whose restore failed holds part of what the prefix has, beside what
  // it started with (a fresh clone, say) under the same names, and its listing is
  // complete for the sandbox and wrong about the session. Its save only adds:
  // files the prefix has no object for go up, nothing is replaced, and the prune
  // below does not run -- run, it deleted every file the restore had not brought
  // back. It keeps no record either, since what it leaves out is not in S3 as it
  // is here. See RESTORE_HOLD_PATH.
  const restoreHeld = await isRestoreHeld(hands, sessionId);
  if (!listing.trusted || restoreHeld) await invalidateSyncManifest(hands, s3Prefix);
  const delta = listing.trusted && !restoreHeld
    ? await planUploadDelta(hands, s3Prefix, files, excludeArgs)
    : null;
  let pending = delta ? delta.pending : files;
  const unchanged = delta?.unchanged ?? 0;
  let withheld = 0;
  if (restoreHeld) {
    // Nothing the session has saved may be replaced. Into the session's own
    // prefix, that means only files it has no object for, and a prefix that cannot
    // be listed gets nothing. Into any other -- the in-flight checkpoint's -- it
    // means nothing at all: a failed terminal save copies that whole prefix over
    // the session's (`copyS3Prefix`), objects an earlier attempt left there
    // included. What that costs is the new files of a held sandbox whose terminal
    // save then fails as well; the held terminal save is what keeps them.
    const sessionPrefix = `users/${userId}/sessions/${sessionId}/`;
    let saved: Set<string> | null = null;
    if (s3Prefix === sessionPrefix) {
      saved = await listPrefixKeys(s3Prefix).catch((e: unknown) => {
        logger.warn({ sessionId, s3Prefix, err: (e as { message?: string })?.message ?? String(e) },
          "s3.sync.held_listing_failed");
        return null;
      });
    }
    pending = saved ? files.filter((f) => !saved.has(localPathToS3Key(f, s3Prefix))) : [];
    withheld = files.length - pending.length;
    logger.warn(
      { sessionId, s3Prefix, listed: files.length, adding: pending.length, withheld },
      "s3.sync.held_restore_incomplete",
    );
  }
  const heldResult: Pick<SyncWorkspaceResult, "withheld"> = restoreHeld ? { withheld } : {};
  let uploaded = 0;
  let lastFailures: UploadBatchResult["failed"] = [];

  // Reached with every pending file up -- which is also the case for a sync with
  // nothing pending, where deleted files still have to be pruned.
  const finishSynced = async (round: number): Promise<SyncWorkspaceResult> => {
    // Only once every file is up. A prune after a partial upload would be
    // deleting the old copy of something whose new copy did not arrive. Never
    // from a held sandbox (above).
    const prune = restoreHeld
      ? { deleted: 0, complete: false }
      : await pruneRemovedObjects(sessionId, s3Prefix, listing, pruneExempt, delta?.recorded ?? null)
        .catch((e: unknown) => {
          logger.warn(
            { sessionId, err: (e as { message?: string })?.message ?? String(e) },
            "s3.prune.failed",
          );
          return { deleted: 0, complete: false };
        });
    const pruned = prune.deleted;
    // After the prune, so a sync that dies in it leaves no manifest rather than
    // one claiming a state S3 was not left in. A repository left out of the
    // upload keeps objects the record does not name, so its sync cannot vouch for
    // the prefix either.
    await delta?.commit(prune.complete && files.length === listing.files.length);
    logger.info(
      { sessionId, round, totalUploaded: uploaded, unchanged, total: files.length, pruned, s3Prefix },
      "s3.synced",
    );
    return {
      uploaded, totalFiles: files.length, failedCount: 0, exhausted: false, empty: false,
      ...(delta ? { unchanged } : {}),
      ...gitResult,
      ...heldResult,
    };
  };

  if (pending.length === 0) return finishSynced(0);

  for (let round = 1; round <= MAX_UPLOAD_ROUNDS && pending.length > 0; round++) {
    const result = await uploadRound(
      hands,
      pending,
      s3Prefix,
      TAGGING_ENABLED ? WORKSPACE_TAG : undefined,
    );
    uploaded += result.ok.length;
    lastFailures = result.failed;
    if (result.failed.length === 0) return finishSynced(round);
    // A delete marks the session and, a moment later, destroys its sandbox. A sync
    // that began before the mark is mid-upload: its round fails because the sandbox
    // is gone, and every later round would fail the same way and end in
    // `s3.sync.exhausted`, at error level, for a session whose files nobody wants.
    // The entry check cannot see a delete that comes after it, so the mark is asked
    // again here, after a failed round.
    if (isSessionDeletedLocally(sessionId)) {
      logger.info(
        { sessionId, round, uploaded, failed: result.failed.length, s3Prefix },
        "s3.sync_stopped_session_deleted",
      );
      return sessionDeletedResult();
    }
    logger.warn(
      { sessionId, round, ok: result.ok.length, failed: result.failed.length, sample: result.failed.slice(0, 3) },
      "s3.sync.round_failed",
    );
    pending = result.failed.map(f => f.path);

    // Method A: on S3 write backpressure (503 SlowDownWrite / 429), pause
    // before the next round with exponential backoff + jitter so we let the
    // throttle window drain instead of immediately re-hammering the same
    // saturated backend. Non-throttle failures keep the prior immediate-retry
    // behaviour (e.g. a 413 body-too-large is reshaped by sub-batching, not
    // by waiting).
    if (round < MAX_UPLOAD_ROUNDS && pending.length > 0 && isThrottleFailure(result.failed)) {
      const delayMs = throttleBackoffMs(round);
      logger.warn({ sessionId, round, delayMs, pending: pending.length }, "s3.sync.throttle_backoff");
      await sleep(delayMs);
    }
  }

  // Ran out of rounds with some files still failing — surface loudly so it's
  // not a silent data loss event.
  logger.error(
    { sessionId, uploaded, totalFailed: lastFailures.length, sample: lastFailures.slice(0, 5), s3Prefix },
    "s3.sync.exhausted",
  );
  return {
    uploaded,
    totalFiles: files.length,
    failedCount: lastFailures.length,
    exhausted: true,
    empty: false,
    ...(delta ? { unchanged } : {}),
    ...gitResult,
    ...heldResult,
  };
}

// ===== Download: S3 → sandbox (session rehydration) =====

interface DownloadBatchResult {
  ok: string[];
  failed: Array<{ path: string; status: number; error: string }>;
  total: number;
}

/** Returns true when rel points into a historical per-message archive dir
 *  (e.g. "claw-1776xxxxx/hyperloom/foo"), so current-workspace listing skips it. */
function isArchiveRelPath(rel: string): boolean {
  if (!rel.startsWith("claw-")) return false;
  const slash = rel.indexOf("/");
  return slash > 5; // at least "claw-X/"
}

/**
 * Returns true when rel is something Brain or the platform put under the session
 * prefix, which a sandbox must therefore not be given back.
 *
 * `.hands-binary` is a stale bootstrap artifact. `.transcripts/` is Brain's
 * record of past runs: restored, every transcript would be poured into
 * `/workspace`, where the next `find` uploads them all again and the next
 * archive copies them -- so a session's transcripts would be squared with every
 * run. Transcripts already sitting in the flat location are deliberately not
 * named here, and the prune no longer spares them either: shape cannot tell one
 * from a `results.jsonl` a user's own run wrote, so neither filter guesses and
 * both leave them as the workspace files they became. `.deliveries/` is the
 * same as `.transcripts/`: written by Brain, never the sandbox's, and so is the code-change store
 * (`.code-changes/`), which the API and Brain write. `.skills/` is intentionally
 * NOT in this list; per-session skill state is restored from S3.
 */
function isInternalRelPath(rel: string): boolean {
  return rel === ".hands-binary" || rel.startsWith(TRANSCRIPT_PREFIX) || rel.startsWith(`${DELIVERY_DIR}/`)
    || isCodeChangeStorePath(rel);
}

/**
 * Objects under the session prefix that are not part of the workspace.
 *
 * The mirror of isPruneExempt on everything the two share, and both decide by
 * prefix: what a path is called says nothing about whose it is, so the only
 * files either filter claims are the ones under a directory the sandbox listing
 * is not allowed to reach -- see `WORKSPACE_EXCLUDES` for the half that keeps
 * that true. `.uploads/` and `.zip-cache/` are the deliberate asymmetry -- exempt
 * from the prune because they have their own expiry, restored because the user
 * put them there to be worked on.
 *
 * Getting this wrong in this direction is the expensive one: a prune that spares
 * a file the user deleted leaves an unwanted object in S3, while a restore that
 * skips a file the user created destroys it, with nothing left to recover from.
 */
export function isRestoreSkipped(rel: string): boolean {
  return isArchiveRelPath(rel) || isInternalRelPath(rel);
}

/** Every object key under `prefix`, paginated. */
async function listPrefixKeys(prefix: string): Promise<Set<string>> {
  const s3 = getS3Client();
  const keys = new Set<string>();
  let continuationToken: string | undefined;
  do {
    const resp = await s3.send(new ListObjectsV2Command({
      Bucket: S3_BUCKET, Prefix: prefix, ContinuationToken: continuationToken,
    }));
    for (const obj of resp.Contents || []) if (obj.Key) keys.add(obj.Key);
    continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

/** List all object keys under prefix, paginated, minus everything that belongs
 *  to another lifecycle. */
/** The keys to restore, and every path under the prefix a prune could delete. */
async function listCurrentWorkspaceKeys(s3Prefix: string): Promise<{ keys: string[]; prunable: string[] }> {
  const s3 = getS3Client();
  const keys: string[] = [];
  const prunable: string[] = [];
  let continuationToken: string | undefined;
  do {
    const resp = await s3.send(new ListObjectsV2Command({
      Bucket: S3_BUCKET, Prefix: s3Prefix, ContinuationToken: continuationToken,
    }));
    for (const obj of resp.Contents || []) {
      const k = obj.Key;
      if (!k) continue;
      const rel = k.slice(s3Prefix.length);
      if (!isPruneExempt(rel)) prunable.push(rel);
      if (isRestoreSkipped(rel)) continue;
      keys.push(k);
    }
    continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (continuationToken);
  return { keys, prunable };
}

/** What an entry adds to a batch's body: its JSON and the comma before it. */
const entryBytes = (e: unknown): number => Buffer.byteLength(JSON.stringify(e)) + 1;

/**
 * Split `items` into consecutive batches of at most `maxItems` entries and at
 * most `maxBytes` of their JSON, in order. An entry larger than `maxBytes` on
 * its own still goes, alone: refusing it here would only move the 413 from
 * Hands to this function, and the caller reports it as that one file's failure.
 */
export function chunkForHands<T>(items: readonly T[], maxItems: number, maxBytes: number): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = entryBytes(item);
    if (batch.length > 0 && (batch.length >= maxItems || bytes + size > maxBytes)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

type DownloadEntry = { local_path: string; presigned_url: string };

/** One `download_from_s3` call over entries already signed. */
async function downloadSubBatch(hands: HandsClient, files: DownloadEntry[]): Promise<DownloadBatchResult> {
  const failAll = (error: string): DownloadBatchResult => ({
    ok: [],
    failed: files.map((f) => ({ path: f.local_path, status: -1, error: error.slice(0, 200) })),
    total: files.length,
  });
  let raw: string;
  try {
    raw = await hands.callTool("download_from_s3", { files });
  } catch (e: unknown) {
    // A sandbox that cannot be reached, or does not answer, will not take the
    // next batch either: the restore stops here, as it did when it was one call.
    if (isHandsNetworkError(e) || isHandsToolTimeout(e)) throw e;
    // A batch refused on its own (a 413 after all, a tool error): its files are
    // the round's failures, which the next round sends again with fresh URLs.
    return failAll((e as { message?: string })?.message ?? String(e));
  }
  try {
    const parsed = JSON.parse(raw) as DownloadBatchResult;
    if (Array.isArray(parsed.ok) && Array.isArray(parsed.failed)) return parsed;
  } catch { /* fall through */ }
  return failAll("unparseable response");
}

/**
 * One download round: the keys in slices of DOWNLOAD_BATCH_SIZE, a few slices in
 * flight at once, each slice's URLs signed just before it is sent -- so no URL
 * waits behind the slices ahead of it long enough to expire -- and sent in as
 * many calls as keep each under DOWNLOAD_BATCH_MAX_BYTES (one, unless its paths
 * are very long). A call that fails fails only its own files, which the next
 * round sends again; every other call's files are restored.
 */
async function downloadRound(
  hands: HandsClient,
  keys: string[],
  s3Prefix: string,
): Promise<DownloadBatchResult> {
  const slices: string[][] = [];
  for (let i = 0; i < keys.length; i += DOWNLOAD_BATCH_SIZE) {
    slices.push(keys.slice(i, i + DOWNLOAD_BATCH_SIZE));
  }
  // One slot per slice, so the order of `ok` and `failed` does not depend on
  // which slice finished first.
  const results: DownloadBatchResult[][] = slices.map(() => []);
  let next = 0;
  // Set by the first call that throws; no worker sends anything after it.
  let stopped: { err: unknown } | null = null;
  const worker = async (): Promise<void> => {
    try {
      while (!stopped && next < slices.length) {
        const idx = next++;
        const files: DownloadEntry[] = [];
        for (const k of slices[idx]) {
          files.push({ local_path: `/workspace/${k.slice(s3Prefix.length)}`, presigned_url: await presignGet(k) });
        }
        for (const batch of chunkForHands(files, DOWNLOAD_BATCH_SIZE, DOWNLOAD_BATCH_MAX_BYTES)) {
          if (stopped) return;
          results[idx].push(await downloadSubBatch(hands, batch));
        }
      }
    } catch (err: unknown) {
      stopped ??= { err };
    }
  };
  // Connected before the workers start, so they do not all open the session at
  // once (HandsClient.connect shares one in flight anyway). A sandbox that cannot
  // be reached stops the restore here, as the first call would have.
  // (A stand-in without `connect` is already connected.)
  if (slices.length > 1) await (hands as Partial<Pick<HandsClient, "connect">>).connect?.();
  await Promise.all(
    Array.from({ length: Math.min(DOWNLOAD_BATCH_CONCURRENCY, slices.length) }, worker),
  );
  if (stopped) throw (stopped as { err: unknown }).err;
  const ok: string[] = [];
  const failed: DownloadBatchResult["failed"] = [];
  for (const r of results.flat()) {
    ok.push(...r.ok);
    failed.push(...r.failed);
  }
  return { ok, failed, total: keys.length };
}

/**
 * A restore that ran out of retries with files still missing. Thrown, like any
 * other restore failure, so the caller tells the user: the files that did not
 * come back are in S3 and not in /workspace. The message carries the first
 * failure's error (a 413, say), which is what the caller's reason is read from,
 * without the addresses in it (`withoutAddresses`).
 */
export class WorkspaceRestoreIncomplete extends Error {
  constructor(readonly restored: number, readonly total: number, readonly failed: number, firstError = "") {
    const first = withoutAddresses(firstError).slice(0, 200);
    super(`workspace restore incomplete: restored=${restored}/${total}, failed=${failed}${first ? `; first: ${first}` : ""}`);
    this.name = "WorkspaceRestoreIncomplete";
  }
}

/**
 * Rehydrate a freshly-created sandbox with the "current" S3 workspace state
 * (top-level files, excluding historical claw-<mid> archive subdirs). Called
 * after ensureHands creates a new workload; skipped when reusing an existing
 * one. Failures are retried up to MAX_UPLOAD_ROUNDS with freshly signed URLs.
 *
 * Throws when the workspace was not restored in full: the listing failed, a
 * download call failed (a 413 from Hands, an unreachable sandbox), or files were
 * still missing after the last round (WorkspaceRestoreIncomplete). Before it
 * throws, the sandbox is held (`holdAfterFailedRestore`), so no later save
 * from it deletes the files that are in S3 and not in /workspace.
 */
export async function syncWorkspaceFromS3(
  hands: HandsClient,
  sessionId: string,
  userId: string,
  options?: { s3PrefixOverride?: string },
): Promise<number> {
  let restored: number;
  try {
    restored = await restoreWorkspaceFromS3(hands, sessionId, userId, options);
  } catch (e) {
    const message = (e as { message?: string })?.message ?? String(e);
    await holdAfterFailedRestore(hands, sessionId, message);
    logger.error({ sessionId, err: message.slice(0, 500) }, "s3.restore.failed_prune_held");
    throw e;
  }
  releaseRestoreHold(hands, sessionId);
  return restored;
}

async function restoreWorkspaceFromS3(
  hands: HandsClient,
  sessionId: string,
  userId: string,
  options?: { s3PrefixOverride?: string },
): Promise<number> {
  const s3Prefix = options?.s3PrefixOverride
    ?? `users/${userId}/sessions/${sessionId}/`;
  const listedAt = Date.now();
  const { keys, prunable } = await listCurrentWorkspaceKeys(s3Prefix);
  // Only once the workspace holds everything the listing found: then the
  // listing is also what the next sync's prune would have to list again.
  const seed = (): Promise<void> => seedSyncManifest(hands, s3Prefix, prunable, listedAt);
  if (!keys.length) {
    logger.info({ sessionId, s3Prefix }, "s3.restore.empty");
    await seed();
    return 0;
  }

  let pending = keys;
  let downloaded = 0;
  let lastFailures: DownloadBatchResult["failed"] = [];
  // Objects are files, so the directories a repository keeps empty did not come
  // back; see ensureGitSkeleton. Whatever was restored is a repository the user
  // expects to work, so this runs whether or not every file made it.
  const putBackGitDirs = (): Promise<void> =>
    ensureGitSkeleton(hands, "/workspace", keys.map((k) => k.slice(s3Prefix.length)));

  for (let round = 1; round <= MAX_UPLOAD_ROUNDS && pending.length > 0; round++) {
    const result = await downloadRound(hands, pending, s3Prefix);
    downloaded += result.ok.length;
    lastFailures = result.failed;
    if (result.failed.length === 0) {
      await putBackGitDirs();
      await seed();
      logger.info({ sessionId, round, totalDownloaded: downloaded, total: keys.length, s3Prefix }, "s3.restored");
      return downloaded;
    }
    logger.warn(
      { sessionId, round, ok: result.ok.length, failed: result.failed.length, sample: result.failed.slice(0, 3) },
      "s3.restore.round_failed",
    );
    // Map failed local_paths back to S3 keys for the next round.
    pending = result.failed.map(f => `${s3Prefix}${f.path.replace("/workspace/", "")}`);
  }

  logger.error(
    { sessionId, downloaded, totalFailed: lastFailures.length, sample: lastFailures.slice(0, 5), s3Prefix },
    "s3.restore.exhausted",
  );
  await putBackGitDirs();
  throw new WorkspaceRestoreIncomplete(downloaded, keys.length, lastFailures.length, lastFailures[0]?.error);
}

/**
 * Put the user's uploads into a sandbox that was not restored from S3.
 *
 * A file uploaded while the session's sandbox is up reaches S3 only, and the
 * restore above runs only into a new sandbox, so a turn that reuses the sandbox
 * would be told about a file /workspace/.uploads/ does not have. Every object
 * under `.uploads/` is offered with its size, and Hands fetches only the ones it
 * does not already hold at that size, so a sandbox that has them all costs one
 * listing. Returns how many objects were offered; failures are logged, not
 * thrown: a missing upload is the agent's to report, not a reason to fail a turn.
 */
export async function syncUploadsFromS3(
  hands: HandsClient,
  sessionId: string,
  userId: string,
): Promise<number> {
  const s3Prefix = `users/${userId}/sessions/${sessionId}/`;
  const s3 = getS3Client();
  const objects: Array<{ key: string; size: number }> = [];
  let continuationToken: string | undefined;
  do {
    const resp = await s3.send(new ListObjectsV2Command({
      Bucket: S3_BUCKET, Prefix: `${s3Prefix}.uploads/`, ContinuationToken: continuationToken,
    }));
    for (const obj of resp.Contents || []) {
      if (obj.Key) objects.push({ key: obj.Key, size: obj.Size ?? 0 });
    }
    continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (continuationToken);
  if (!objects.length) return 0;
  // In batches Hands accepts, each slice signed just before it is sent, as the
  // workspace restore sends them (downloadRound). A batch refused on its own, or
  // answered in a shape that does not parse, is reported like the whole offer used
  // to be without keeping the other batches from landing; a sandbox that cannot be
  // reached, or does not answer, ends the offer as the single call did.
  let failed: DownloadBatchResult["failed"] | null = [];
  for (let i = 0; i < objects.length; i += DOWNLOAD_BATCH_SIZE) {
    const signed: Array<{ local_path: string; presigned_url: string; size: number }> = [];
    for (const o of objects.slice(i, i + DOWNLOAD_BATCH_SIZE)) {
      signed.push({
        local_path: `/workspace/${o.key.slice(s3Prefix.length)}`,
        presigned_url: await presignGet(o.key),
        size: o.size,
      });
    }
    for (const batch of chunkForHands(signed, DOWNLOAD_BATCH_SIZE, DOWNLOAD_BATCH_MAX_BYTES)) {
      let parsed: DownloadBatchResult | null = null;
      try {
        parsed = JSON.parse(await hands.callTool("download_from_s3", { files: batch })) as DownloadBatchResult;
      } catch (e: unknown) {
        if (isHandsNetworkError(e) || isHandsToolTimeout(e)) throw e;
        logger.warn({ sessionId, offered: batch.length, err: (e as { message?: string })?.message ?? String(e) },
          "s3.uploads_sync.batch_failed");
      }
      if (parsed && Array.isArray(parsed.failed)) {
        failed?.push(...parsed.failed);
      } else {
        failed = null;
      }
    }
  }
  if (failed === null) {
    logger.warn({ sessionId, offered: objects.length }, "s3.uploads_sync.unparseable");
  } else if (failed.length) {
    logger.warn({ sessionId, offered: objects.length, failed: failed.length, sample: failed.slice(0, 3) },
      "s3.uploads_sync.failed");
  } else {
    logger.info({ sessionId, offered: objects.length }, "s3.uploads_synced");
  }
  return objects.length;
}

/**
 * One object's bytes, read by Brain itself (never by a sandbox): `null` when there is no such object, and
 * `"too_large"` when it holds more than `maxBytes`, which is then not read past the bound.
 */
export async function readObjectBounded(key: string, maxBytes: number): Promise<Buffer | null | "too_large"> {
  let got;
  try {
    got = await getS3Client().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === "NoSuchKey" || name === "NotFound") return null;
    throw err;
  }
  if (got.ContentLength != null && got.ContentLength > maxBytes) {
    (got.Body as { destroy?: () => void } | undefined)?.destroy?.();
    return "too_large";
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of got.Body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maxBytes) {
      (got.Body as { destroy?: () => void } | undefined)?.destroy?.();
      return "too_large";
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Write one object's bytes, by Brain itself (never by a sandbox). */
export async function writeObject(key: string, body: string | Uint8Array, contentType: string): Promise<void> {
  await getS3Client().send(new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: body, ContentType: contentType }));
}

// ===== Recovery: copy a checkpoint prefix back to the session prefix =====

/**
 * Server-side copy every object under `srcPrefix` to `dstPrefix` (preserving
 * the relative path). Used as a last-resort recovery when the post-exec
 * `syncWorkspaceToS3` call fails entirely (sandbox unreachable / 413 / etc.):
 * if a periodic in-flight checkpoint had been written earlier, we can still
 * surface those files at the session prefix so the user does not see an
 * empty /workspace despite a successful `exec_complete`.
 *
 * Returns the number of objects copied. Errors per-key are logged and
 * counted as failed; the function never throws — callers treat it as
 * best-effort.
 */
export async function copyS3Prefix(
  sessionId: string,
  srcPrefix: string,
  dstPrefix: string,
): Promise<{ copied: number; failed: number }> {
  const s3 = getS3Client();
  const keys = await listCurrentWorkspaceKeys(srcPrefix).then((l) => l.keys).catch((e: unknown) => {
    logger.warn({ err: e, sessionId, srcPrefix }, "s3.recover.list_failed");
    return [] as string[];
  });
  if (!keys.length) return { copied: 0, failed: 0 };

  let copied = 0;
  let failed = 0;
  const concurrency = 8;
  const queue = [...keys];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const key = queue.shift();
      if (!key) break;
      const rel = key.slice(srcPrefix.length);
      const dstKey = `${dstPrefix}${rel}`;
      try {
        const copySource = `/${S3_BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;
        await s3.send(new CopyObjectCommand({
          Bucket: S3_BUCKET, CopySource: copySource, Key: dstKey,
        }));
        copied++;
      } catch (e: unknown) {
        const msg = (e as { message?: string })?.message ?? String(e);
        logger.warn({ err: msg, sessionId, src: key, dst: dstKey }, "s3.recover.copy_failed");
        failed++;
      }
    }
  }));
  logger.info({ sessionId, srcPrefix, dstPrefix, copied, failed }, "s3.recovered");
  return { copied, failed };
}

// ===== Archive: S3-native per-message snapshot via CopyObject =====

/**
 * After a successful syncWorkspaceToS3, server-side copy the top-level objects
 * into a per-message archive prefix `claw-<messageId>/`. Zero body transfer
 * (S3 metadata op) — Brain just issues CopyObject calls. The current top-level
 * layout stays intact so v1-compatible /files endpoints keep working; the
 * archive coexists for historical traceability.
 *
 * Errors are logged but non-fatal (archive is a nice-to-have, not blocking).
 */
export async function archiveRunToS3(
  sessionId: string,
  userId: string,
  messageId: string,
): Promise<number> {
  if (!messageId) return 0;
  // Same reason as the sync above: an archive written now is written under a
  // prefix that has just been emptied on the way to deleting the session.
  if (isSessionDeletedLocally(sessionId)) {
    logger.info({ sessionId }, "s3.archive_skipped_session_deleted");
    return 0;
  }
  const s3Prefix = `users/${userId}/sessions/${sessionId}/`;
  const archivePrefix = `${s3Prefix}${messageId}/`;
  const s3 = getS3Client();
  const keys = await listCurrentWorkspaceKeys(s3Prefix).then((l) => l.keys).catch((e) => {
    logger.warn({ err: e, sessionId }, "s3.archive.list_failed");
    return [] as string[];
  });
  if (!keys.length) return 0;

  let ok = 0;
  let failed = 0;
  // Parallelism is fine — these are cheap metadata ops, and we're bounded by
  // the file count per run (usually tens, occasionally hundreds).
  const concurrency = 8;
  const queue = [...keys];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const key = queue.shift();
      if (!key) break;
      const rel = key.slice(s3Prefix.length);
      // Don't archive archive — skip any residual claw-<mid>/ keys defensively.
      if (isArchiveRelPath(rel)) continue;
      // Don't archive user-uploaded files — those have their own TTL managed by
      // the upload-sweeper; duplicating them into per-message archives would
      // leave copies that outlive the user's expiration intent.
      if (rel.startsWith(".uploads/")) continue;
      // Nor a repository's object store, which would be copied whole for every
      // message. The live prefix is what a restore reads, and the archive is a
      // record of what the run produced.
      if (hasGitComponent(rel)) continue;
      const dstKey = `${archivePrefix}${rel}`;
      try {
        // CopySource encoding: AWS expects each path segment percent-encoded,
        // but path separators (`/`) must remain literal. The previous one-shot
        // `encodeURIComponent + replace %2F` failed for keys containing
        // already-percent characters or non-ASCII bytes. Encode segment-by-
        // segment instead so `(`, ` `, `+`, multibyte UTF-8 etc. round-trip.
        const copySource = `/${S3_BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;
        await s3.send(new CopyObjectCommand({
          Bucket: S3_BUCKET,
          CopySource: copySource,
          Key: dstKey,
        }));
        ok++;
      } catch (e: any) {
        logger.warn({ err: e?.message || String(e), sessionId, src: key, dst: dstKey }, "s3.archive.copy_failed");
        failed++;
      }
    }
  }));

  if (failed > 0) {
    logger.warn({ sessionId, messageId, ok, failed, archivePrefix }, "s3.archive.partial");
  } else {
    logger.info({ sessionId, messageId, count: ok, archivePrefix }, "s3.archived");
  }
  return ok;
}
