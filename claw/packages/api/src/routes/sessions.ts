// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { connectionLost, db, type StatementRunner } from "../infra/db.js";
import { singleflightCreate, type FlightResult } from "../shared/singleflight.js";
import { loadUserEnvSnapshot } from "../crypto/user-env.js";
import { asJsonObject, dispatchTaskToBrain, newChatMessageId } from "../sessions/dispatch.js";
import { dropQueued } from "../sessions/steer.js";
import { submitSessionMessage } from "../sessions/submit-message.js";
import { CLAW_ASSISTANT_ENABLED, CLAW_ASSISTANT_FIRST_ACK_USERS, SESSION_SANDBOX_HOLD_MS, SESSION_SANDBOX_START_ENABLED } from "../config.js";
import { attendedViaOfRequest, parseChannelContext, preemptReportTurn, recordAssistantMessage } from "../assistant/inbound.js";
import { armFirstAck } from "../assistant/lookup-ack.js";
import { sessionRole } from "../assistant/role-profile.js";
import { actingTurnRefusalFor } from "../github-review/acting-turns.js";
import { checkSessionCreate } from "../github-review/acting-session.js";
import { REQUESTED_REVIEW_CONFIG_KEYS } from "../github-review/requested-by.js";
import { loadUserEnvForSession, withholdsSandboxKeys } from "../github-review/session-tools.js";
import {
  forceIdleAfterInterrupt, queuedMessageId, releaseSessionGateForTurn, stopSessionRuns, takeSessionGate,
} from "../tasks/chat-run.js";
import { kv, nc, sc } from "../infra/nats.js";
import { buildAnswerMessage, buildDecisionMessage } from "../sessions/decision-message.js";
import { getUser } from "../auth/middleware.js";
import { getAuthMethod } from "../auth/request-credential.js";
import { READ_ONLY_SERVICE_KEY, readOnlyServiceOf, readOnlySessionConfig } from "../auth/read-only-service.js";
import { keylessTurnRefusal } from "../auth/session-credentials.js";
import {
  canAccessSession,
  canAccessSessionAsOperator,
  canWriteSessionAsOperator,
  isAdmin,
  isSystemAdmin,
} from "../auth/models.js";
import { pluginLaunchable } from "../marketplace/plugins.js";
import { PluginGoneError } from "../marketplace/plugin-expiry.js";
import { getContextUsageSnapshot } from "../sessions/context-builder.js";
import { publicSessionRow } from "../events/redaction.js";
import { archiveSession, unarchiveSession } from "../sessions/archive.js";
import { getChangesPatch, getChangesSummary, type ChangesFailure } from "../sessions/changes-service.js";
import { parseSessionEffort, parseSessionModel } from "../sessions/session-model.js";
import { vetRequestMcpServers } from "../sessions/request-mcp-servers.js";
import {
  isCodeChangeStorePath,
  isUserEnvKeyAllowed,
  validateTopology, type EnvironmentTopology,
} from "@claw/protocol";
import { teardownSession, TeardownRefused } from "../sessions/teardown.js";
import { codeChangeSessionHoldsArtifacts } from "../code-changes/store.js";
import { metrics } from "../infra/metrics.js";
import { sessionWorkspacePrefix } from "../workspace/prefix.js";
import { releaseSessionRefs } from "../workspace/store.js";
import { workspaceSaving } from "../workspace/save-state.js";
import {
  acquireAdmissionLock, envAdmitLimits, sessionTreeShape, treeCeilingRefusal,
  type AdmissionAsk,
} from "../tasks/admission.js";
import { S3_BUCKET, UPLOAD_TTL_DAYS } from "../config.js";
import { getS3Client, S3_LIST_PAGE_KEYS } from "../infra/s3-client.js";
import type { S3Client } from "@aws-sdk/client-s3";
import { ListObjectsV2Command, GetObjectCommand, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";

import { ZipArchive } from "archiver";
import { Readable, PassThrough } from "node:stream";
import pino from "pino"
import { handsSessionKey, parseSandboxPlacement, parseSessionRepo, putTerminalHold } from "@claw/protocol";
import { toolsAllowlistProblem } from "../tasks/dags/admission.js";
import { sandboxWorkspaceRefusal } from "../tasks/sandbox-workspaces.js";

const logger = pino({ name: "sessions" });

interface SessionCreateRefusal {
  statusCode: number;
  response: { ok: false; error: string; reason?: string };
}

export interface NewSessionRow {
  sessionId: string;
  name: string;
  userId: string;
  mode: string;
  agentStatus: string;
  systemPrompt: string;
  config: Record<string, unknown>;
  parentSid: string | null;
  role: string;
  /**
   * The turn this row is born holding the gate for, or null when it is born
   * idle. Set together with `agentStatus: "running"` or not at all: a session
   * gated with no marker is one `releaseSessionGateIfLastRun` cannot hand back
   * once ownership is enforced, and it waits out `reapStuckSessions` instead.
   */
  gateMessageId?: string | null;
  /**
   * The model this session's turns ask for, or null/absent for the deployment's
   * default. Already validated by `parseSessionModel`: this is the write, not
   * the check.
   */
  model?: string | null;
  /** The reasoning effort this session's turns ask for, or null/absent for none. Already validated by `parseSessionEffort`. */
  effort?: string | null;
}

// A value rather than a boolean, carrying the parent it was issued for, so a
// witness cannot be reused for a parent other than the one authorised.
export interface ParentAuthorisation {
  /** The parent this witness authorises, or null when the create named none. */
  readonly parentSid: string | null;
}

/**
 * Write the session row, refusing to record a parent nobody authorised.
 *
 * The witness is required at the write, not only at the call sites: a child row
 * is what grants visibility of a parent's tree, so a path that wrote the link
 * having checked nothing would attach across tenants silently.
 */
export async function insertSessionRow(
  q: StatementRunner,
  row: NewSessionRow,
  parentAuth: ParentAuthorisation,
): Promise<void> {
  if (row.parentSid !== parentAuth.parentSid) {
    throw new Error("session.create.parent_not_authorised");
  }
  await q.query(
    `INSERT INTO claw_sessions
     (session_id, name, user_id, mode, agent_status, agent_gate_message_id, agent_id, system_prompt, status, config, parent_session_id, team_role, model, effort, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $10, 'agent_default', $6, 'active', $7::jsonb, $8, $9, $11, $12, NOW(), NOW())`,
    [
      row.sessionId, row.name, row.userId, row.mode, row.agentStatus,
      row.systemPrompt, JSON.stringify(row.config), row.parentSid, row.role,
      row.gateMessageId ?? null, row.model ?? null, row.effort ?? null,
    ],
  );
}

/**
 * Whether this caller may attach the child to the parent it named.
 *
 * Called on every create, so the request body never decides whether an
 * authorisation happens: "no parent was named" is an answer this returns.
 * Every other arm fails closed.
 */
export async function resolveParentAuthorisation(
  q: StatementRunner,
  parentSid: string | null,
  user: ReturnType<typeof getUser>,
): Promise<SessionCreateRefusal | ParentAuthorisation> {
  if (!parentSid) return { parentSid: null };
  if (!user) {
    return { statusCode: 401, response: { ok: false, error: "authentication required" } };
  }
  // `FOR KEY SHARE` holds the parent against a deletion committing before the
  // child does: a deletion locks the parent `FOR UPDATE` and then checks its
  // team members (the retention pass refuses a parent with a running member),
  // and a member inserted after that check would be missed. Waiting here instead
  // re-reads `deleted_at` once the deletion commits, so the create is refused.
  // Ordinary writes to the parent take a weaker lock and are not held up.
  const parent = (await q.query(
    "SELECT user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL FOR KEY SHARE",
    [parentSid],
  )).rows[0] as { user_id?: string | null } | undefined;
  if (!parent) return { statusCode: 404, response: { ok: false, error: "parent_session_not_found" } };
  if (!canWriteSessionAsOperator(parent.user_id, user)) {
    return { statusCode: 403, response: { ok: false, error: "parent_session_access_denied" } };
  }
  return { parentSid };
}

function isRefusal(
  result: SessionCreateRefusal | ParentAuthorisation,
): result is SessionCreateRefusal {
  return "statusCode" in result;
}

// The two shapes differ only in where the parent is read: a create that names
// a parent grows a tree somebody may be racing, so it takes the lock. Whether
// it also carries a first message is not the question -- a node the ceiling
// never saw is exactly the child idled into the tree that `sessionTreeShape`
// is written to bound, and it would be paid for later by every session in the
// tree, whose next turn is the one the ceiling finally refuses.
/**
 * `stillHeld` is the de-duplication lock, asked beside the INSERT rather than
 * only before this call. Everything in between -- a pool wait, the transaction,
 * the admission lock, the parent authorisation read -- is a round trip the lock
 * can be released during, and a create that goes ahead after that is the
 * duplicate session the lock exists to prevent: a competitor takes the same key,
 * caches its own result, and the retry gets a different session from the one
 * this request returned 200 for. It cannot be closed by asking more often --
 * the lock lives on another connection -- but asking it here rather than several
 * awaits earlier is the difference between a window the size of one statement
 * and one the size of the whole create.
 */
async function createSessionRow(
  row: NewSessionRow,
  parentSid: string | null,
  user: ReturnType<typeof getUser>,
  stillHeld?: () => boolean,
): Promise<SessionCreateRefusal | null> {
  if (parentSid) return admitParentedSessionCreate(parentSid, user, row, stillHeld);
  const parentAuth = await resolveParentAuthorisation(db, parentSid, user);
  if (isRefusal(parentAuth)) return parentAuth;
  if (stillHeld && !stillHeld()) return LOCK_LOST_REFUSAL;
  await insertSessionRow(db, row, parentAuth);
  return null;
}

/** The 503 a create takes when its de-duplication lock went away before the INSERT. */
const LOCK_LOST_REFUSAL: SessionCreateRefusal = {
  statusCode: 503,
  response: { ok: false, error: "lock_connection_lost" },
};

/**
 * The parent read, the tree decision and the INSERT are one transaction whose
 * first statement is the lock: outside it two child creates each read a tree the
 * other has already grown. The shape is prospective, and both bounds are checked
 * because a write that adds no level still adds a node.
 */
export async function admitParentedSessionCreate(
  parentSid: string,
  user: ReturnType<typeof getUser>,
  row: NewSessionRow,
  stillHeld?: () => boolean,
): Promise<SessionCreateRefusal | null> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    try {
      await acquireAdmissionLock(client);
      const parentAuth = await resolveParentAuthorisation(client, parentSid, user);
      if (isRefusal(parentAuth)) {
        await client.query("ROLLBACK");
        return parentAuth;
      }
      // The walk is what a tree ceiling costs, so a fleet that meters no tree
      // does not pay it: with no tree bound the ask below carries no run,
      // sandbox or GPU either, and the decision is a no-op on it.
      let ask: AdmissionAsk = { origin: "chat", newRunRoots: 0, sandboxes: 0, gpuNodes: 0 };
      const limits = envAdmitLimits();
      if (limits.treeMaxNodes > 0 || limits.treeMaxDepth > 0) {
        const shape = await sessionTreeShape(parentSid, client);
        ask = {
          ...ask,
          treeRootId: shape.rootId,
          treeNodeCount: shape.nodeCount + 1,
          treeDepth: shape.depth + 1,
        };
      }
      // The tree bounds and nothing else. This write adds a node, never a run:
      // asking the full decision would put it against the fleet's run, sandbox
      // and GPU ceilings, and an operator lowering ADMIT_HARD_RUNS below current
      // occupancy would then start refusing idle child-session setup that starts
      // no work -- while the same create with no parent still succeeded. A run
      // meets a run cap when it is dispatched.
      const refusal = treeCeilingRefusal(ask, limits);
      if (refusal) {
        await client.query("ROLLBACK");
        return {
          statusCode: 429,
          response: { ok: false, error: "admission_rejected", reason: refusal },
        };
      }
      // Rolled back like every other refusal in this block: returning from
      // inside the transaction would hand the connection back to the pool with
      // the transaction still open and the admission lock still held, which is
      // a lock every other create waits on.
      if (stillHeld && !stillHeld()) {
        await client.query("ROLLBACK");
        return LOCK_LOST_REFUSAL;
      }
      await insertSessionRow(client, row, parentAuth);
      await client.query("COMMIT");
      return null;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => { /* the throw below is the report */ });
      throw err;
    }
  } finally {
    client.release();
  }
}


// --- Zip download constants & state ---
//
// The zip-task flow is intentionally stateless across API replicas: every
// task writes a small marker object plus either the final zip or a failed
// sidecar under users/<uid>/sessions/<sid>/.zip-cache/. Any replica can
// answer poll/download by reading S3; no sticky sessions are required.

/** Folders larger than this are routed to the async zip-task flow. */
const ZIP_STREAM_MAX_BYTES = 500 * 1024 * 1024;
const ZIP_CACHE_PREFIX = ".zip-cache/";
const ZIP_MARKER_SUFFIX = ".json";
const ZIP_FAILED_SUFFIX = ".failed";
const ZIP_PRESIGN_EXPIRES_SEC = 3600;

/**
 * What `GET /v1/sessions/:id/files/*` tells a client to wait, in seconds, when a file is not there yet because the session's
 * workspace is still being saved. A save of a small workspace takes a second or two; a client that needs the file keeps
 * asking, at this pace or slower, for as long as the answer stays `workspace_saving`.
 */
const WORKSPACE_SAVING_RETRY_AFTER_SEC = 2;

// Internal prefixes hidden from /files listings + zip downloads:
//   .zip-cache  - presigned-zip artifacts produced by zip-task workers
//   .uploads    - user-uploaded inputs with their own TTL (upload-sweeper)
//   .skills     - runtime-resolved skill assets mirrored from marketplace /
//                 plugins; not user artifacts and would clutter the file list
//   .git        - a repository's object store, which the snapshot carries so
//                 unpushed commits survive a sandbox restart: thousands of
//                 files, none of them the user's artifacts
//   .deliveries - the copies `deliver_file` made, each served by its own route
//                 (routes/session-deliveries.ts); the original is in the listing
//   .code-changes - a code change's input files and artifacts, served by the
//                 task artifact routes (task-artifacts/routes.ts) by manifest name
//
// `.transcripts/` is deliberately absent. It is written by Brain rather than by
// the sandbox, so the sync treats it as internal -- but it is the user's record
// of what their run did, and it was downloadable from this listing for every
// release before it moved into a directory. Hiding it here would take a feature
// away as a side effect of a storage-layout change.
const INTERNAL_PREFIXES_RE = /(?:^|\/)(\.zip-cache|\.uploads|\.skills|\.git|\.deliveries|\.code-changes)\//;

/**
 * Whether an object under the session prefix is hidden from the user's files.
 *
 * Exported so the list can be asserted directly: which directories a user can
 * see is a product decision, and both call sites below are inside route handlers
 * that need S3, a database and an authenticated request before they are reached.
 */
export function isHiddenSessionFile(rel: string): boolean {
  return INTERNAL_PREFIXES_RE.test(rel);
}

const DELIVERY_SEGMENT_RE = /(?:^|\/)\.deliveries(?:\/|$)/;

/**
 * Where an uploaded file goes below `.uploads/`, from the filename its part was sent with: "" when that names no file.
 *
 * A relative path keeps its folders (a browser sends `File.webkitRelativePath` for a folder, and a channel puts each message's files
 * in a folder of their own). An absolute one says where the file is on the sender's disk, so only its name is kept. The route
 * refuses a returned path with `..` in it.
 */
export function uploadRelativePath(filename: string): string {
  const path = filename.replace(/\\/g, "/");
  const kept = /^(?:[A-Za-z]:)?\//.test(path) ? path.slice(path.lastIndexOf("/") + 1) : path;
  return kept.split("/").filter((s) => s !== "" && s !== ".").join("/");
}

/**
 * Whether a path or object key is a delivered copy. Those are served by their
 * own route to a signed-in owner only (routes/session-deliveries.ts), and by no
 * file route: here the owner's key is enough, and the sandbox holds that key.
 * Asked of the whole key, so a folder download of a parent cannot include them.
 */
export function isDeliveryPath(pathOrKey: string): boolean {
  return DELIVERY_SEGMENT_RE.test(pathOrKey);
}

function zipKeyFor(sessionPrefix: string, taskId: string): string {
  return `${sessionPrefix}${ZIP_CACHE_PREFIX}${taskId}.zip`;
}

function zipTaskMarkerKeyFor(sessionPrefix: string, taskId: string): string {
  return `${sessionPrefix}${ZIP_CACHE_PREFIX}${taskId}${ZIP_MARKER_SUFFIX}`;
}

interface ZipTaskMarker {
  session_id: string;
  task_id: string;
  zip_name: string;
  total_files: number;
  total_size: number;
  created_at_ms: number;
}

/**
 * Fetch a session row, enforcing that the caller may reach that session.
 *
 * A session carries the creator's prompts, workspace layout and sandbox
 * identifiers, so these routes are closed to other tenants. Admins are allowed
 * through as platform operators; the stricter creator-only rule (no admin
 * bypass) still applies to rename / send-message / delete below. Rows with a
 * null `user_id` are legacy pre-auth sessions and stay readable.
 *
 * Pass `{ write: true }` on routes that mutate the workspace, which additionally
 * refuses `system-admin-readonly`.
 *
 * On denial the reply is already sent and `null` is returned, so callers do:
 *
 *     const row = await requireSessionRow(req, reply, sessionId);
 *     if (!row) return reply;
 */
async function requireSessionRow(
  req: FastifyRequest,
  reply: FastifyReply,
  sessionId: string,
  opts: { write?: boolean } = {},
): Promise<Record<string, any> | null> {
  const row = (await db.query(
    "SELECT * FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL",
    [sessionId],
  )).rows[0];
  if (!row) {
    reply.status(404).send({ ok: false, error: "session not found" });
    return null;
  }
  const allowed = opts.write
    ? canWriteSessionAsOperator(row.user_id, getUser(req))
    : canAccessSessionAsOperator(row.user_id, getUser(req));
  if (!allowed) {
    reply.status(403).send({
      ok: false,
      error: opts.write
        ? "only the session creator or a system-admin can modify this session"
        : "only the session creator or an admin can access this session",
    });
    return null;
  }
  return row;
}

/**
 * Same access check as {@link requireSessionRow}, resolving the session's S3
 * workspace prefix for the file / zip / upload routes.
 */
async function requireSessionScope(
  req: FastifyRequest,
  reply: FastifyReply,
  sessionId: string,
  opts: { write?: boolean } = {},
): Promise<{ sessionPrefix: string } | null> {
  const row = await requireSessionRow(req, reply, sessionId, opts);
  if (!row) return null;
  // Through the same builder the delete uses, because a prefix these routes
  // write to and the teardown does not address is a session whose files outlive
  // it. The column goes in as it is: the builder resolves a blank owner itself,
  // so resolving it here first would only be asking the same question twice.
  return { sessionPrefix: sessionWorkspacePrefix(row.user_id, sessionId) };
}

type ZipStatus =
  | { status: "ready"; marker: ZipTaskMarker; zipKey: string; zipSize?: number; expiresAt: string }
  | { status: "failed"; marker: ZipTaskMarker; error: string }
  | { status: "processing"; marker: ZipTaskMarker }
  | { status: "missing" };

function isS3NotFound(err: any): boolean {
  return err?.$metadata?.httpStatusCode === 404 || err?.name === "NoSuchKey" || err?.name === "NotFound";
}

async function writeZipTaskMarker(
  s3: S3Client,
  sessionPrefix: string,
  marker: ZipTaskMarker,
): Promise<void> {
  await s3.send(new PutObjectCommand({
    Bucket: S3_BUCKET,
    Key: zipTaskMarkerKeyFor(sessionPrefix, marker.task_id),
    Body: JSON.stringify(marker),
    ContentType: "application/json",
    Tagging: "origin=zip-cache&ttl=1d",
  }));
}

/** Read the zip-task marker; absence means the task id is unknown or expired. */
async function readZipTaskMarker(
  s3: S3Client,
  sessionPrefix: string,
  taskId: string,
): Promise<ZipTaskMarker | null> {
  try {
    const obj = await s3.send(new GetObjectCommand({
      Bucket: S3_BUCKET,
      Key: zipTaskMarkerKeyFor(sessionPrefix, taskId),
    }));
    return JSON.parse(await streamToString(obj.Body as Readable)) as ZipTaskMarker;
  } catch (err: any) {
    if (isS3NotFound(err)) return null;
    throw err;
  }
}

/**
 * Derive task state from S3 alone. The marker proves the task was scheduled;
 * the zip object signals readiness, and the failed sidecar signals failure.
 */
async function readZipStatus(
  s3: S3Client,
  sessionPrefix: string,
  taskId: string,
): Promise<ZipStatus> {
  const marker = await readZipTaskMarker(s3, sessionPrefix, taskId);
  if (!marker) return { status: "missing" };

  const zipKey = zipKeyFor(sessionPrefix, taskId);
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: S3_BUCKET, Key: zipKey }));
    return {
      status: "ready",
      marker,
      zipKey,
      zipSize: head.ContentLength ?? undefined,
      expiresAt: new Date(Date.now() + ZIP_PRESIGN_EXPIRES_SEC * 1000).toISOString(),
    };
  } catch (err: any) {
    if (!isS3NotFound(err)) throw err;
  }

  const failedKey = `${zipKey}${ZIP_FAILED_SUFFIX}`;
  try {
    const obj = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: failedKey }));
    const text = await streamToString(obj.Body as Readable);
    let error = "zip task failed";
    try { error = (JSON.parse(text)?.error as string) || error; } catch { /* keep default */ }
    return { status: "failed", marker, error };
  } catch (err: any) {
    if (!isS3NotFound(err)) throw err;
  }

  return { status: "processing", marker };
}

/** Collect a small S3 JSON object body into a UTF-8 string. */
async function streamToString(body: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString("utf-8");
}

/** Paginated ListObjectsV2 collecting all keys under a prefix. */
async function listS3KeysUnderPrefix(
  s3: S3Client,
  bucket: string,
  prefix: string,
): Promise<Array<{ key: string; size: number }>> {
  const entries: Array<{ key: string; size: number }> = [];
  let ct: string | undefined;
  do {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: ct, MaxKeys: S3_LIST_PAGE_KEYS }),
    );
    for (const obj of res.Contents || []) {
      if (!obj.Key || obj.Size === undefined || obj.Size <= 0) continue;
      const rel = obj.Key.slice(prefix.length);
      if (isHiddenSessionFile(rel) || isDeliveryPath(obj.Key)) continue;
      entries.push({ key: obj.Key, size: obj.Size });
    }
    ct = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (ct);
  return entries;
}

/**
 * Background: stream S3 objects into archiver, then upload the zip to S3.
 *
 * Stateless: POST writes the marker before this starts; this worker only
 * writes the resulting zipKey (success) or a failed sidecar (failure).
 */
async function runZipTask(args: {
  sessionId: string;
  taskId: string;
  sessionPrefix: string;
  entries: Array<{ key: string; size: number }>;
}): Promise<void> {
  const { sessionId, taskId, sessionPrefix, entries } = args;
  const s3 = getS3Client();
  const zipKey = zipKeyFor(sessionPrefix, taskId);
  try {
    const archive = new ZipArchive({ zlib: { level: 1 } });
    const passThrough = new PassThrough();
    archive.pipe(passThrough);

    const upload = new Upload({
      client: s3,
      params: {
        Bucket: S3_BUCKET,
        Key: zipKey,
        Body: passThrough,
        ContentType: "application/zip",
        Tagging: "origin=zip-cache&ttl=1d",
      },
    });

    const appendAll = (async () => {
      for (const entry of entries) {
        try {
          const obj = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: entry.key }));
          if (obj.Body) {
            const rel = entry.key.slice(sessionPrefix.length);
            archive.append(obj.Body as Readable, { name: rel });
          }
        } catch (e: any) {
          logger.warn({ err: e, key: entry.key, taskId }, "zip_task.skip_file");
        }
      }
      await archive.finalize();
    })();

    await Promise.all([appendAll, upload.done()]);

    logger.info({ taskId, sessionId, zipKey }, "zip_task.ready");
  } catch (e: any) {
    const errorMsg = e?.message || String(e);
    logger.error({ err: e, taskId, sessionId }, "zip_task.failed");
    try {
      await s3.send(new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: `${zipKey}${ZIP_FAILED_SUFFIX}`,
        Body: JSON.stringify({ error: errorMsg, ts: Date.now() }),
        ContentType: "application/json",
        Tagging: "origin=zip-cache&ttl=1d",
      }));
    } catch (sidecarErr: any) {
      logger.error({ err: sidecarErr, taskId, sessionId }, "zip_task.failed_sidecar_write_failed");
    }
  }
}

/** Map internal harness modes to V1-compatible display modes for frontend. */
function displayMode(mode: string): string {
  return mode.replace(/-harness$/, "");
}
function mapSessionForDisplay(row: Record<string, unknown>): Record<string, unknown> {
  const safe = publicSessionRow(row);
  if (safe.mode && typeof safe.mode === "string") {
    return { ...safe, mode: displayMode(safe.mode) };
  }
  return safe;
}

// ---------------------------------------------------------------------------
// Idempotency cache (claw_idempotency_keys)
//
// Used by endpoints whose retry can produce duplicate side effects (today only
// POST /v1/sessions when it also dispatches a first message).  Clients pass
// `Idempotency-Key: <opaque-string>` (typically a UUID generated client-side
// and reused for the lifetime of the user's intent).  We cache the verbatim
// `{status, response}` for 24h scoped by (user_id, route, key).
// ---------------------------------------------------------------------------
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_KEY_MAX_LEN = 200;
// Lock-wait budget for the per-key advisory lock. Sits above a normal create
// (incl. dispatch) so the common case still gets the lock, but bounds the wait
// so a wedged holder cannot pin a bulkhead connection forever. Must stay below
// statement_timeout (db.ts, 30s) so lock_timeout fires first.
const IDEM_LOCK_TIMEOUT_MS = Number(process.env.IDEM_LOCK_TIMEOUT_MS) || 15000;
// After lock_timeout, briefly poll the idempotency cache (holding NO connection)
// to catch a holder that finishes just after our wait expired, before failing
// transiently. Tries × interval bounds the extra latency on the slow path only.
export const IDEM_BUSY_POLL_MS = Number(process.env.IDEM_BUSY_POLL_MS) || 200;
export const IDEM_BUSY_POLL_TRIES = Number(process.env.IDEM_BUSY_POLL_TRIES) || 5;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// A (singleflight): in-process de-dup of concurrent same-key creates, keyed by
// `${userId}:${route}:${idemKey}`. The first request runs the create; all
// concurrent joiners on this pod await the same promise and touch NO DB
// connection, so a same-key retry storm cannot multiply connection usage. The
// entry is always removed in the leader's finally, bounding the map's size.
const inflightCreates = new Map<string, Promise<FlightResult>>();

export interface IdempotencyHit {
  statusCode: number;
  response: unknown;
}

interface QueryRunner {
  query: typeof db.query;
}

export interface IdempotencyLock {
  client: PoolClient;
  lockScope: string;
  key: string;
}

export function extractIdempotencyKey(req: { headers: Record<string, unknown> }): string | null {
  const raw = req.headers["idempotency-key"] ?? req.headers["Idempotency-Key"];
  if (typeof raw !== "string") return null;
  const k = raw.trim();
  if (!k || k.length > IDEMPOTENCY_KEY_MAX_LEN) return null;
  return k;
}

/**
 * True when the downstream client has already disconnected (DC) before we
 * reached this point. Under pool-queue backpressure a request is frequently
 * dequeued long after the caller gave up and reconnected with a retry, so the
 * expensive work it is about to do (workspace bring-up via dispatch) is wasted
 * and only deepens the cascade. Callers use this to bail out early and roll
 * back any half-applied state.
 */
function isClientGone(req: FastifyRequest): boolean {
  const raw = req.raw as unknown as { aborted?: boolean };
  return raw?.aborted === true || req.socket?.destroyed === true;
}

/**
 * Acquire the per-key advisory lock on the dedicated bulkhead pool (db.lockPool),
 * bounded by lock_timeout. Returns the held lock, or null when the wait timed out
 * (another in-flight request held it past the budget) so the caller can replay
 * the cache or fail transiently WITHOUT pinning a connection. Held until
 * releaseIdempotencyLock returns the pooled client.
 *
 * Taking it is not the same as keeping it: it is session-scoped, so the server
 * releases it the moment this connection's backend goes, and nothing the caller
 * does afterwards would notice. The caller checks `connectionLost` on this
 * client before it creates anything -- see execute() -- and again before it
 * writes the key's cache entry.
 */
export async function acquireIdempotencyLock(
  userId: string,
  route: string,
  key: string,
): Promise<IdempotencyLock | null> {
  const client = await db.lockPool.connect();
  const lockScope = `${userId}:${route}`;
  try {
    await client.query(`SET lock_timeout = ${IDEM_LOCK_TIMEOUT_MS}`);
    await client.query("SELECT pg_advisory_lock(hashtext($1), hashtext($2))", [lockScope, key]);
    return { client, lockScope, key };
  } catch (err) {
    client.release();
    // 55P03 = lock_not_available: lock_timeout fired. Treat as "busy" (null).
    if ((err as { code?: string })?.code === "55P03") return null;
    throw err;
  }
}

/** Release the per-key advisory lock and return the pooled client. */
export async function releaseIdempotencyLock(lock: IdempotencyLock): Promise<void> {
  try {
    await lock.client.query("SELECT pg_advisory_unlock(hashtext($1), hashtext($2))", [lock.lockScope, lock.key]);
    lock.client.release();
  } catch (err) {
    // Unlock failed: the advisory lock may still be held on this physical
    // connection. Destroy it (release with an error => not returned to the
    // pool) so a lingering lock can't force every future same-key acquire to
    // wait out lock_timeout on a poisoned connection.
    lock.client.release(err as Error);
  }
}

export async function readIdempotency(
  client: QueryRunner,
  userId: string,
  route: string,
  key: string,
): Promise<IdempotencyHit | null> {
  const row = (await client.query(
    "SELECT status_code, response FROM claw_idempotency_keys WHERE user_id = $1 AND route = $2 AND idem_key = $3 AND expires_at > NOW()",
    [userId, route, key],
  )).rows[0];
  if (!row) return null;
  return { statusCode: row.status_code as number, response: row.response };
}

/**
 * Put `run_id` back into a cached create response that was written before the
 * field existed.
 *
 * The cache holds a verbatim `{status, response}` for 24h, so for a day after
 * this deploys a replay can be answered out of an entry a handler wrote when
 * `data.message.run_id` was not part of the contract. Returning that entry
 * unchanged answers the replay with a shape the endpoint no longer promises --
 * and to the caller it is indistinguishable from a create that started no run,
 * which is the one thing this response is now supposed to settle.
 *
 * So the field is resolved rather than replayed: the id comes from the run row
 * the cached message actually opened, looked up by the message id that is in
 * the cached response. Nothing is minted here. A create that reached the cache
 * with a dispatched message has a `claw_tasks` row, and that row's id is the
 * answer; anything else would be a handle to a run nobody started, which is
 * worse than the omission it replaces.
 *
 * Tenancy is already established by the read that produced the hit:
 * `readIdempotency` matches on `user_id`, so the session named in the payload
 * is the caller's own and this lookup cannot reach another tenant's row.
 *
 * Two cases leave the response alone on purpose:
 *
 * - Anything that is not a 200 create-with-message. Cached 429/503 errors, and
 *   the no-message create whose `data` carries no `message` block at all, never
 *   named a run and must not start.
 * - A message id that resolves to no row. Deleting the session does not take
 *   the row with it -- teardown cancels it in place, and `claw_tasks` is never
 *   pruned -- so on a live database this is close to unreachable, and it is
 *   kept for the entry old enough to have been written before chat turns had
 *   rows at all. The queued path already establishes what this endpoint means
 *   by a missing `run_id`: no run to name. Reporting that is honest; inventing
 *   an id is not.
 *
 * Best-effort, like the save side: a lookup that throws leaves the replay
 * answering exactly what it answered before this existed, because a backfill
 * failing is not a reason to fail a create the client already completed once.
 * The cost is that two replays of one key can differ in this field alone while
 * a transient failure lasts -- the weaker promise, and the right one, because
 * the alternative is failing a request whose work is already done.
 */
async function backfillCachedRunId(
  client: QueryRunner,
  hit: IdempotencyHit,
): Promise<IdempotencyHit> {
  if (hit.statusCode !== 200) return hit;
  const response = hit.response as { data?: Record<string, unknown> } | null;
  const data = response?.data;
  if (!data || typeof data !== "object") return hit;
  const message = data.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== "object") return hit;
  if (message.run_id !== undefined && message.run_id !== null) return hit;
  const sessionId = data.session_id;
  const messageId = message.message_id;
  if (typeof sessionId !== "string" || typeof messageId !== "string") return hit;

  let runId: string | undefined;
  try {
    // One row is expected: a create mints `claw-<ms>` fresh per call
    // (sessions/dispatch.ts), so the pair is unique on this path -- the rows
    // that do share a `message_id` are the queued drain's `claw-pending-<id>`
    // replays, which no create response names. The ordering is a determinism
    // guard rather than a choice between candidates: whatever the database
    // holds, every replay of this key gets the same answer.
    // `idx_tasks_session` backs the scan, and a session holds few runs.
    runId = (await client.query(
      `SELECT task_id FROM claw_tasks
        WHERE session_id = $1 AND origin = 'chat' AND metadata->>'message_id' = $2
        ORDER BY created_at ASC, task_id ASC
        LIMIT 1`,
      [sessionId, messageId],
    )).rows[0]?.task_id as string | undefined;
  } catch (err) {
    logger.error({ err, sessionId, messageId }, "idempotency.run_id_backfill_failed");
    return hit;
  }
  if (!runId) return hit;

  return {
    statusCode: hit.statusCode,
    response: { ...response, data: { ...data, message: { ...message, run_id: runId } } },
  };
}

/**
 * Record this request's result under the key, unless the key already holds a
 * result worth more to the client than this one.
 *
 * WHAT DECIDES, AND WHY IT IS NOT "WHO GOT THERE FIRST"
 *
 * Two requests can be live on one key at once, and the drop that makes that
 * possible is the same drop the fallback exists for: the advisory lock is
 * session-scoped, so the server hands it away the instant a lock connection
 * goes, and from then on the request that lost it is still running -- it will
 * still create, still dispatch, still come here to write -- while another pod
 * takes the freed lock and does the same. Both read this key when it was empty.
 * Both arrive here. Neither can see the other, and the order the two statements
 * land in is decided by the network.
 *
 * So the conflict clause cannot be asked "did I get here first", because the
 * answer is noise. What it is asked instead is which of the two results is
 * still worth handing back, and for this endpoint that has a single durable
 * answer sitting in the row itself: a 2xx create response carries `session_id`
 * and `message.run_id`, and every failure this route caches carries neither.
 * That is a contract, not an observation -- `DispatchResult` gives no failing
 * kind a run id on purpose, `rejected` and `publish_failed` have already rolled
 * their session row back, and `publish_unknown`'s body names nothing a caller
 * could come back for. A cached 2xx is therefore the only handle anyone has on
 * work that exists; a cached failure is a record that names nothing.
 *
 * Which is not the same as a record that nothing exists, and the difference is
 * `publish_unknown`: its session row stands and its run may be executing. The
 * rule below turns on what the client can come back FOR, not on what the system
 * is left holding -- an unnameable run is a leak for the sweeps to find, and
 * overwriting the key that names a real one would add a second.
 *
 * Hence the rule, in one line: a success may take the key from a failure, and
 * nothing else may take the key from anything.
 *
 *   - failure landing on a success: refused. This is the round-N clobber -- a
 *     503 written over the 200 that names a live run would answer every later
 *     retry on the key with a failure while that run went on executing in its
 *     sandbox with nobody able to name it.
 *   - success landing on a failure: claimed. This is the same defect in the
 *     other order, and it is the same victim -- the request that actually
 *     created something. Refusing it leaves the key answering retries with a
 *     failure for a create that did not happen, in front of a run that did.
 *   - like on like: the incumbent keeps it. Two failures are worth the same to
 *     the client (neither names anything), and of two successes only one can be
 *     the key's answer; overwriting the first would orphan the run it names to
 *     no one's benefit, so the churn buys nothing. `lock_lost_before_create`
 *     refuses any request whose lock dropped BEFORE it created, which bounds
 *     when a second success can appear but does not make one rare: a single
 *     lost lock is enough to produce two 200s and two queued runs, reproduced
 *     against a real Postgres. The rule is what keeps the key pointing at one
 *     of them rather than at whichever finished last.
 *   - an expired row: claimed by anyone. `readIdempotency` refuses to replay
 *     it, so no client is holding it as a handle and the key is free again.
 *
 * WHY NOT LOCK OWNERSHIP
 *
 * The obvious rival rule -- the holder's write wins, a lockless write only
 * fills an empty slot -- is rejected twice over.
 *
 * It is wrong on the merits: the holder is not reliably the request that
 * created anything. Let the holder's dispatch fail and a lockless request's
 * succeed, and ownership hands the key to the 503 and orphans the live run. It
 * arbitrates the wrong thing, because what the client loses is never "the wrong
 * writer won", it is "the key stopped naming work that exists".
 *
 * And it cannot be evaluated here even where it would agree. There is no column
 * recording it and there could not be an honest one: a writer's belief that it
 * holds the lock is a `connectionLost` read taken before the statement, and the
 * server can release the lock in the gap between that read and this INSERT.
 * Storing it would put the read-then-act shape that produced every defect on
 * this path INTO the row, where it would outlive the request that was wrong.
 * Worse, it has no answer at all in the case the fallback was added for -- both
 * requests lockless, nobody to appeal to -- where it collapses to "whoever
 * wrote first", which is the rule being replaced.
 *
 * WHAT THIS STATEMENT READS, AND WHEN
 *
 * The decision reads nothing outside itself. `existing` and `EXCLUDED` are both
 * evaluated inside this one INSERT, under the row lock ON CONFLICT takes, and
 * against the latest committed version of the row -- so a same-key writer that
 * commits while we are in flight is seen by our comparison rather than missed
 * by it. There is no window between the read and the act, because they are the
 * same statement. `connectionLost` still runs in the caller, but only to pick
 * WHICH connection carries this write; a stale answer there costs a failed
 * statement on a dead backend, which the caller already catches, never a wrong
 * winner.
 *
 * That makes the outcome independent of arrival order, which is the property
 * the old rule lacked: "success beats failure" is a one-way upgrade and every
 * other pair is refused, so whichever order the two statements land in, the key
 * converges on the same row -- the first success if either request produced
 * one, otherwise the first failure.
 *
 * Returns whether this request's result is the one now stored.
 */
async function saveIdempotency(
  client: QueryRunner,
  userId: string,
  route: string,
  key: string,
  statusCode: number,
  response: unknown,
): Promise<boolean> {
  const claimed = await client.query(
    `INSERT INTO claw_idempotency_keys (idem_key, user_id, route, status_code, response, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, NOW() + ($6 || ' milliseconds')::interval)
     ON CONFLICT (user_id, route, idem_key) DO UPDATE SET
       status_code = EXCLUDED.status_code,
       response = EXCLUDED.response,
       created_at = NOW(),
       expires_at = EXCLUDED.expires_at
     WHERE claw_idempotency_keys.expires_at <= NOW()
        OR (claw_idempotency_keys.status_code >= 400 AND EXCLUDED.status_code < 400)`,
    [key, userId, route, statusCode, JSON.stringify(response), String(IDEMPOTENCY_TTL_MS)],
  );
  return (claimed.rowCount ?? 0) > 0;
}

/**
 * Cache the idempotency response without changing the primary request outcome.
 *
 * Written on the connection holding the key's lock, which is where every save
 * has gone -- unless that connection has dropped, in which case it goes out on
 * the main pool instead. Two different pools of different connections: the drop
 * is one backend's, and `db.query` is untouched by it.
 *
 * The fallback is not a nicety. This row IS what makes the client's retry a
 * replay, and a request that reaches here has already created the session and
 * dispatched its first turn. Losing the row loses the only handle anyone has on
 * that work: the retry misses the cache, takes the lock and creates a SECOND
 * session, while the first one's run goes on executing in its sandbox with no
 * caller left holding its id. The lock is already gone by the time this runs
 * (the server released it with the backend), so what the fallback recovers is
 * the record of a create that the lock no longer covers.
 *
 * Which does not make it a licence to assign. The same drop that sent this
 * write to the main pool freed the lock for another pod, whose create can have
 * finished and cached its own result in the meantime -- and, in the other
 * order, can still be mid-flight and about to. So what lands here is a claim:
 * `saveIdempotency` decides between this result and whatever the key holds at
 * the instant of the statement, and it decides on which of the two names work
 * that exists, not on which of them arrived first. A failure from this path
 * therefore takes the key only while nothing better is on it; a success takes
 * it even from a failure another request has already left there, which is the
 * case this fallback runs into most, because a create whose lock dropped is by
 * construction the one writing alongside somebody else.
 *
 * Refused either way, this request's own answer is the only handle on what it
 * created, so both refusals are logged -- but only one of them is a loss. A
 * failure refused by a live success is the rule working: the key names a run
 * that is executing and the client's retries will reach it. A success refused
 * by another success is a real orphan: two creates landed on one key, and the
 * session this one made is now reachable only through the 200 it is about to
 * return to its own caller.
 *
 * Best-effort either way: a create the client already completed is not failed
 * because the note about it did not land.
 */
export async function saveIdempotencyBestEffort(
  lock: IdempotencyLock,
  userId: string,
  route: string,
  key: string,
  statusCode: number,
  response: unknown,
): Promise<void> {
  let writer: QueryRunner = lock.client;
  const lost = connectionLost(lock.client);
  if (lost) {
    writer = db;
    logger.error(
      { userId, route, err: lost.message },
      "idempotency.lock_connection_lost_before_save (the server released this key's lock when "
      + "the connection dropped; saving the create's result on the main pool so the client's "
      + "retry replays it instead of creating a second session)",
    );
  }
  try {
    if (!await saveIdempotency(writer, userId, route, key, statusCode, response)) {
      const fields = { userId, route, statusCode, lockLost: !!lost };
      if (statusCode < 400) {
        logger.error(
          fields,
          "idempotency.success_not_stored (a concurrent request on this key had already "
          + "cached a create of its own, so this one's result was NOT stored; retries replay "
          + "that record and the session this request created is reachable only through the "
          + "answer it is returning now)",
        );
      } else {
        logger.warn(
          fields,
          "idempotency.failure_not_stored (this key already names a create that succeeded, "
          + "so this request's failure was NOT stored over it; retries replay that create "
          + "and this request's own answer stays with its own caller)",
        );
      }
    }
  } catch (err) {
    logger.error({ err, userId, route }, "idempotency.save_failed");
  }
}

// ---------------------------------------------------------------------------
// Session-level env validation (session-env-design.md §3.3).
// Returns a validated Record<string,string> or throws a reply error.
// ---------------------------------------------------------------------------
const SESSION_ENV_MAX_KEYS = 64;
const SESSION_ENV_MAX_VALUE_LEN = 4096;

function parseSessionEnv(
  raw: unknown,
): { ok: true; env: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, env: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "env must be a JSON object" };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > SESSION_ENV_MAX_KEYS) {
    return { ok: false, error: `env exceeds ${SESSION_ENV_MAX_KEYS} keys` };
  }
  const validated: Array<[string, string]> = [];
  for (const [k, v] of entries) {
    if (typeof v !== "string") continue;
    if (!isUserEnvKeyAllowed(k)) {
      return { ok: false, error: `env key '${k}' is not allowed` };
    }
    if (v.length > SESSION_ENV_MAX_VALUE_LEN) {
      return { ok: false, error: `env value for '${k}' exceeds ${SESSION_ENV_MAX_VALUE_LEN} bytes` };
    }
    validated.push([k, v]);
  }
  return { ok: true, env: Object.fromEntries(validated) };
}

// Brain-dispatch helper (dispatchTaskToBrain, DispatchInput, DispatchResult)
// now lives in ../session-dispatch.js — shared with
// routes/anthropic-managed-agents.ts. See that module for the implementation.

/** Min gap between two accepted terminal keepalives of one session. */
const SANDBOX_KEEPALIVE_MIN_GAP_MS = 10_000;
const sandboxKeepaliveLastAt = new Map<string, number>();

/**
 * The two registry reads/writes the sandbox routes make, behind a seam: `kv` is
 * a live binding the tests cannot substitute, and the routes' own behaviour
 * (owner check, gate, dispatch, throttle) is what they exercise.
 */
export const sandboxStartPorts = {
  /** Claim the session's sandbox for an open terminal. False when it could not be recorded. */
  async claim(sessionId: string): Promise<boolean> {
    try {
      await putTerminalHold(kv, sessionId, SESSION_SANDBOX_HOLD_MS);
      return true;
    } catch (err) {
      logger.warn({ sessionId, err: (err as Error)?.message }, "sandbox.terminal_claim_failed");
      return false;
    }
  },
  /** What the registry says about the session's sandbox; unreadable reads as not ready. */
  async readBinding(sessionId: string): Promise<{ ready: boolean; workloadId: string | null }> {
    try {
      const entry = await kv.get(handsSessionKey(sessionId));
      if (!entry || entry.operation === "DEL" || entry.operation === "PURGE" || entry.value.length === 0) {
        return { ready: false, workloadId: null };
      }
      const info = JSON.parse(new TextDecoder().decode(entry.value)) as { status?: string; workloadId?: string };
      const workloadId = typeof info.workloadId === "string" && info.workloadId ? info.workloadId : null;
      return { ready: info.status === "ready" && workloadId !== null, workloadId };
    } catch {
      return { ready: false, workloadId: null };
    }
  },
};

export async function registerSessionRoutes(app: FastifyInstance): Promise<void> {

  // --- Create Session ---
  //
  // Accepts an OPTIONAL `message` block; when present the endpoint
  // atomically (a) creates the session row, (b) flips agent_status to
  // 'running', and (c) dispatches the first task to Brain. On dispatch
  // failure the freshly-inserted session row is DELETED (strict rollback)
  // so the client never observes a "phantom" row that exists in the DB but
  // has no chat events / brain traffic.
  //
  // Idempotency: clients SHOULD pass `Idempotency-Key: <opaque>` so that
  // network-retry of "create + first message" does not produce duplicate
  // sessions. Cached responses are scoped by (user_id, route, key) for 24h.
  app.post("/v1/sessions", async (req, reply) => {
    const user = getUser(req);
    const userId = user?.userId ?? "default";
    const route = "POST /v1/sessions";
    const idemKey = extractIdempotencyKey(req);
    let idemLock: IdempotencyLock | null = null;

    const body = req.body as Record<string, unknown>;
    const { name, system_prompt, config: cfg, mode: reqMode, parent_session_id, team_role } = body;
    const sessionId = crypto.randomUUID();
    const mode = (reqMode as string) || "claw";
    const parentSid = (parent_session_id as string) || null;
    const role = (team_role as string) || "";
    const sessionConfig = cfg == null ? {} : asJsonObject(cfg);
    if (!sessionConfig) {
      return reply.status(400).send({ ok: false, error: "config must be a JSON object" });
    }
    const reservedConfigKeys = [
      "platform_key",
      "llm_api_key",
      "virtual_key",
      "sealed_credentials",
      "_server_managed_credentials",
      // Set below from the verified caller, never taken from the request.
      "acting_as_requester",
      // Who asked for a review of someone else, and the profile it runs with: written only by the review items
      // (`assistant/review-items.ts`), from the authenticated caller. A session made here that carried them would
      // pass for a review the acting user was asked to make.
      ...REQUESTED_REVIEW_CONFIG_KEYS,
      // Written below from the checked top-level `placement`, never taken from `config` unchecked.
      "placement",
      // Written only by the code-change routes (`code-changes/routes.ts`), after the input files are stored.
      "code_change",
      // Set below from the verified caller.
      READ_ONLY_SERVICE_KEY,
      // Written only by the Anthropic-compatible routes, whose turns take their workspace, resources and mounts from it as it stands: given
      // here, it would carry them past the checks a message makes.
      "primus_anthropic_compat",
    ];
    const suppliedReservedKey = reservedConfigKeys.find((key) =>
      Object.prototype.hasOwnProperty.call(sessionConfig, key)
    );
    if (suppliedReservedKey) {
      return reply.status(400).send({
        ok: false,
        error: `config.${suppliedReservedKey} is server-managed`,
      });
    }

    const readOnlyService = readOnlyServiceOf(user);
    if (readOnlyService !== null) Object.assign(sessionConfig, readOnlySessionConfig(readOnlyService));

    // The repository this session is bound to. Checked here, before any row or
    // run exists, so a malformed url or branch leaves nothing behind. The value
    // stays in `config` as the client sent it; every turn reads it from there and
    // Brain checks it once more before it builds a command out of it.
    const parsedRepo = parseSessionRepo(sessionConfig.repo);
    if (!parsedRepo.ok) {
      return reply.status(400).send({ ok: false, error: parsedRepo.error });
    }

    // Where the session's sandboxes may run: `placement.nodeLabels`, sent to SaFE as the
    // workload's customerLabels on every sandbox this session creates. Checked here, before
    // any row or run exists. Kept on the session (`config.placement`) because a sandbox is
    // rebuilt after an idle reclaim or a lost container, and every rebuild must keep it.
    // Absent, the config and every workload request are exactly what they were before.
    const parsedPlacement = parseSandboxPlacement(body.placement);
    if (!parsedPlacement.ok) {
      return reply.status(400).send({ ok: false, error: parsedPlacement.error });
    }
    if (parsedPlacement.placement) {
      sessionConfig.placement = parsedPlacement.placement;
    }

    // `acting_as`, `review_target`, `review_only`, the model and the effort, and for a session that acts as a user the person's own
    // credential: checked here, before any row or run exists, by the one function every create of such a session goes through.
    const checked = checkSessionCreate({ config: sessionConfig, model: body.model, effort: body.effort, user: user ?? null, method: getAuthMethod(req) });
    if (!checked.ok) {
      if (checked.log) logger.warn({ userId: user?.userId, method: getAuthMethod(req) ?? "none", clientId: user?.delegation?.clientId?.slice(0, 128) }, checked.log);
      return reply.status(checked.status).send({ ok: false, error: checked.error });
    }
    // A review of someone else's account is that person's work, made only by `POST /v1/assistant/reviews`, which checks their say and
    // their credentials and puts it on their board. Here a session may act only as its own creator, whatever else is switched on: a
    // session the requester owns would hold the other person's review tools outside every one of those checks.
    if (checked.actingAs !== null && user && checked.actingAs !== user.userId) {
      logger.warn({ userId: user.userId }, "github_review.acting_as_other_refused");
      return reply.status(403).send({
        ok: false, error: "acting_as_must_be_self",
        message: "a review of another person's account is asked with POST /v1/assistant/reviews",
      });
    }
    const sessionModel = checked.model;
    const sessionEffort = checked.effort;

    if (parentSid && !user) {
      return reply.status(401).send({ ok: false, error: "authentication required" });
    }

    // --- Parse optional message up-front so validation errors don't
    // leak a half-created session row.
    const firstMsgRaw = body.message;
    let firstMessage: {
      content: string;
      messageType: string;
      toolIds: number[];
      pluginId: number | undefined;
      requestImage: string | undefined;
      requestResource: Record<string, unknown> | undefined;
      requestTimeout: number | undefined;
      workspaceId: string | undefined;
      mcpServers: Record<string, Record<string, unknown>> | undefined;
    } | null = null;
    if (firstMsgRaw !== undefined && firstMsgRaw !== null) {
      if (typeof firstMsgRaw !== "object" || Array.isArray(firstMsgRaw)) {
        return reply.status(400).send({ ok: false, error: "message must be a JSON object" });
      }
      const fm = firstMsgRaw as Record<string, unknown>;
      const fmType = ((fm.messageType as string) || (fm.message_type as string) || "text").toLowerCase();
      if (fmType !== "text" && fmType !== "inject") {
        return reply.status(400).send({ ok: false, error: "message.messageType must be text|inject" });
      }
      const fmContent = (fm.content as string) || "";
      if (!fmContent) {
        return reply.status(400).send({ ok: false, error: "message.content required" });
      }
      const fmResourceRaw = fm.resource;
      if (fmResourceRaw !== undefined && !asJsonObject(fmResourceRaw)) {
        return reply.status(400).send({ ok: false, error: "message.resource must be a JSON object" });
      }
      const fmTimeoutRaw = fm.timeout;
      const fmTimeoutNum =
        fmTimeoutRaw !== undefined && fmTimeoutRaw !== null && String(fmTimeoutRaw).trim() !== ""
          ? Number(fmTimeoutRaw)
          : NaN;
      if (
        fmTimeoutRaw !== undefined && fmTimeoutRaw !== null && String(fmTimeoutRaw).trim() !== "" &&
        (!Number.isFinite(fmTimeoutNum))
      ) {
        return reply.status(400).send({ ok: false, error: "message.timeout must be a finite number" });
      }
      const fmImageRaw = fm.image;
      const fmRequestImage =
        typeof fmImageRaw === "string" && fmImageRaw.trim() !== "" ? fmImageRaw.trim() : undefined;
      const fmWorkspaceRaw = fm.workspaceId ?? fm.workspace_id;
      const fmWorkspaceId =
        typeof fmWorkspaceRaw === "string" && fmWorkspaceRaw.trim() !== "" ? fmWorkspaceRaw.trim() : undefined;
      const fmPluginRaw = fm.pluginId ?? fm.plugin_id;
      let fmPluginId: number | undefined;
      if (fmPluginRaw !== undefined && fmPluginRaw !== null && fmPluginRaw !== "") {
        const n = typeof fmPluginRaw === "number" ? fmPluginRaw : parseInt(String(fmPluginRaw), 10);
        if (Number.isFinite(n)) fmPluginId = n;
      }
      if (fmPluginId !== undefined && !(await pluginLaunchable(fmPluginId, user?.userId, user ? isAdmin(user) : false))) {
        return reply.status(404).send({ ok: false, error: "plugin_not_found" });
      }
      firstMessage = {
        content: fmContent,
        messageType: fmType,
        toolIds: (fm.tools as number[]) || (fm.tool_ids as number[]) || [],
        pluginId: fmPluginId,
        requestImage: fmRequestImage,
        requestResource: asJsonObject(fmResourceRaw),
        requestTimeout: Number.isFinite(fmTimeoutNum) ? Math.trunc(fmTimeoutNum) : undefined,
        workspaceId: fmWorkspaceId,
        mcpServers: undefined,
      };
      const vetted = await vetRequestMcpServers(fm.mcp_servers);
      if (!vetted.ok) return reply.status(400).send({ ok: false, error: `message.${vetted.error}` });
      firstMessage.mcpServers = vetted.servers;
      // The workspace the first turn's sandbox lands in must be one the deployment isolates.
      const refusedWorkspace = sandboxWorkspaceRefusal([fmWorkspaceId]);
      if (refusedWorkspace) return reply.status(400).send(refusedWorkspace);
    }

    const sessionEnvResult = parseSessionEnv(body.env);
    if (!sessionEnvResult.ok) {
      return reply.status(400).send({ ok: false, error: sessionEnvResult.error });
    }
    const sessionEnv = sessionEnvResult.env;

    // A first message is a turn, and a turn needs the caller's platform key (`keylessTurnRefusal`). Refused before the
    // idempotency lock and before any row, so nothing is left behind and a retry with a key is not answered from a cache.
    if (firstMessage !== null) {
      const keyless = keylessTurnRefusal(user);
      if (keyless) {
        logger.warn({ userId, clientId: user?.delegation?.clientId?.slice(0, 128) }, "session.turn_refused_no_platform_key");
        return reply.status(403).send(keyless);
      }
    }

    // A (singleflight): all DB-touching work + the advisory lock live in
    // execute(); every exit is normalized to {statusCode, response} so a joiner
    // can faithfully replay the leader's result without re-running side effects.
    const execute = async (): Promise<FlightResult> => {
      try {
        // Serialize all side effects for the same idempotency key. Without this
        // lock, two concurrent retries can both miss the cache and both dispatch.
        if (idemKey) {
          idemLock = await acquireIdempotencyLock(userId, route, idemKey);
          if (!idemLock) {
            // lock_timeout fired: the holder is slow/wedged and we did NOT pin a
            // connection. Briefly poll the cache (holding nothing) so a holder
            // that finishes just after our timeout still lets us replay its
            // result instead of forcing a client retry; only fail transiently
            // if it never publishes within the budget.
            for (let i = 0; i < IDEM_BUSY_POLL_TRIES; i++) {
              const busyHit = await readIdempotency(db, userId, route, idemKey);
              if (busyHit) return await backfillCachedRunId(db, busyHit);
              await sleep(IDEM_BUSY_POLL_MS);
            }
            return {
              statusCode: 503,
              response: {
                ok: false,
                error: "in_progress_timeout",
                message: "creation is taking longer than expected; please retry",
              },
            };
          }
          const hit = await readIdempotency(idemLock.client, userId, route, idemKey);
          if (hit) {
            // Replayed, not re-run -- but a hit written before `run_id` existed
            // is completed here rather than handed back a field short. See
            // backfillCachedRunId.
            return await backfillCachedRunId(idemLock.client, hit);
          }
        }

        // The last boundary at which this request can still change its mind.
        //
        // The lock above is a session-scoped advisory lock on `idemLock.client`,
        // and the server releases it the instant that backend goes -- so from a
        // drop onwards this request holds nothing, and a concurrent same-key
        // retry is free to take the lock and create a second session alongside
        // it. The request cannot notice on its own: everything below runs on the
        // main pool, which the drop does not touch. db.ts publishes the loss for
        // exactly this reason; honouring it is the caller's job, and honouring
        // it HERE is the whole of the choice. Nothing durable has been written
        // yet, so the request can end with no session, no run and no sandbox
        // behind it, and the client's retry does the create once, under a lock
        // that is really held.
        //
        // Deliberately not repeated after the dispatch, which is where the
        // shape stops matching `withLeaderLock`. A lease holder can be told it
        // is no longer the leader; a create cannot be un-created. Past this
        // point the session row exists and its first turn is a run in a live
        // sandbox, so a late 503 would report failure for work that is still
        // executing AND send the client to start a second one -- the opposite
        // of what this lock is for. What a late drop actually costs is the
        // idempotency record, and that is recovered rather than refused; see
        // saveIdempotencyBestEffort.
        // Asked again immediately before the insert, not only here: every
        // await between the two is another chance for the lock connection to
        // drop, and the answer is only useful while it is still true that
        // nothing has been created. Checking once at the top made the refusal
        // describe a state the request had already left -- a competitor could
        // take the same key and cache its own result during the env snapshot,
        // and this request would still create its session and return 200,
        // which is the duplicate the lock exists to prevent.
        const refuseIfLockLost = (): { statusCode: number; response: unknown } | null => {
          if (!idemLock) return null;
          const lost = connectionLost(idemLock.client);
          if (!lost) return null;
          logger.error(
            { userId, route, err: lost.message },
            "idempotency.lock_lost_before_create (the server released this key's lock when "
            + "the connection dropped, so this create is no longer de-duplicated against a "
            + "concurrent retry; refusing while nothing has been created)",
          );
          return {
            statusCode: 503,
            response: {
              ok: false,
              error: "lock_connection_lost",
              message: "creation lost its de-duplication lock; please retry",
            },
          };
        };
        const lostEarly = refuseIfLockLost();
        if (lostEarly) return lostEarly as { statusCode: number; response: Record<string, unknown> };

        // Snapshot user env BEFORE inserting the session so a snapshot failure
        // can short-circuit without leaving a row behind.
        // A session that acts as a user is sent none of its owner's stored variables (see `loadUserEnvForSession`); this one has no row to
        // be read from yet, and the config it is about to be written with is what decides.
        let userEnvSnapshot: Record<string, string> = {};
        if (firstMessage && !withholdsSandboxKeys(sessionConfig)) {
          userEnvSnapshot = await loadUserEnvSnapshot(db, userId, logger);
        }

        // Insert session (+ pre-flip to 'running' when message is present,
        // so the row is born consistent with its dispatch state). Single
        // INSERT: no transaction needed because there's no row to lock yet.
        //
        // "Consistent" has to include which turn holds the gate. The pre-flip
        // is the one path that gates a session without going through
        // `takeSessionGate`, so it is the one path that used to leave the
        // marker null -- and a null marker is not a row
        // `releaseSessionGateIfLastRun` can hand back once ownership is
        // enforced. The turn's own id is therefore minted here rather than
        // inside the dispatch, and the same one is handed to it.
        const firstMessageId = firstMessage ? newChatMessageId() : null;
        const initialStatus = firstMessage ? "running" : "idle";
        const newRow: NewSessionRow = {
          sessionId,
          name: (name as string || "").slice(0, 255),
          userId, mode, agentStatus: initialStatus,
          systemPrompt: (system_prompt as string || ""),
          config: sessionConfig,
          parentSid, role,
          gateMessageId: firstMessageId,
          model: sessionModel,
          effort: sessionEffort,
        };
        // A create with no parent grows no existing tree; every create that
        // names one adds a node to it, so it is decided against the ceiling
        // before the row is written.
        const refused = await createSessionRow(
          newRow, parentSid, user,
          () => !(idemLock && connectionLost(idemLock.client)),
        );
        if (refused) {
          return { statusCode: refused.statusCode, response: refused.response };
        }

        const dispMode = mode.replace(/-harness$/, "");

        // Fast path: no message; behaviour identical to the legacy contract.
        if (!firstMessage) {
          const response = {
            ok: true,
            data: {
              session_id: sessionId, name, user_id: userId, mode: dispMode,
              agent_status: "idle", parent_session_id: parentSid, team_role: role,
              model: sessionModel, effort: sessionEffort,
            },
          };
          if (idemKey && idemLock) await saveIdempotencyBestEffort(idemLock, userId, route, idemKey, 200, response);
          metrics.onSessionCreated("ok");
          return { statusCode: 200, response };
        }

        // A3: if the client already disconnected, skip the expensive dispatch
        // (workspace bring-up) and roll back the just-created row so we don't
        // strand a 'running' session with no task. The Idempotency-Key was not
        // persisted as a final result, so a genuine retry recreates cleanly.
        // Hard DELETE (not soft) for the same reason as the publish-failure
        // rollback below: the row was created in this request and never became
        // visible to any consumer, so there is no history worth soft-deleting.
        if (isClientGone(req)) {
          await db.query("DELETE FROM claw_session_events WHERE session_id = $1", [sessionId]);
          await db.query("DELETE FROM claw_sessions WHERE session_id = $1", [sessionId]);
          logger.warn({ sessionId, userId }, "session.create.client_gone_pre_dispatch");
          return { statusCode: 499, response: { ok: false, error: "client_closed_request" } };
        }

        // Combined path: dispatch the first message via the shared helper.
        // On publish failure we DELETE the just-inserted session row so the
        // client can safely retry (Idempotency-Key replays the 503 if reused).
        const dispatch = await dispatchTaskToBrain(
          {
            sessionId, userId, user,
            messageId: firstMessageId ?? undefined,
            content: firstMessage.content,
            messageType: firstMessage.messageType,
            toolIds: firstMessage.toolIds,
            pluginId: firstMessage.pluginId,
            requestImage: firstMessage.requestImage,
            requestResource: firstMessage.requestResource,
            requestTimeout: firstMessage.requestTimeout,
            workspaceId: firstMessage.workspaceId,
            mcpServers: firstMessage.mcpServers,
            capturedUserEnvSnapshot: userEnvSnapshot,
            capturedSessionEnv: sessionEnv,
            reconcileAction: "delete_created_session",
          },
          async () => {
            // Strict rollback: remove the session row + its UserMessage event
            // so no phantom row survives. Hard DELETE (not soft) is fine here
            // because the row was created in this same request and was never
            // visible to any other consumer (agent_status was 'running' the
            // whole time, so no SSE history fetch matched it).
            //
            // The workspace reference goes first, because it is the one piece of
            // this that outlives the row it belongs to: nothing else releases a
            // reference held by a session that no longer exists -- teardown only
            // runs for sessions someone can still delete -- and a workspace with
            // a live reference is one the collector keeps forever.
            //
            // Logged when it does not land, for the same reason: the row is
            // deleted rather than tombstoned, so a reference left behind here has
            // no session row for the idle sweep to join against and no later pass
            // reaches it. This line is the only notice anyone gets that a
            // workspace is being kept for a session that never existed.
            if (await releaseSessionRefs(sessionId) === "failed") {
              logger.error({ sessionId, userId }, "session.create.rollback_ref_release_failed");
            }

            await db.query("DELETE FROM claw_session_events WHERE session_id = $1", [sessionId]);
            await db.query("DELETE FROM claw_sessions WHERE session_id = $1", [sessionId]);
          },
        );
        if (dispatch.kind === "publish_failed" || dispatch.kind === "publish_unknown") {
          // An unknown verdict runs no rollback, so the session outlives this 503.
          // A settled failure deleted its row; counting it would name no session.
          if (dispatch.kind === "publish_unknown") metrics.onSessionCreated("ok");
          const errResp = { ok: false, error: "task dispatch failed", detail: dispatch.error?.message };
          if (idemKey && idemLock) await saveIdempotencyBestEffort(idemLock, userId, route, idemKey, 503, errResp);
          return { statusCode: 503, response: errResp };
        }
        if (dispatch.kind === "rejected") {
          const errResp = { ok: false, error: "admission_rejected", reason: dispatch.reason };
          if (idemKey && idemLock) await saveIdempotencyBestEffort(idemLock, userId, route, idemKey, 429, errResp);
          return { statusCode: 429, response: errResp };
        }

        // Soft-limit overflow and a doorbell a full replica acked look the
        // same to the caller: accepted, session running. The row sits at
        // `queued` either way; advertising a queue position only on the
        // admission path made the two waits look like different products.
        const okResp = {
          ok: true,
          data: {
            session_id: sessionId, name, user_id: userId, mode: dispMode,
            agent_status: "running", parent_session_id: parentSid, team_role: role,
            model: sessionModel, effort: sessionEffort,
            message: {
              message_id: dispatch.messageId,
              dispatched: true,
              // The run this message opened, which is the handle `/v1/runs`
              // answers to. Saved with the rest of the response under the
              // idempotency key, so a replayed create names the same run rather
              // than sending the caller looking for a second one.
              run_id: dispatch.runId,
            },
          },
        };
        if (idemKey && idemLock) await saveIdempotencyBestEffort(idemLock, userId, route, idemKey, 200, okResp);
        metrics.onSessionCreated("ok");
        return { statusCode: 200, response: okResp };
      } catch (err) {
        metrics.onSessionCreated("error");
        throw err;
      } finally {
        if (idemLock) await releaseIdempotencyLock(idemLock);
      }
    };

    // Run through the singleflight map only when an Idempotency-Key is present
    // (the unit of de-duplication). A joiner that would inherit the leader's 499
    // (leader aborted on ITS OWN disconnect) but is itself still connected
    // retries as a fresh attempt instead of wrongly reporting a closed request.
    // A (singleflight): collapse concurrent same-key creates on this pod into a
    // single execution so a retry storm cannot multiply DB/lock-pool usage. The
    // coordination (join, 499/exception retry, leader fallback) lives in the
    // unit-tested singleflightCreate helper.
    let result: FlightResult;
    if (idemKey) {
      const flightKey = `${userId}:${route}:${idemKey}`;
      result = await singleflightCreate(inflightCreates, flightKey, execute, () => isClientGone(req));
    } else {
      result = await execute();
    }
    return reply.status(result.statusCode).send(result.response);
  });

  // --- List Sessions (with A2A children inlined) ---
  // scope=all is restricted to admin (system-admin / system-admin-readonly);
  // any other user passing scope=all silently falls back to their own sessions.
  app.get("/v1/sessions", async (req, reply) => {
    const user = getUser(req);
    const userId = user?.userId ?? "default";
    const q = req.query as { scope?: string; limit?: string; offset?: string; status?: string } | undefined;
    const scope = q?.scope;
    // `status` filters by archive state: active (not archived), archived, or
    // all. Omitted means all, which is what this endpoint returned before the
    // filter existed, so existing callers see no change.
    const statusFilter = q?.status ?? "all";
    if (!["active", "archived", "all"].includes(statusFilter)) {
      return reply.status(400).send({ ok: false, error: "status must be active, archived or all" });
    }
    const wantAll = scope === "all" && !!user && isAdmin(user);

    // Pagination (project convention: limit/offset, mirrors /v1/resources).
    // Default 50, clamped to [1, 200]; offset >= 0. The idx_sessions_user
    // index (user_id, created_at DESC) backs the per-user page scan.
    const limit = Math.min(200, Math.max(1, Number(q?.limit) || 50));
    const offset = Math.max(0, Number(q?.offset) || 0);

    const statusSql = statusFilter === "active" ? " AND COALESCE(status, 'active') <> 'archived'"
      : statusFilter === "archived" ? " AND status = 'archived'" : "";
    const whereSql = (wantAll
      ? "deleted_at IS NULL"
      : "user_id = $1 AND deleted_at IS NULL") + statusSql;
    const whereParams: unknown[] = wantAll ? [] : [userId];

    const total = Number(
      (await db.query(
        `SELECT COUNT(*)::int AS n FROM claw_sessions WHERE ${whereSql}`,
        whereParams,
      )).rows[0]?.n ?? 0,
    );

    const rows = (await db.query(
      `SELECT * FROM claw_sessions WHERE ${whereSql} ORDER BY created_at DESC `
        + `LIMIT $${whereParams.length + 1} OFFSET $${whereParams.length + 2}`,
      [...whereParams, limit, offset],
    )).rows;

    const sessionIds = rows.map((r: any) => r.session_id);
    const childRows = sessionIds.length
      ? (await db.query(
          "SELECT * FROM claw_sessions WHERE parent_session_id = ANY($1) AND deleted_at IS NULL ORDER BY created_at",
          [sessionIds],
        )).rows
      : [];

    const childrenByParent = new Map<string, Record<string, unknown>[]>();
    for (const c of childRows) {
      const pid = c.parent_session_id as string;
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid)!.push(mapSessionForDisplay(c));
    }

    const data = rows.map((r: any) => {
      const session = mapSessionForDisplay(r);
      const children = childrenByParent.get(r.session_id);
      if (children?.length) (session as any).children = children;
      return session;
    });

    return { ok: true, data, pagination: { limit, offset, total } };
  });

  // --- Get Session (creator-only) ---
  app.get<{ Params: { id: string } }>("/v1/sessions/:id", async (req, reply) => {
    const row = await requireSessionRow(req, reply, req.params.id);
    if (!row) return reply;
    const session = mapSessionForDisplay(row);
    try {
      const kvEntry = await kv.get(handsSessionKey(req.params.id));
      if (kvEntry) {
        const info = JSON.parse(new TextDecoder().decode(kvEntry.value));
        if (info.workloadId) (session as any).sandbox_workload_id = info.workloadId;
        if (info.status) (session as any).sandbox_status = info.status;
        if (info.namespace) (session as any).sandbox_namespace = info.namespace;
      }
    } catch { /* KV lookup is best-effort */ }
    return { ok: true, data: session };
  });

  // --- Context Usage (creator-only) ---
  app.get<{ Params: { id: string } }>("/v1/sessions/:id/context-usage", async (req, reply) => {
    const row = await requireSessionRow(req, reply, req.params.id);
    if (!row) return reply;

    const usage = await getContextUsageSnapshot(row.session_id, row.user_id || "default");
    return { ok: true, data: usage };
  });

  // --- List child sessions (agent team members) — creator-only on the parent ---
  app.get<{ Params: { id: string } }>("/v1/sessions/:id/children", async (req, reply) => {
    const parent = await requireSessionRow(req, reply, req.params.id);
    if (!parent) return reply;
    const rows = (await db.query(
      "SELECT * FROM claw_sessions WHERE parent_session_id = $1 AND deleted_at IS NULL ORDER BY created_at",
      [req.params.id],
    )).rows;
    return { ok: true, data: rows.map(mapSessionForDisplay) };
  });

  // --- Update Session (rename, choose the model or the effort) ---
  //
  // Either field alone, or both. `name` is the old contract unchanged. `model`
  // is the model this session's turns ask the gateway for: a string sets it, null
  // clears it back to the deployment's default, and a turn reads it when it is
  // dispatched, so a change made while a turn runs takes effect from the next one.
  app.patch<{ Params: { id: string } }>("/v1/sessions/:id", async (req, reply) => {
    const sessionId = req.params.id;
    const user = getUser(req);
    const userId = user?.userId ?? "default";
    const body = (req.body ?? {}) as Record<string, unknown>;
    const wantsName = body.name !== undefined;
    const wantsModel = body.model !== undefined;
    const wantsEffort = body.effort !== undefined;
    const newName = ((body.name as string) || "").trim();
    // With no `model` or `effort` in the body this is exactly the rename it always was,
    // including its refusal of a blank name.
    if ((wantsName || (!wantsModel && !wantsEffort)) && !newName) {
      return reply.status(400).send({ ok: false, error: "name is required" });
    }
    let newModel: string | null = null;
    if (wantsModel) {
      const parsedModel = parseSessionModel(body.model);
      if (!parsedModel.ok) {
        return reply.status(400).send({ ok: false, error: parsedModel.error });
      }
      newModel = parsedModel.model;
    }
    let newEffort: string | null = null;
    if (wantsEffort) {
      const parsedEffort = parseSessionEffort(body.effort);
      if (!parsedEffort.ok) {
        return reply.status(400).send({ ok: false, error: parsedEffort.error });
      }
      newEffort = parsedEffort.effort;
    }

    const row = (await db.query(
      "SELECT session_id, user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL",
      [sessionId],
    )).rows[0];
    if (!row) return reply.status(404).send({ ok: false, error: "session not found" });
    // Creator-only, like send-message and delete: the same rule those two express
    // through canAccessSession, rather than a second inline copy of it. Choosing
    // the model is held to it as well -- it decides what the owner's key is spent
    // on, and the owner is the only one who can send a turn.
    if (!canAccessSession(row.user_id, userId) && !(!row.user_id && user && isSystemAdmin(user))) {
      return reply.status(403).send({
        ok: false,
        error: wantsModel || wantsEffort ? "only the session owner can update it" : "only the session owner can rename",
      });
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    if (wantsName) {
      params.push(newName.slice(0, 255));
      sets.push(`name = $${params.length}`);
    }
    if (wantsModel) {
      params.push(newModel);
      sets.push(`model = $${params.length}`);
    }
    if (wantsEffort) {
      params.push(newEffort);
      sets.push(`effort = $${params.length}`);
    }
    params.push(sessionId);
    const updated = (await db.query(
      `UPDATE claw_sessions SET ${sets.join(", ")}, updated_at = NOW() `
        + `WHERE session_id = $${params.length} AND deleted_at IS NULL RETURNING name, model, effort`,
      params,
    )).rows[0];
    // Deleted between the read above and the write: there is nothing to report.
    if (!updated) return reply.status(404).send({ ok: false, error: "session not found" });
    return {
      ok: true,
      data: { session_id: sessionId, name: updated.name, model: updated.model ?? null, effort: updated.effort ?? null },
    };
  });

  // --- Archive / unarchive (owner only; reversible, only flips `status`) ---
  for (const action of ["archive", "unarchive"] as const) {
    app.post<{ Params: { id: string } }>(`/v1/sessions/:id/${action}`, async (req, reply) => {
      const sessionId = req.params.id;
      const user = getUser(req);
      const row = (await db.query(
        "SELECT session_id, user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL",
        [sessionId],
      )).rows[0];
      if (!row) return reply.status(404).send({ ok: false, error: "session not found" });
      if (!canAccessSession(row.user_id, user?.userId ?? "default") && !(!row.user_id && user && isSystemAdmin(user))) {
        return reply.status(403).send({ ok: false, error: `only the session owner can ${action}` });
      }
      if (action === "archive") {
        const res = await archiveSession(sessionId);
        if (res === "running") {
          return reply.status(409).send({ ok: false, error: "session_running" });
        }
        if (res === "not_found") return reply.status(404).send({ ok: false, error: "session not found" });
      } else if (!await unarchiveSession(sessionId)) {
        return reply.status(404).send({ ok: false, error: "session not found" });
      }
      return { ok: true, data: { session_id: sessionId, status: action === "archive" ? "archived" : "active" } };
    });
  }

  // --- Send Message (V1/V2 split) ---
  app.post<{ Params: { id: string } }>("/v1/sessions/:id/messages", async (req, reply) => {
    const sessionId = req.params.id;

    const user = getUser(req);
    const userId = user?.userId ?? "default";
    const body = req.body as Record<string, unknown>;
    const messageType = ((body.messageType as string) || (body.message_type as string) || "text").toLowerCase();
    const content = (body.content as string) || "";
    const toolIds = (body.tools as number[]) || (body.tool_ids as number[]) || [];
    const pluginIdRaw = body.pluginId ?? body.plugin_id;
    let pluginId: number | undefined;
    if (pluginIdRaw !== undefined && pluginIdRaw !== null && pluginIdRaw !== "") {
      const n = typeof pluginIdRaw === "number" ? pluginIdRaw : parseInt(String(pluginIdRaw), 10);
      if (Number.isFinite(n)) pluginId = n;
    }
    // A new turn may not name a plugin that is gone, expired or not the caller's to use.
    if (pluginId !== undefined && !(await pluginLaunchable(pluginId, user?.userId, user ? isAdmin(user) : false))) {
      return reply.status(404).send({ ok: false, error: "plugin_not_found" });
    }
    const imageRaw = body.image;
    const requestImage =
      typeof imageRaw === "string" && imageRaw.trim() !== "" ? imageRaw.trim() : undefined;
    const requestResourceRaw = body.resource;
    if (requestResourceRaw !== undefined && !asJsonObject(requestResourceRaw)) {
      return reply.status(400).send({ ok: false, error: "resource must be a JSON object" });
    }
    const requestResource = asJsonObject(requestResourceRaw);
    const timeoutRaw = body.timeout;
    const timeoutNum =
      timeoutRaw !== undefined && timeoutRaw !== null && String(timeoutRaw).trim() !== ""
        ? Number(timeoutRaw)
        : NaN;
    if (timeoutRaw !== undefined && timeoutRaw !== null && String(timeoutRaw).trim() !== "" && Number.isNaN(timeoutNum)) {
      return reply.status(400).send({ ok: false, error: "timeout must be a number" });
    }
    if (!Number.isNaN(timeoutNum) && !Number.isFinite(timeoutNum)) {
      return reply.status(400).send({ ok: false, error: "timeout must be a finite number" });
    }
    const requestTimeout = Number.isFinite(timeoutNum) ? Math.trunc(timeoutNum) : undefined;
    // workspaceId == target K8s namespace for Brain's Sandbox workload. Same
    // travel path as pluginId: request body -> pending row -> NATS task.
    // Brain falls back to SANDBOX_NAMESPACE env when omitted.
    const workspaceIdRaw = body.workspaceId ?? body.workspace_id;
    const workspaceId =
      typeof workspaceIdRaw === "string" && workspaceIdRaw.trim() !== ""
        ? workspaceIdRaw.trim()
        : undefined;
    // Refused before anything is queued: the sandbox this message may open would
    // land in a workspace the deployment does not isolate (SANDBOX_ALLOWED_NAMESPACES).
    const refusedWorkspace = sandboxWorkspaceRefusal([workspaceId]);
    if (refusedWorkspace) return reply.status(400).send(refusedWorkspace);
    const vettedMcp = await vetRequestMcpServers(body.mcp_servers);
    if (!vettedMcp.ok) return reply.status(400).send({ ok: false, error: vettedMcp.error });
    const mcpServers = vettedMcp.servers;

    // What the run needs beyond a sandbox, declared rather than written into
    // the prompt as Hyperloom flags. Refused here rather than downgraded:
    // the failure this replaces is a misspelled flag that reads as a request
    // for one node, and answering a 400 is the whole point of the field.
    const topologyRaw = body.topology;
    let topology: EnvironmentTopology | undefined;
    if (topologyRaw !== undefined && topologyRaw !== null) {
      const checked = validateTopology(topologyRaw);
      if (!checked.ok) {
        return reply.status(400).send({ ok: false, error: checked.errors.join("; ") });
      }
      topology = checked.value;
    }

    const sessionEnvResult = parseSessionEnv(body.env);
    if (!sessionEnvResult.ok) {
      return reply.status(400).send({ ok: false, error: sessionEnvResult.error });
    }
    const sessionEnv = sessionEnvResult.env;

    // The tools this turn may use, enforced by Brain: exact names, or a prefix
    // ending in `*` such as `mcp__<server>__*`. Absent or empty is no restriction.
    const allowlistProblem = toolsAllowlistProblem(body.tools_allowlist);
    if (allowlistProblem) return reply.status(400).send({ ok: false, error: allowlistProblem });
    const toolsAllowlist = body.tools_allowlist as string[] | undefined;

    // V1-compatible control-channel messages share the /messages endpoint.
    // Handle them before the "content required" check that only applies to text.
    // Interrupt mutates another execution, so it follows the same owner/full
    // admin boundary as the dedicated control endpoint.
    if (messageType === "interrupt") {
      const row = (await db.query(
        "SELECT user_id, agent_status, agent_gate_message_id FROM claw_sessions "
        + "WHERE session_id = $1 AND deleted_at IS NULL",
        [sessionId],
      )).rows[0];
      if (!row) return reply.status(404).send({ ok: false, error: "session not found" });
      if (!canWriteSessionAsOperator(row.user_id, user)) {
        return reply.status(403).send({ ok: false, error: "access denied" });
      }
      // Before the stop, whose end sends the next queued message on.
      if (body.drop_queued === true) await dropQueued(sessionId, userId);
      // The forced-idle timer below would hand back a gate nothing cancelled.
      try {
        await stopSessionRuns(sessionId);
      } catch {
        return reply.status(503).send({ ok: false, error: "interrupt_not_recorded" });
      }
      // If Brain is running, set a timeout to force idle if exec_complete
      // doesn't arrive within 30s (e.g. Brain stuck in a2a_call HTTP fetch).
      if (row.agent_status === "running") {
        const sid = sessionId;
        // Captured now, not read when the timer fires: a turn armed for one
        // message must not idle a later one that took the gate in between.
        const gateOwner = (row.agent_gate_message_id ?? null) as string | null;
        setTimeout(async () => {
          try {
            const check = await db.query(
              "SELECT agent_status FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL",
              [sid],
            );
            if (check.rows[0]?.agent_status === "running") {
              const released = await forceIdleAfterInterrupt(sid, gateOwner);
              if (released) logger.warn({ sessionId: sid }, "interrupt.forced_idle_after_timeout");
              else logger.info({ sessionId: sid }, "interrupt.forced_idle_declined_live_lease");
            }
          } catch { /* ignore */ }
        }, 30_000).unref();
      }
      logger.info({ sessionId, userId }, "message.interrupt");
      return { ok: true, session_id: sessionId, accepted: true, interrupted: true };
    }

    if (messageType === "decision" || messageType === "answer") {
      // The answer to a pending tool-approval request (Brain's approval gate,
      // agent/hitl.ts) or to a question the model asked (ask_user_question).
      // Only a person who may write to the session can give it.
      const row = (await db.query(
        "SELECT user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL",
        [sessionId],
      )).rows[0];
      if (!row) return reply.status(404).send({ ok: false, error: "session not found" });
      if (!canWriteSessionAsOperator(row.user_id, user)) {
        return reply.status(403).send({ ok: false, error: "access denied" });
      }
      // In a session that acts as a user an approval is the person's say, not something the key a sandbox holds may give itself.
      const unattended = await actingTurnRefusalFor(req, sessionId);
      if (unattended) return reply.status(403).send({ ok: false, error: unattended });
      if (messageType === "answer") {
        const built = buildAnswerMessage(sessionId, userId, body);
        if (!built.ok) return reply.status(400).send({ ok: false, error: built.error });
        nc.publish(`decision.${sessionId}`, sc.encode(JSON.stringify(built.message)));
        return { ok: true, session_id: sessionId, action_id: built.message.action_id };
      }
      const built = buildDecisionMessage(sessionId, userId, body);
      if (!built.ok) return reply.status(400).send({ ok: false, error: built.error });
      nc.publish(`decision.${sessionId}`, sc.encode(JSON.stringify(built.message)));
      return { ok: true, session_id: sessionId, action_id: built.message.action_id, decision: built.message.decision };
    }

    // messageType: "text" | "inject" | "steer" | default → require content.
    // "steer" queues the same way, and the running turn may read it before it ends (sessions/steer.ts).
    // For "inject" we fall through to the normal path; if the agent is busy it
    // queues into claw_pending_messages (next-turn semantics); if idle it dispatches immediately.
    if (!content) return reply.status(400).send({ ok: false, error: "content required" });

    // A message is a turn, and a turn needs the caller's platform key (`keylessTurnRefusal`): refused before the gate is taken, so
    // that nothing is written or queued under an empty key.
    const keyless = keylessTurnRefusal(user);
    if (keyless) {
      logger.warn({ sessionId, userId, clientId: user?.delegation?.clientId?.slice(0, 128) }, "session.turn_refused_no_platform_key");
      return reply.status(403).send(keyless);
    }

    // Files the client names beside the text (`channel_context.files`). An assistant's router and observer turns are given theirs
    // by their role (assistant/role-profile.ts), so theirs are not put in the prompt here as well.
    const namedFiles = parseChannelContext(body.channel_context).files;
    const role = CLAW_ASSISTANT_ENABLED && namedFiles.length ? (await sessionRole(sessionId))?.role : undefined;
    const files = role === "router" || role === "observer" ? [] : namedFiles;

    // Lock, gate, queue or dispatch: all of it is `submitSessionMessage`, which is
    // also what a caller that is not an HTTP request goes through.
    let submitted: Awaited<ReturnType<typeof submitSessionMessage>>;
    try {
    submitted = await submitSessionMessage({
      sessionId, userId, user,
      content, messageType, toolIds, pluginId,
      requestImage, requestResource, requestTimeout, topology, toolsAllowlist,
      workspaceId, mcpServers, sessionEnv, files,
      // Every message to an assistant is a turn of its own: its role decides what the turn is given.
      steer: messageType === "steer" && !(CLAW_ASSISTANT_ENABLED && await sessionRole(sessionId)),
      isCancelled: () => isClientGone(req),
      // A turn in a session that acts as a user is the person's say, like creating it: the key a sandbox holds is the owner's own and
      // reaches this route, so it must not be able to put work in front of a model that holds the person's GitHub account.
      refuse: (tx) => actingTurnRefusalFor(req, sessionId, tx),
      // A message to the user's own assistant is written down with how it was authenticated, for the turn that answers it.
      ...(CLAW_ASSISTANT_ENABLED ? {
        accepted: (tx: PoolClient, messageId: string) => recordAssistantMessage(tx, {
          sessionId, messageId, userId, userName: user?.userName, content,
          attendedVia: attendedViaOfRequest(req),
          context: parseChannelContext(body.channel_context),
        }),
      } : {}),
    });
    } catch (err) {
      // The plugin went between the check above and the queue insert's hold.
      if (err instanceof PluginGoneError) return reply.status(404).send({ ok: false, error: "plugin_not_found" });
      throw err;
    }
    // A message to the person's assistant that has had no word CLAW_ASSISTANT_FIRST_ACK_MS from now is told "on it" by the server
    // (`assistant/lookup-ack.ts`), counted from now: a message queued behind a worker's report waits from here, not from its run.
    if (CLAW_ASSISTANT_ENABLED && CLAW_ASSISTANT_FIRST_ACK_USERS) {
      const firstAckId = submitted.kind === "dispatched" ? submitted.messageId
        : submitted.kind === "queued" && submitted.pendingId !== null ? queuedMessageId(submitted.pendingId) : null;
      if (firstAckId) armFirstAck(sessionId, firstAckId, undefined, {}, userId);
    }
    if (CLAW_ASSISTANT_ENABLED && submitted.kind === "queued" && submitted.drain === "awaiting_turn") {
      // What the user says next goes before a worker's report the assistant is still reading.
      await preemptReportTurn(sessionId).catch((err) => logger.warn({ err, sessionId }, "assistant.report_turn_preempt_failed"));
    }
    switch (submitted.kind) {
      case "session_not_found":
        return reply.status(404).send({ ok: false, error: "session not found" });
      case "not_owner":
        return reply.status(403).send({ ok: false, error: "only the session creator can send messages" });
      case "refused":
        return reply.status(403).send({ ok: false, error: submitted.reason });
      case "queued":
        // No `run_id`: what this call accepted is a queued message, and the run
        // row is opened later by the drain -- see docs/run-api.md. The message id
        // is already decided: it is the one the turn that runs it will carry.
        return {
          ok: true, session_id: sessionId, queued: true,
          ...(submitted.pendingId !== null ? { message_id: queuedMessageId(submitted.pendingId) } : {}),
        };
      case "client_gone":
        return reply.status(499).send({ ok: false, error: "client_closed_request" });
      case "dispatch_failed":
        return reply.status(503).send({ ok: false, error: "task dispatch failed", detail: submitted.error?.message });
      case "admission_rejected":
        return reply.status(429).send({ ok: false, error: "admission_rejected", reason: submitted.reason });
      case "dispatched":
        return {
          ok: true,
          session_id: sessionId,
          message_id: submitted.messageId,
          accepted: true,
          // Present exactly when this call opened a run row. The queued branch
          // above returns before this and carries no id on purpose: that message
          // is in `claw_pending_messages` and no run exists to name yet.
          run_id: submitted.runId,
        };
    }
  });

  // --- Start the session's sandbox without a turn (creator-only) ---
  //
  // The terminal and file panels need a sandbox, and a sandbox is otherwise
  // created lazily by the first tool call of a turn. Asking a person to prompt
  // the agent just to open a shell is the thing this removes. It does not
  // reimplement provisioning: it takes the session gate the way a message does
  // and dispatches a sandbox-only run (see `DispatchInput.sandboxOnly`), so the
  // sandbox is created or reused by the same code, with the same credentials
  // and the same admission, as a turn's.
  //
  // Concurrency is the gate's. A turn, or an earlier call of this route, that
  // is still holding the gate means a sandbox is already on its way: this call
  // dispatches nothing, which is what keeps two callers from making two.
  //
  // It also claims the sandbox for the terminal (see `terminal-hold.ts`), up
  // front, because the sandbox it starts is otherwise stopped when this very
  // run ends.
  app.post<{ Params: { id: string } }>("/v1/sessions/:id/sandbox", async (req, reply) => {
    if (!SESSION_SANDBOX_START_ENABLED) {
      return reply.status(404).send({ ok: false, error: "not found" });
    }
    const sessionId = req.params.id;
    const user = getUser(req);
    const userId = user?.userId ?? "default";
    const body = (req.body ?? {}) as Record<string, unknown>;
    // The caller's own lookup found nothing, so a binding on record is stale.
    const refresh = body.refresh === true;

    const client = await db.pool.connect();
    let dispatchUserEnv: Record<string, string> = {};
    let turnMessageId: string | null = null;
    try {
      await client.query("BEGIN");
      const lock = await client.query(
        "SELECT agent_status, user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL FOR UPDATE",
        [sessionId],
      );
      if (!lock.rows.length) {
        await client.query("ROLLBACK");
        return reply.status(404).send({ ok: false, error: "session not found" });
      }
      const row = lock.rows[0];
      // Creator only, no operator override: this spends the creator's quota and
      // credentials, which the admin read-access to sessions does not extend to.
      if (!canAccessSession(row.user_id, userId)) {
        await client.query("ROLLBACK");
        return reply.status(403).send({ ok: false, error: "only the session creator can start its sandbox" });
      }
      const binding = await sandboxStartPorts.readBinding(sessionId);
      const claimed = await sandboxStartPorts.claim(sessionId);
      if (!claimed) {
        await client.query("ROLLBACK");
        return reply.status(503).send({ ok: false, error: "sandbox claim not recorded" });
      }
      if (row.agent_status === "running") {
        // A turn (or an earlier start) holds the gate. Dispatching again is what
        // would make two sandboxes, so nothing is dispatched; and "busy" is not
        // "starting", because a turn that never calls a tool never opens one.
        // The caller asks again once the gate is free, which is idempotent.
        await client.query("ROLLBACK");
        return { ok: true, session_id: sessionId, state: binding.ready ? "running" : "busy", workload_id: binding.workloadId };
      }
      if (binding.ready && !refresh) {
        await client.query("ROLLBACK");
        return { ok: true, session_id: sessionId, state: "running", workload_id: binding.workloadId };
      }
      dispatchUserEnv = await loadUserEnvForSession(client, userId, sessionId, logger);
      turnMessageId = newChatMessageId();
      await takeSessionGate(sessionId, turnMessageId, client);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    const messageId = turnMessageId as string;
    const dispatch = await dispatchTaskToBrain(
      {
        sessionId, userId, user,
        content: "[sandbox start]", messageType: "text", toolIds: [], pluginId: undefined,
        requestImage: undefined, requestResource: undefined, requestTimeout: undefined, topology: undefined,
        workspaceId: undefined, mcpServers: undefined,
        capturedUserEnvSnapshot: dispatchUserEnv,
        capturedSessionEnv: {},
        messageId,
        sandboxOnly: true,
      },
      async () => { await releaseSessionGateForTurn(sessionId, messageId); },
    );
    if (dispatch.kind === "publish_failed" || dispatch.kind === "publish_unknown") {
      return reply.status(503).send({ ok: false, error: "task dispatch failed", detail: dispatch.error?.message });
    }
    if (dispatch.kind === "rejected") {
      return reply.status(429).send({ ok: false, error: "admission_rejected", reason: dispatch.reason });
    }
    const binding = await sandboxStartPorts.readBinding(sessionId);
    return reply.status(202).send({
      ok: true, session_id: sessionId, state: "starting", workload_id: binding.workloadId,
      message_id: dispatch.messageId, run_id: dispatch.runId,
    });
  });

  // --- Keep the sandbox for an open terminal (creator-only) ---
  //
  // A shell in the browser is not on the jobs roster that idle reclaim reads, so
  // without this the sandbox is reclaimed under an open terminal. The panel
  // calls it on a timer while it is open; a panel that goes away stops calling
  // and the claim lapses by itself.
  app.post<{ Params: { id: string } }>("/v1/sessions/:id/sandbox/keepalive", async (req, reply) => {
    if (!SESSION_SANDBOX_START_ENABLED) {
      return reply.status(404).send({ ok: false, error: "not found" });
    }
    const sessionId = req.params.id;
    const userId = getUser(req)?.userId ?? "default";
    const row = (await db.query(
      "SELECT user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL",
      [sessionId],
    )).rows[0];
    if (!row) return reply.status(404).send({ ok: false, error: "session not found" });
    if (!canAccessSession(row.user_id, userId)) {
      return reply.status(403).send({ ok: false, error: "only the session creator can keep its sandbox" });
    }
    // Rate-limited per session, in this replica's memory: a limit that is
    // slightly loose across replicas still bounds the write rate, and the
    // claim itself is idempotent.
    const nowMs = Date.now();
    const last = sandboxKeepaliveLastAt.get(sessionId) ?? 0;
    if (nowMs - last < SANDBOX_KEEPALIVE_MIN_GAP_MS) {
      const binding = await sandboxStartPorts.readBinding(sessionId);
      return { ok: true, session_id: sessionId, throttled: true, workload_id: binding.workloadId };
    }
    if (sandboxKeepaliveLastAt.size > 10_000) sandboxKeepaliveLastAt.clear();
    sandboxKeepaliveLastAt.set(sessionId, nowMs);
    if (!await sandboxStartPorts.claim(sessionId)) {
      sandboxKeepaliveLastAt.delete(sessionId);
      return reply.status(503).send({ ok: false, error: "sandbox claim not recorded" });
    }
    const binding = await sandboxStartPorts.readBinding(sessionId);
    return {
      ok: true, session_id: sessionId, throttled: false, workload_id: binding.workloadId,
      hold_ms: SESSION_SANDBOX_HOLD_MS,
    };
  });

  // --- What the session's sandbox has changed (creator-only, live) ---
  //
  // Asked of the sandbox that is running, through Hands, and of no other: a session
  // whose sandbox was reclaimed is a 409, never a reason to start one. Another user's
  // session and a missing one are the same 404, and an administrator is not the
  // creator: this runs commands in the creator's sandbox.
  //
  //   GET /v1/sessions/:id/changes                      the work trees under /workspace, files and +/-
  //   GET /v1/sessions/:id/changes?repo=<path>&file=<path>   one file's unified diff
  app.get<{ Params: { id: string } }>("/v1/sessions/:id/changes", async (req, reply) => {
    const sessionId = req.params.id;
    const userId = getUser(req)?.userId ?? "default";
    const row = (await db.query(
      "SELECT user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL",
      [sessionId],
    )).rows[0];
    if (!row || !canAccessSession(row.user_id, userId)) {
      return reply.status(404).send({ ok: false, error: "session not found" });
    }
    const failure = (f: ChangesFailure) => {
      switch (f.kind) {
        case "not_running": return reply.status(409).send({ ok: false, error: "sandbox_not_running" });
        case "unavailable": return reply.status(502).send({ ok: false, error: "changes_unavailable" });
        case "bad_request": return reply.status(400).send({ ok: false, error: f.error });
        case "not_found": return reply.status(404).send({ ok: false, error: f.error });
        case "busy": return reply.status(429).send({ ok: false, error: "too_many_requests" });
      }
    };
    const q = (req.query ?? {}) as Record<string, unknown>;
    if (q.repo === undefined && q.file === undefined) {
      const summary = await getChangesSummary(sessionId);
      if (summary.kind !== "ok") return failure(summary);
      return { ok: true, ...summary.value };
    }
    if (q.repo === undefined || q.file === undefined) {
      return reply.status(400).send({ ok: false, error: "repo and file must be given together" });
    }
    const patch = await getChangesPatch(sessionId, q.repo, q.file);
    if (patch.kind !== "ok") return failure(patch);
    return { ok: true, ...patch.value };
  });

  // --- List Files (V1/V2 split) ---
  app.get<{ Params: { id: string } }>("/v1/sessions/:id/files", async (req, reply) => {
    const sessionId = req.params.id;

    const scope = await requireSessionScope(req, reply, sessionId);
    if (!scope) return reply;

    const s3 = getS3Client();
    const prefix = scope.sessionPrefix;
    const files: Array<{ path: string; size: number | undefined; last_modified: string | undefined }> = [];
    let ct: string | undefined;
    do {
      const res = await s3.send(
        new ListObjectsV2Command({ Bucket: S3_BUCKET, Prefix: prefix, ContinuationToken: ct, MaxKeys: S3_LIST_PAGE_KEYS }),
      );
      for (const obj of res.Contents || []) {
        const rel = (obj.Key || "").slice(prefix.length);
        if (!rel || isHiddenSessionFile(rel)) continue;
        files.push({ path: rel, size: obj.Size, last_modified: obj.LastModified?.toISOString() });
      }
      ct = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (ct);
    // The session's last turn may still be uploading these: a turn ends before
    // its workspace is saved. Null when no save is running; left out when that
    // could not be read, which is not the same answer.
    const saving = await workspaceSaving(sessionId).catch((err: unknown) => {
      logger.warn({ err, sessionId }, "session.files.saving_unreadable");
      return undefined;
    });
    return { ok: true, data: files, ...(saving === undefined ? {} : { saving }) };
  });

  // --- Download/Stream File (V1/V2 split) ---
  // /v1/sessions/:id/files/:path/download → JSON { api_path } (frontend opens in new tab)
  // /v1/sessions/:id/files/:path/stream   → binary stream (actual file content)
  // /v1/sessions/:id/files/:path          → binary stream (direct access)
  //
  // Folder support: when the path resolves to a prefix (not a single object),
  // all objects under that prefix are streamed as a zip archive. This avoids
  // buffering the entire archive in memory — each S3 object body is piped
  // directly into the archiver transform stream, which pipes into the response.
  //
  // A file that is not there while the session's last turn is still being saved is
  // `409 workspace_saving` with `Retry-After`, not 404: a turn ends on the session
  // before Brain uploads its workspace, so the file may be on its way. See
  // docs/sandbox-session-lifecycle.md ("Reading a session's files while its
  // workspace is saved").
  app.get<{ Params: { id: string; "*": string } }>("/v1/sessions/:id/files/*", async (req, reply) => {
    const sessionId = req.params.id;

    const rawPath = req.params["*"];
    if (!rawPath) return reply.status(400).send({ ok: false, error: "file path required" });

    const isDownloadMeta = rawPath.endsWith("/download");
    const filePath = rawPath.replace(/\/(download|stream)$/, "");

    if (filePath.includes("..")) return reply.status(400).send({ ok: false, error: "invalid path" });
    if (isDeliveryPath(filePath) || isCodeChangeStorePath(filePath)) return reply.status(404).send({ ok: false, error: "file not found" });

    const scope = await requireSessionScope(req, reply, sessionId);
    if (!scope) return reply;

    const s3 = getS3Client();
    const s3Key = `${scope.sessionPrefix}${filePath}`;

    if (isDownloadMeta) {
      const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
      const streamUrl = `/v1/sessions/${sessionId}/files/${encodedPath}/stream`;
      return { ok: true, data: { api_path: streamUrl, path: filePath } };
    }

    // Read before the object is: a save that ends after this read leaves a miss below
    // answered "saving" once more, and the retry finds the file. Read after the miss,
    // a save that ended in between would turn a file that has just landed into a 404.
    // Not caught, unlike the listing's: a read that fails is a 500, never the 404 that
    // says "not there".
    const saving = await workspaceSaving(sessionId);

    // Try single-object download first (with Range support for large files).
    try {
      const fileName = filePath.split("/").pop() || "file";
      const rangeHeader = req.headers.range;

      const getParams: Record<string, unknown> = { Bucket: S3_BUCKET, Key: s3Key };
      if (rangeHeader) getParams.Range = rangeHeader;

      const obj = await s3.send(new GetObjectCommand(getParams as any));
      const ct = obj.ContentType || "application/octet-stream";
      const totalLen = obj.ContentLength;
      const statusCode = obj.ContentRange ? 206 : 200;

      reply.raw.writeHead(statusCode, {
        "Content-Type": ct,
        ...(totalLen != null && { "Content-Length": String(totalLen) }),
        "Content-Disposition": `attachment; filename="${encodeURIComponent(fileName)}"`,
        "Accept-Ranges": "bytes",
        ...(obj.ContentRange && { "Content-Range": obj.ContentRange }),
        "Cache-Control": "private, max-age=3600",
      });
      const body = obj.Body as Readable;
      body.pipe(reply.raw);
      return reply;
    } catch (err: any) {
      if (err.name !== "NoSuchKey" && err.$metadata?.httpStatusCode !== 404) throw err;
    }

    // Single object not found — treat path as a folder prefix and attempt
    // streaming zip of all objects underneath.
    const prefix = s3Key.endsWith("/") ? s3Key : `${s3Key}/`;
    const entries = await listS3KeysUnderPrefix(s3, S3_BUCKET, prefix);

    if (!entries.length) {
      if (saving) {
        return reply.status(409).header("Retry-After", String(WORKSPACE_SAVING_RETRY_AFTER_SEC)).send({
          ok: false,
          error: "workspace_saving",
          retryable: true,
          retry_after_seconds: WORKSPACE_SAVING_RETRY_AFTER_SEC,
          saving,
        });
      }
      return reply.status(404).send({ ok: false, error: "file not found" });
    }

    const totalSize = entries.reduce((sum, e) => sum + e.size, 0);

    // Large folder → auto-create async zip task, return task info for polling.
    if (totalSize > ZIP_STREAM_MAX_BYTES) {
      const taskId = crypto.randomUUID();
      const sessionPrefix = scope.sessionPrefix;
      const folderName = filePath.split("/").filter(Boolean).pop() || sessionId;
      const zipName = `${folderName}.zip`;
      await writeZipTaskMarker(s3, sessionPrefix, {
        session_id: sessionId,
        task_id: taskId,
        zip_name: zipName,
        total_files: entries.length,
        total_size: totalSize,
        created_at_ms: Date.now(),
      });
      runZipTask({ sessionId, taskId, sessionPrefix, entries }).catch((e) => {
        logger.error({ err: e, taskId, sessionId }, "zip_task.unhandled");
      });
      return reply.status(202).send({
        ok: true,
        data: {
          type: "folder",
          total_files: entries.length,
          total_size: totalSize,
          task_id: taskId,
          poll_url: `/v1/sessions/${sessionId}/zip-tasks/${taskId}`,
          download_url: `/v1/sessions/${sessionId}/zip-tasks/${taskId}/download`,
        },
      });
    }

    // Small folder → stream zip directly to client.
    const folderName = filePath.split("/").filter(Boolean).pop() || sessionId;
    const zipName = `${folderName}.zip`;

    const archive = new ZipArchive({ zlib: { level: 1 } });
    archive.on("error", (e: Error) => {
      logger.error({ err: e, sessionId, prefix }, "session.zip_archive_error");
      if (!reply.raw.writableEnded) reply.raw.destroy(e);
    });

    reply.raw.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${encodeURIComponent(zipName)}"`,
      "Transfer-Encoding": "chunked",
    });
    archive.pipe(reply.raw);

    for (const { key } of entries) {
      try {
        const obj = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
        if (obj.Body) {
          const rel = key.slice(prefix.length);
          archive.append(obj.Body as Readable, { name: rel });
        }
      } catch (e: any) {
        logger.warn({ err: e, key, sessionId }, "session.zip_skip_file");
      }
    }

    await archive.finalize();
    return reply;
  });

  // --- Async Zip Tasks (large folder → pack to S3 → presigned URL) ---

  app.post<{
    Params: { id: string };
    Body: { path?: string };
  }>("/v1/sessions/:id/zip-tasks", async (req, reply) => {
    const sessionId = req.params.id;
    const body = (req.body || {}) as Record<string, unknown>;
    const folderPath = ((body.path as string) || "").replace(/^\/+/, "");

    if (folderPath.includes("..")) return reply.status(400).send({ ok: false, error: "invalid path" });

    // Writes the zip and its task marker under the tenant's prefix.
    const scope = await requireSessionScope(req, reply, sessionId, { write: true });
    if (!scope) return reply;

    const s3 = getS3Client();
    const sessionPrefix = scope.sessionPrefix;
    const prefix = folderPath ? `${sessionPrefix}${folderPath}${folderPath.endsWith("/") ? "" : "/"}` : sessionPrefix;
    const entries = await listS3KeysUnderPrefix(s3, S3_BUCKET, prefix);

    if (!entries.length) return reply.status(404).send({ ok: false, error: "no files found" });

    const taskId = crypto.randomUUID();
    const totalSize = entries.reduce((sum, e) => sum + e.size, 0);
    const zipFolderName = folderPath.split("/").filter(Boolean).pop() || sessionId;
    const zipName = `${zipFolderName}.zip`;

    await writeZipTaskMarker(s3, sessionPrefix, {
      session_id: sessionId,
      task_id: taskId,
      zip_name: zipName,
      total_files: entries.length,
      total_size: totalSize,
      created_at_ms: Date.now(),
    });

    runZipTask({ sessionId, taskId, sessionPrefix, entries }).catch((e) => {
      logger.error({ err: e, taskId, sessionId }, "zip_task.unhandled");
    });

    logger.info({ taskId, sessionId, totalFiles: entries.length, totalSize, prefix }, "zip_task.created");
    return {
      ok: true,
      data: {
        task_id: taskId,
        status: "processing",
        total_files: entries.length,
        total_size: totalSize,
      },
    };
  });

  app.get<{ Params: { id: string; taskId: string } }>(
    "/v1/sessions/:id/zip-tasks/:taskId",
    async (req, reply) => {
      const sessionId = req.params.id;
      const taskId = req.params.taskId;
      const scope = await requireSessionScope(req, reply, sessionId);
      if (!scope) return reply;

      const s3 = getS3Client();
      const state = await readZipStatus(s3, scope.sessionPrefix, taskId);
      const downloadUrl = `/v1/sessions/${sessionId}/zip-tasks/${taskId}/download`;

      if (state.status === "missing") {
        return reply.status(404).send({ ok: false, error: "task not found" });
      }
      if (state.status === "ready") {
        const totalFiles = state.marker.total_files;
        return {
          ok: true,
          data: {
            task_id: taskId,
            status: "ready" as const,
            total_files: totalFiles,
            total_size: state.marker.total_size,
            processed_files: totalFiles,
            progress: `${totalFiles}/${totalFiles} files`,
            url: downloadUrl,
            zip_size: state.zipSize,
            zip_name: state.marker.zip_name,
            expires_at: state.expiresAt,
          },
        };
      }
      if (state.status === "failed") {
        return {
          ok: true,
          data: {
            task_id: taskId,
            status: "failed" as const,
            total_files: state.marker.total_files,
            total_size: state.marker.total_size,
            processed_files: 0,
            progress: `0/${state.marker.total_files} files`,
            error: state.error,
          },
        };
      }
      return {
        ok: true,
        data: {
          task_id: taskId,
          status: "processing" as const,
          total_files: state.marker.total_files,
          total_size: state.marker.total_size,
          processed_files: 0,
          progress: `0/${state.marker.total_files} files`,
        },
      };
    },
  );

  app.get<{ Params: { id: string; taskId: string } }>(
    "/v1/sessions/:id/zip-tasks/:taskId/download",
    async (req, reply) => {
      const sessionId = req.params.id;
      const taskId = req.params.taskId;
      const scope = await requireSessionScope(req, reply, sessionId);
      if (!scope) return reply;

      const s3 = getS3Client();
      const state = await readZipStatus(s3, scope.sessionPrefix, taskId);

      if (state.status === "missing") {
        return reply.status(404).send({ ok: false, error: "task not found" });
      }
      if (state.status === "failed") {
        return reply.status(409).send({ ok: false, error: state.error || "zip task failed" });
      }
      if (state.status !== "ready") {
        return reply.status(409).send({ ok: false, error: "zip not ready" });
      }

      const obj = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: state.zipKey }));
      if (!obj.Body) return reply.status(404).send({ ok: false, error: "zip not found in S3" });
      const filename = state.marker.zip_name || `session-${sessionId}.zip`;
      return reply
        .header("Content-Type", "application/zip")
        .header("Content-Disposition", `attachment; filename="${encodeURIComponent(filename)}"`)
        .header("Content-Length", obj.ContentLength ?? undefined)
        .send(obj.Body as Readable);
    },
  );

  // --- Upload Folder (multipart → S3, bound to session) ---
  //
  // Accepts multipart/form-data with multiple "file" parts. Each part's
  // `filename` carries the relative path from the selected folder root
  // (frontend sets it to `File.webkitRelativePath`). Files are streamed
  // directly to S3 under `users/<uid>/sessions/<sid>/.uploads/<relative>`; no
  // buffering in Brain/Hands. A file sent again to the same path is overwritten
  // (per requirement).
  //
  // Plugin-level limits (registered in index.ts): 1 GiB per file, 1000 files
  // per request. Additional guards below: reject dangerous paths, skip
  // common noise (`.git/`, `node_modules/`).
  /**
   * TTL tiers matching the bucket Lifecycle rules defined in
   * claw/deploy/minio-lifecycle.py. Each entry is an independent
   * lifecycle rule; adding a new tier requires coordinated updates in both
   * files (tier here + rule there + re-run the deploy script).
   *
   * Client selects a tier via `?ttl_days=N` (or `x-claw-ttl-days` header).
   */
  const UPLOAD_TTL_DAYS_ALLOWED = [1, 2, 7, 15, 30] as const;

  app.post<{
    Params: { id: string };
    Querystring: { ttl_days?: string };
  }>("/v1/sessions/:id/upload", async (req, reply) => {
    const sessionId = req.params.id;

    // Writes caller-supplied content into the tenant's workspace.
    const scope = await requireSessionScope(req, reply, sessionId, { write: true });
    if (!scope) return reply;

    const user = getUser(req);
    const userId = user?.userId ?? "default";

    if (!req.isMultipart()) {
      return reply.status(400).send({ ok: false, error: "multipart/form-data required" });
    }

    // Resolve the TTL tier: explicit ttl_days query param (or x-claw-ttl-days
    // header) wins; otherwise fall back to the server-wide default.
    const requestedTtl = parseInt(
      (req.query.ttl_days ?? (req.headers["x-claw-ttl-days"] as string) ?? "") as string,
      10,
    );
    let ttlDays: number = UPLOAD_TTL_DAYS;
    if (!Number.isNaN(requestedTtl)) {
      if (!(UPLOAD_TTL_DAYS_ALLOWED as readonly number[]).includes(requestedTtl)) {
        return reply.status(400).send({
          ok: false,
          error: `ttl_days must be one of ${UPLOAD_TTL_DAYS_ALLOWED.join(", ")}`,
        });
      }
      ttlDays = requestedTtl;
    }

    const s3 = getS3Client();
    // Land user uploads under a dedicated `.uploads/` prefix so historical
    // agent artifacts are never touched by the lifecycle rules.
    const sessionPrefix = scope.sessionPrefix;
    const s3Prefix = `${sessionPrefix}.uploads/`;
    const uploadedAt = new Date();
    const expiresAt = ttlDays > 0
      ? new Date(uploadedAt.getTime() + ttlDays * 24 * 3600 * 1000)
      : null;
    const ttlTagValue = `${ttlDays}d`;
    const uploaded: Array<{ path: string; size: number; s3_url: string }> = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    const failed: Array<{ path: string; error: string }> = [];

    try {
      // `preservePath`: the parser keeps only the last part of a filename otherwise, so a folder arrived flat and two files of one
      // name in different folders were stored as one.
      const parts = req.parts({ preservePath: true });
      for await (const part of parts) {
        if (part.type !== "file") continue;
        const rel = uploadRelativePath(part.filename || "");
        if (!rel) {
          skipped.push({ path: "<empty>", reason: "missing filename" });
          await part.file.resume();
          continue;
        }
        // Defensive path sanitation: reject traversal.
        if (rel.includes("..")) {
          skipped.push({ path: rel, reason: "unsafe path" });
          await part.file.resume();
          continue;
        }
        // Skip common noise to protect bucket + save bandwidth.
        if (/(^|\/)(\.git|node_modules|\.DS_Store|\.next|dist|build)(\/|$)/.test(rel)) {
          skipped.push({ path: rel, reason: "filtered" });
          await part.file.resume();
          continue;
        }

        const s3Key = `${s3Prefix}${rel}`;
        try {
          // Stream the part to S3 via the high-level `Upload` helper from
          // `@aws-sdk/lib-storage` — no memory buffering even for 1GB files.
          // `Upload` performs an S3 multipart upload under the hood, which
          // works against streams of unknown length. The lower-level
          // `PutObjectCommand` requires a known `ContentLength` for S3
          // streaming sigv4; against MinIO and other S3-compatible endpoints
          // it fails with `Invalid value "undefined" for header
          // "x-amz-decoded-content-length"`. Mirrors the zip-task path that
          // already uses `Upload` for the same reason.
          //
          // Dual labels:
          //   - Metadata (`claw-uploaded-at`, `claw-expires-at`): readable by the
          //     app for UX (show expiry in the files panel) and for any manual
          //     sweeper fallback.
          //   - Tagging (`origin=user-upload`, `session=<sid>`): the authoritative
          //     hook for the bucket-side Lifecycle rule that actually deletes
          //     expired uploads server-side (configured via `mc ilm rule`).
          //     Agent artifacts (syncWorkspaceToS3 / archiveRunToS3) never set
          //     this tag, so they are immune to the expiry rule.
          await new Upload({
            client: s3,
            params: {
              Bucket: S3_BUCKET,
              Key: s3Key,
              Body: part.file,
              ContentType: part.mimetype || "application/octet-stream",
              Metadata: {
                "claw-uploaded-at": uploadedAt.toISOString(),
                ...(expiresAt ? { "claw-expires-at": expiresAt.toISOString() } : {}),
              },
              // `origin` + `ttl` form the compound filter for the bucket
              // Lifecycle rule that actually deletes expired uploads. `session`
              // is informational for audit/debug only.
              Tagging: `origin=user-upload&ttl=${ttlTagValue}&session=${encodeURIComponent(sessionId)}`,
            },
          }).done();
          // Per-file size check: plugin-level fileSize limit surfaces as a
          // stream error; detect and translate here.
          if ((part.file as any).truncated) {
            failed.push({ path: rel, error: "file exceeds 1 GiB limit" });
          } else {
            // Surface the canonical S3 URI so the front-end / agent can refer
            // to the uploaded object without having to know the bucket layout
            // (users/{uid}/sessions/{sid}/.uploads/...). MinIO endpoint is
            // cluster-internal so an http URL would be useless to browsers —
            // s3:// is the lowest-common-denominator that both the in-pod
            // SDK and Magpie / Hyperloom CLIs already understand.
            uploaded.push({
              path: rel,
              size: (part.file as any).bytesRead || 0,
              s3_url: `s3://${S3_BUCKET}/${s3Key}`,
            });
          }
        } catch (e: any) {
          failed.push({ path: rel, error: e?.message || String(e) });
        }
      }
    } catch (e: any) {
      // e.g. too many files or field size limit exceeded → respond with 413.
      if (e?.code === "FST_FILES_LIMIT") {
        return reply.status(413).send({ ok: false, error: "too many files (max 1000 per request)" });
      }
      if (e?.code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.status(413).send({ ok: false, error: "file too large (max 1 GiB)" });
      }
      logger.error({ err: e, sessionId }, "upload.multipart_failed");
      return reply.status(500).send({ ok: false, error: "upload failed", detail: e?.message });
    }

    logger.info({
      sessionId, userId, ttlDays, uploaded: uploaded.length, skipped: skipped.length,
      failed: failed.length, s3Prefix, expiresAt: expiresAt?.toISOString(),
    }, "session.folder_uploaded");
    return {
      ok: failed.length === 0,
      session_id: sessionId,
      uploaded,
      skipped,
      failed,
      total: uploaded.length + skipped.length + failed.length,
      expires_at: expiresAt?.toISOString() ?? null,
      ttl_days: ttlDays,
      ttl_allowed: UPLOAD_TTL_DAYS_ALLOWED,
    };
  });

  // --- Delete Session (V1/V2 split + creator-only) ---
  app.delete<{ Params: { id: string } }>("/v1/sessions/:id", async (req, reply) => {
    const sessionId = req.params.id;

    const user = getUser(req);
    const userId = user?.userId ?? "default";
    const session = (await db.query("SELECT * FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL", [sessionId])).rows[0];
    if (!session) return reply.status(404).send({ ok: false, error: "not found" });
    // Strict creator-only delete (admin role does NOT bypass this per product spec).
    if (!canAccessSession(session.user_id, userId) && !(!session.user_id && user && isSystemAdmin(user))) {
      return reply.status(403).send({ ok: false, error: "only the session creator can delete this session" });
    }

    // Deleting the session deletes its prefix, which holds a task's artifacts until the caller has them.
    if (session.config?.code_change && await codeChangeSessionHoldsArtifacts(sessionId)) {
      return reply.status(409).send({ ok: false, error: "task_artifacts_held" });
    }

    // Requires the calling user's platformKey — there is no admin fallback.
    const platformKey = user?.platformKey || "";

    // The deletion lives in sessions/teardown.ts because the Anthropic-compatible
    // endpoint needs the same one; it used to run its own shorter version and
    // left six of these steps undone.
    try {
      await teardownSession({
        sessionId,
        // The row's owner, not the caller: that is who the files belong to, and
        // the admin recovery path above means the two can differ. Passed as the
        // column holds it, for the reason requireSessionScope does the same.
        ownerId: session.user_id,
        platformKey,
      });
    } catch (err) {
      // The one failure a caller can do something about: the transaction that
      // hides the session was not confirmed, so this request run again is the
      // repair -- either it does the work or it answers 404 because the commit
      // had landed after all. Anything else is not the caller's to retry, and a
      // 500 is how they are told so.
      if (!(err instanceof TeardownRefused)) throw err;
      logger.error({ sessionId, err: err.message }, "session.delete_refused");
      return reply.status(503).send({ ok: false, error: err.message, retryable: true });
    }
    // Whatever the cleanup could not finish is not the caller's to hear about: it
    // is committed, recorded on the row and the sweeper's from here, and a client
    // told "retry" over it would be retrying a session that answers 404.
    // teardownSession logs the deferral for both endpoints; the report worth
    // paging on is the sweeper's, which is the only one that can tell a cleanup
    // that is slow from one that is stuck.
    return { ok: true, session_id: sessionId };
  });

}
