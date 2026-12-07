// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The code-change routes: a change against a repository pinned to a commit,
 * run as attempts. Each attempt is a session of its own bound to the
 * repository, with one run; Brain checks the commit out, places the input
 * files and copies the patch, the result and the verification files to the
 * session's prefix in the object store (brain workspace/code-change.ts).
 *
 * An attempt is settled the first time it is read after its run ended, or by
 * the expiry sweep when no caller reads it: the
 * stored artifacts are hashed into a manifest and held until the caller
 * confirms, by the manifest's digest, that it persisted them, which deletes
 * them, or the hold (CODE_CHANGE_HOLD_DAYS) runs out. While held, the
 * attempt's session cannot be deleted, by its owner or by retention.
 *
 * Sessions and runs are started, read and cancelled through their own routes
 * (`app.inject`, with the caller's credentials), so every check those routes
 * make on the caller, the workspace and admission applies here unchanged.
 */
import { createHash } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import pino from "pino";
import {
  CODE_CHANGE_MAX_VERIFICATION_FILES, codeChangeArtifactKey, codeChangeInputKey, decideCancel, decideRelease, decideRetry,
  parseCodeChangeSpec, retentionAt,
  type CodeChangeInputFile, type CodeChangeRetention, type CodeChangeTurn,
} from "@claw/protocol";
import { getUser } from "../auth/middleware.js";
import { S3_BUCKET } from "../config.js";
import { db } from "../infra/db.js";
import { getS3Client } from "../infra/s3-client.js";
import { sessionWorkspacePrefix } from "../workspace/prefix.js";
import { assessAttempt, attemptRunOf, type ArtifactStore } from "./settle.js";
import {
  deleteUnstartedAttempt, getChange, insertAttempt, listAttempts, releaseAttempt, setAttemptRun, settleAttempt,
  upsertChange,
  type AttemptRow, type CodeChangeRow, type CodeChangeRunOptions,
} from "./store.js";

const logger = pino({ name: "code-changes" });

/** The headers a route reached through `app.inject` authenticates the caller by. */
const FORWARDED_HEADERS = ["authorization", "x-api-key", "cookie", "origin"] as const;

interface Injected { status: number; body: Record<string, unknown> }

/** Call another route of this API as the caller. */
export type RouteCaller = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) => Promise<Injected>;

function callerFor(app: FastifyInstance, req: FastifyRequest): RouteCaller {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const v = req.headers[name];
    if (typeof v === "string" && v !== "") headers[name] = v;
  }
  return async (method, url, payload) => {
    const res = await app.inject({
      method,
      url,
      headers: payload !== undefined ? { ...headers, "content-type": "application/json" } : headers,
      ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    });
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = res.body ? JSON.parse(res.body) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch { body = {}; }
    return { status: res.statusCode, body };
  };
}

/** The S3 store the settle step reads. */
export const s3ArtifactStore: ArtifactStore = {
  async get(key, maxBytes) {
    try {
      const res = await getS3Client().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
      if (!res.Body) return null;
      if ((res.ContentLength ?? 0) > maxBytes) {
        (res.Body as { destroy?: () => void }).destroy?.();
        return "too_large";
      }
      const bytes = Buffer.from(await res.Body.transformToByteArray());
      return bytes.length > maxBytes ? "too_large" : bytes;
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === "NoSuchKey" || name === "NotFound") return null;
      throw err;
    }
  },
  async list(prefix, maxKeys) {
    const out: Array<{ key: string; size: number }> = [];
    let token: string | undefined;
    do {
      const res = await getS3Client().send(new ListObjectsV2Command({
        Bucket: S3_BUCKET, Prefix: prefix, ContinuationToken: token, MaxKeys: Math.min(1000, maxKeys - out.length),
      }));
      for (const o of res.Contents ?? []) if (o.Key && o.Size !== undefined) out.push({ key: o.Key, size: o.Size });
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token && out.length < maxKeys);
    return out;
  },
};

/** What the routes depend on beyond the database, replaceable in tests. */
export interface CodeChangeDeps {
  store: ArtifactStore;
  putInput(key: string, bytes: Buffer): Promise<void>;
  /** Stream a stored artifact to the reply; false when there is none. */
  sendArtifact(reply: FastifyReply, key: string, contentType: string): Promise<boolean>;
  deleteObjects(keys: readonly string[]): Promise<void>;
  now(): Date;
}

/** The most artifact objects one release lists and deletes: the patch, the result and every verification file. */
const RELEASE_MAX_KEYS = CODE_CHANGE_MAX_VERIFICATION_FILES + 2;

export const defaultDeps: CodeChangeDeps = {
  store: s3ArtifactStore,
  async putInput(key, bytes) {
    await getS3Client().send(new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: bytes, ContentType: "application/octet-stream" }));
  },
  async sendArtifact(reply, key, contentType) {
    try {
      const res = await getS3Client().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
      if (!res.Body) return false;
      reply.header("content-type", contentType);
      if (res.ContentLength !== undefined) reply.header("content-length", String(res.ContentLength));
      await reply.send(res.Body);
      return true;
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === "NoSuchKey" || name === "NotFound") return false;
      throw err;
    }
  },
  async deleteObjects(keys) {
    for (const Key of keys) await getS3Client().send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key }));
  },
  now: () => new Date(),
};

function parseRunOptions(body: Record<string, unknown>): { ok: true; options: CodeChangeRunOptions } | { ok: false; error: string } {
  const options: CodeChangeRunOptions = {};
  for (const key of Object.keys(body)) {
    if (!["code_change", "workspaceId", "image", "resource"].includes(key)) return { ok: false, error: `${key} is not supported` };
  }
  if (body.workspaceId !== undefined) {
    if (typeof body.workspaceId !== "string" || body.workspaceId.trim() === "") return { ok: false, error: "workspaceId must be a non-empty string" };
    options.workspaceId = body.workspaceId.trim();
  }
  if (body.image !== undefined) {
    if (typeof body.image !== "string" || body.image.trim() === "") return { ok: false, error: "image must be a non-empty string" };
    options.image = body.image.trim();
  }
  if (body.resource !== undefined) {
    if (!body.resource || typeof body.resource !== "object" || Array.isArray(body.resource)) return { ok: false, error: "resource must be a JSON object" };
    options.resource = body.resource as Record<string, unknown>;
  }
  return { ok: true, options };
}

function retentionOf(row: AttemptRow): CodeChangeRetention | null {
  if (row.retention_state === "released" && row.released_at) return { state: "released", released_at: row.released_at };
  if (row.retention_state === "held" && row.hold_until) return { state: "held", hold_until: row.hold_until };
  if (row.retention_state === "expired" && row.hold_until) return { state: "expired", hold_until: row.hold_until };
  return null;
}

function attemptView(row: AttemptRow, now: Date) {
  const retention = retentionOf(row);
  return {
    attempt: row.attempt,
    session_id: row.session_id,
    run_id: row.run_id,
    state: row.outcome !== null ? "ended" : row.run_id ? "running" : "starting",
    outcome: row.outcome,
    violations: row.violations ?? [],
    detail: row.detail ?? "",
    manifest: row.manifest,
    manifest_digest: row.manifest_digest,
    retention: retention ? retentionAt(retention, now) : null,
    created_at: row.created_at,
    settled_at: row.settled_at,
  };
}

function changeView(change: CodeChangeRow, attempts: AttemptRow[], now: Date) {
  return {
    change_id: change.change_id,
    spec_digest: change.spec_digest,
    spec: change.spec,
    created_at: change.created_at,
    attempts: attempts.map((a) => attemptView(a, now)),
  };
}

/**
 * Settle an attempt whose run has ended; the row as it stands otherwise. A
 * run that cannot be read is left for the next read rather than judged.
 */
export async function settleIfEnded(
  change: CodeChangeRow, row: AttemptRow, call: RouteCaller, deps: CodeChangeDeps,
): Promise<AttemptRow> {
  if (row.outcome !== null || !row.run_id) return row;
  const res = await call("GET", `/v1/runs/${encodeURIComponent(row.run_id)}`);
  if (res.status !== 200) return row;
  return await settleFromRun(change, row, res.body, deps);
}

/** Settle an attempt from its run as `GET /v1/runs/:runId` renders it; the row as it stands while the run has not ended. */
export async function settleFromRun(
  change: CodeChangeRow, row: AttemptRow, view: unknown, deps: Pick<CodeChangeDeps, "store">,
): Promise<AttemptRow> {
  if (row.outcome !== null || !row.run_id) return row;
  const run = attemptRunOf(view);
  if (!run) return row;
  const assessed = await assessAttempt({
    spec: change.spec, specDigest: change.spec_digest, attempt: row.attempt, runId: row.run_id, run,
    sessionPrefix: sessionWorkspacePrefix(row.owner_user_id, row.session_id),
  }, deps.store);
  logger.info({ changeId: change.change_id, attempt: row.attempt, outcome: assessed.verdict.outcome }, "code_change.attempt_settled");
  return settleAttempt(row, assessed.verdict, assessed.manifest, assessed.manifest_digest);
}

/**
 * Delete a released attempt's artifacts from the object store: everything
 * under its `out/`. Its input files stay, since a retry reads them back.
 * False when the store could not be listed or a deletion failed.
 */
export async function deleteArtifacts(
  row: Pick<AttemptRow, "owner_user_id" | "session_id" | "change_id" | "attempt">,
  deps: Pick<CodeChangeDeps, "store" | "deleteObjects">,
): Promise<boolean> {
  const prefix = codeChangeArtifactKey(sessionWorkspacePrefix(row.owner_user_id, row.session_id), "");
  try {
    const keys = (await deps.store.list(prefix, RELEASE_MAX_KEYS)).map((o) => o.key);
    await deps.deleteObjects(keys);
    logger.info({ changeId: row.change_id, attempt: row.attempt, deleted: keys.length }, "code_change.artifacts_deleted");
    return true;
  } catch (err) {
    logger.warn({ err, changeId: row.change_id, attempt: row.attempt }, "code_change.artifacts_not_deleted");
    return false;
  }
}

/** How long a start may take; an attempt still without a run after this was left by a start that did not finish. */
export const CODE_CHANGE_START_ABANDONED_SEC = 600;

/**
 * An attempt a start left without a run (the process ended part way): given
 * the run its session opened, if it has one, and otherwise taken back with its
 * session, so the same attempt can be asked for again. Null when taken back.
 */
async function reclaimAbandonedStart(row: AttemptRow, call: RouteCaller, deps: CodeChangeDeps): Promise<AttemptRow | null> {
  if (row.outcome !== null || row.run_id) return row;
  if (deps.now().getTime() - Date.parse(row.created_at) < CODE_CHANGE_START_ABANDONED_SEC * 1000) return row;
  const res = await call("GET", `/v1/runs?session_ids=${encodeURIComponent(row.session_id)}`);
  if (res.status !== 200) return row;
  const first = (res.body.runs as Array<{ run_id?: unknown }> | undefined)?.[0]?.run_id;
  if (typeof first === "string" && first !== "") {
    await setAttemptRun(row.owner_user_id, row.change_id, row.attempt, row.session_id, first);
  } else if (await deleteSession(row.session_id, row.change_id, call)) {
    await deleteUnstartedAttempt(row.owner_user_id, row.change_id, row.attempt, row.session_id);
  } else {
    return row;
  }
  logger.warn({ changeId: row.change_id, attempt: row.attempt, runId: first ?? null }, "code_change.abandoned_start_reclaimed");
  const current = (await listAttempts(row.owner_user_id, row.change_id)).find((a) => a.attempt === row.attempt);
  return current && current.session_id === row.session_id ? current : null;
}

/**
 * Delete an attempt's session, which ends any run it opened. False when that
 * is not known to have happened: the attempt then keeps the session, so the
 * run it may hold is not lost to a later reclaim.
 */
async function deleteSession(sessionId: string, changeId: string, call: RouteCaller): Promise<boolean> {
  const deleted = await call("DELETE", `/v1/sessions/${encodeURIComponent(sessionId)}`).catch(() => null);
  if (deleted && (deleted.status === 200 || deleted.status === 404)) return true;
  logger.warn({ sessionId, changeId, status: deleted?.status ?? null }, "code_change.session_not_deleted");
  return false;
}

/** The attempts, each settled if its run has ended; with `reclaim`, abandoned starts taken back first. */
async function settledAttempts(change: CodeChangeRow, call: RouteCaller, deps: CodeChangeDeps, reclaim = false): Promise<AttemptRow[]> {
  const rows = await listAttempts(change.owner_user_id, change.change_id);
  const out: AttemptRow[] = [];
  for (const row of rows) {
    const current = reclaim ? await reclaimAbandonedStart(row, call, deps) : row;
    if (current) out.push(await settleIfEnded(change, current, call, deps));
  }
  return out;
}

type StartResult =
  | { ok: true; attempt: AttemptRow }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Start attempt `n`: a session bound to the repository, the input files in its
 * prefix, the change in its config, then the one message that opens its run.
 * Anything that fails before the run exists is taken back, attempt number and
 * session both, so the same attempt can be asked for again.
 */
export async function startAttempt(
  change: CodeChangeRow, n: number, inputs: CodeChangeInputFile[] | null, call: RouteCaller, deps: CodeChangeDeps,
): Promise<StartResult> {
  const created = await call("POST", "/v1/sessions", {
    name: `code-change ${change.change_id} #${n}`,
    config: { repo: { url: change.spec.repo.url } },
  });
  const sessionId = (created.body.data as { session_id?: unknown } | undefined)?.session_id;
  if (created.status !== 200 || typeof sessionId !== "string") {
    return { ok: false, status: created.status >= 400 ? created.status : 502, body: { ok: false, error: "session_not_created", detail: created.body.error ?? null } };
  }
  // The attempt is given back only once its session, and any run in it, is gone. Otherwise it stays `starting` on that
  // session, for the next create, retry or cancel to give it the run or take it back (`reclaimAbandonedStart`).
  const undo = async (status: number, body: Record<string, unknown>): Promise<StartResult> => {
    if (!(await deleteSession(sessionId, change.change_id, call))) {
      return { ok: false, status: 503, body: { ok: false, error: "attempt_start_unconfirmed", detail: body.error ?? null } };
    }
    await deleteUnstartedAttempt(change.owner_user_id, change.change_id, n, sessionId);
    return { ok: false, status, body };
  };
  if (!(await insertAttempt(change.owner_user_id, change.change_id, n, sessionId))) {
    await deleteSession(sessionId, change.change_id, call);
    return { ok: false, status: 409, body: { ok: false, error: "attempt_running" } };
  }
  try {
    const prefix = sessionWorkspacePrefix(change.owner_user_id, sessionId);
    const files = inputs ?? await storedInputs(change, deps);
    if (!files) return await undo(409, { ok: false, error: "inputs_unavailable" });
    for (const f of files) await deps.putInput(codeChangeInputKey(prefix, f.path), f.bytes);
    const turn: CodeChangeTurn = { change_id: change.change_id, attempt: n, spec_digest: change.spec_digest, spec: change.spec };
    await db.query(
      "UPDATE claw_sessions SET config = COALESCE(config, '{}'::jsonb) || jsonb_build_object('code_change', $2::jsonb) WHERE session_id = $1",
      [sessionId, JSON.stringify(turn)],
    );
    const sent = await call("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
      content: change.spec.brief,
      timeout: change.spec.limits.max_runtime_sec,
      ...change.run_options,
    });
    const runId = sent.body.run_id;
    if (sent.status !== 200 || typeof runId !== "string" || runId === "") {
      return await undo(sent.status >= 400 ? sent.status : 503, {
        ok: false, error: "run_not_started", detail: sent.body.error ?? (sent.body.queued ? "queued" : null),
      });
    }
    const recorded = await setAttemptRun(change.owner_user_id, change.change_id, n, sessionId, runId);
    const row = (await listAttempts(change.owner_user_id, change.change_id)).find((r) => r.attempt === n);
    // Not recorded here, the attempt is still this run's only if a reclaim gave it this run first.
    if (!recorded && (row?.session_id !== sessionId || row.run_id !== runId)) {
      return await undo(409, { ok: false, error: "attempt_abandoned" });
    }
    return { ok: true, attempt: row! };
  } catch (err) {
    logger.error({ err, changeId: change.change_id, attempt: n }, "code_change.attempt_start_failed");
    return await undo(500, { ok: false, error: "attempt_not_started" });
  }
}

/**
 * A retry's input files: the previous attempt's, read back from its prefix and
 * checked against the spec's digests. Null when any is gone (its session was
 * deleted) or differs.
 */
async function storedInputs(change: CodeChangeRow, deps: CodeChangeDeps): Promise<CodeChangeInputFile[] | null> {
  if (change.spec.inputs.length === 0) return [];
  const previous = (await listAttempts(change.owner_user_id, change.change_id)).filter((a) => a.run_id !== null).pop();
  if (!previous) return null;
  const prefix = sessionWorkspacePrefix(change.owner_user_id, previous.session_id);
  const out: CodeChangeInputFile[] = [];
  for (const ref of change.spec.inputs) {
    const bytes = await deps.store.get(codeChangeInputKey(prefix, ref.path), ref.size);
    if (!Buffer.isBuffer(bytes)) return null;
    if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256) return null;
    out.push({ path: ref.path, sha256: ref.sha256, bytes });
  }
  return out;
}

const CONTENT_TYPES: Record<string, string> = {
  patch: "text/x-diff; charset=utf-8",
  result: "application/json",
  verification: "application/octet-stream",
};

export async function registerCodeChangeRoutes(app: FastifyInstance, deps: CodeChangeDeps = defaultDeps): Promise<void> {
  const ownerOf = (req: FastifyRequest) => getUser(req)?.userId ?? "default";

  app.post("/v1/code-changes", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body !== "object" || Array.isArray(body)) return reply.status(400).send({ ok: false, error: "body must be a JSON object" });
    const parsed = parseCodeChangeSpec(body.code_change);
    if (!parsed.ok) return reply.status(400).send({ ok: false, error: parsed.error });
    const options = parseRunOptions(body);
    if (!options.ok) return reply.status(400).send({ ok: false, error: options.error });
    const owner = ownerOf(req);
    const { row: change } = await upsertChange(owner, parsed.spec, parsed.spec_digest, options.options);
    if (change.spec_digest !== parsed.spec_digest) {
      return reply.status(409).send({ ok: false, error: "change_id_in_use", spec_digest: change.spec_digest });
    }
    const call = callerFor(app, req);
    let attempts = await settledAttempts(change, call, deps, true);
    if (attempts.length === 0) {
      const started = await startAttempt(change, 1, parsed.inputs, call, deps);
      if (!started.ok) return reply.status(started.status).send(started.body);
      attempts = [started.attempt];
    }
    return { ok: true, data: changeView(change, attempts, deps.now()) };
  });

  app.get<{ Params: { change_id: string } }>("/v1/code-changes/:change_id", async (req, reply) => {
    const change = await getChange(ownerOf(req), req.params.change_id);
    if (!change) return reply.status(404).send({ ok: false, error: "code_change_not_found" });
    const attempts = await settledAttempts(change, callerFor(app, req), deps);
    return { ok: true, data: changeView(change, attempts, deps.now()) };
  });

  app.get<{ Params: { change_id: string; n: string; "*": string } }>(
    "/v1/code-changes/:change_id/attempts/:n/artifacts/*",
    async (req, reply) => {
      const change = await getChange(ownerOf(req), req.params.change_id);
      if (!change) return reply.status(404).send({ ok: false, error: "code_change_not_found" });
      const row = (await listAttempts(change.owner_user_id, change.change_id)).find((a) => String(a.attempt) === req.params.n);
      if (!row) return reply.status(404).send({ ok: false, error: "attempt_not_found" });
      const settled = await settleIfEnded(change, row, callerFor(app, req), deps);
      if (!settled.manifest) return reply.status(409).send({ ok: false, error: "attempt_not_ended" });
      if (settled.retention_state === "released") return reply.status(410).send({ ok: false, error: "artifacts_released" });
      const retention = retentionOf(settled);
      if (retention && retentionAt(retention, deps.now()).state === "expired") {
        return reply.status(410).send({ ok: false, error: "artifacts_expired" });
      }
      const artifact = settled.manifest.artifacts.find((a) => a.name === req.params["*"]);
      if (!artifact) return reply.status(404).send({ ok: false, error: "artifact_not_found" });
      const key = codeChangeArtifactKey(sessionWorkspacePrefix(settled.owner_user_id, settled.session_id), artifact.name);
      reply.header("x-claw-artifact-sha256", artifact.sha256);
      if (!(await deps.sendArtifact(reply, key, CONTENT_TYPES[artifact.kind]))) {
        return reply.status(410).send({ ok: false, error: "artifact_gone" });
      }
      return reply;
    },
  );

  app.post<{ Params: { change_id: string; n: string } }>("/v1/code-changes/:change_id/attempts/:n/release", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.manifest_digest !== "string") return reply.status(400).send({ ok: false, error: "manifest_digest required" });
    const change = await getChange(ownerOf(req), req.params.change_id);
    if (!change) return reply.status(404).send({ ok: false, error: "code_change_not_found" });
    const row = (await listAttempts(change.owner_user_id, change.change_id)).find((a) => String(a.attempt) === req.params.n);
    if (!row) return reply.status(404).send({ ok: false, error: "attempt_not_found" });
    const settled = await settleIfEnded(change, row, callerFor(app, req), deps);
    const decision = decideRelease(retentionOf(settled), settled.manifest_digest, body.manifest_digest, deps.now());
    if (decision.action === "refuse") {
      return reply.status(decision.error === "expired" ? 410 : 409).send({ ok: false, error: decision.error });
    }
    // The row decides a release racing the expiry or another release: read it again and say what it holds.
    if (decision.action === "release") await releaseAttempt(settled, body.manifest_digest);
    const current = (await listAttempts(change.owner_user_id, change.change_id)).find((a) => a.attempt === settled.attempt)!;
    const after = retentionOf(current);
    if (after?.state !== "released") {
      const expired = after && retentionAt(after, deps.now()).state === "expired";
      return reply.status(expired ? 410 : 409).send({ ok: false, error: expired ? "expired" : "not_released" });
    }
    // Released is recorded first, so a deletion that fails leaves nothing held; a repeated release deletes again.
    const deleted = await deleteArtifacts(current, deps);
    return { ok: true, data: { ...attemptView(current, deps.now()), artifacts_deleted: deleted } };
  });

  app.post<{ Params: { change_id: string } }>("/v1/code-changes/:change_id/retry", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.spec_digest !== "string") return reply.status(400).send({ ok: false, error: "spec_digest required" });
    const change = await getChange(ownerOf(req), req.params.change_id);
    if (!change) return reply.status(404).send({ ok: false, error: "code_change_not_found" });
    const call = callerFor(app, req);
    const attempts = await settledAttempts(change, call, deps, true);
    const decision = decideRetry(change.spec, change.spec_digest, attempts, body.spec_digest);
    if (!decision.ok) return reply.status(409).send({ ok: false, error: decision.error });
    const started = await startAttempt(change, decision.attempt, null, call, deps);
    if (!started.ok) return reply.status(started.status).send(started.body);
    return { ok: true, data: changeView(change, [...attempts, started.attempt], deps.now()) };
  });

  app.post<{ Params: { change_id: string } }>("/v1/code-changes/:change_id/cancel", async (req, reply) => {
    const change = await getChange(ownerOf(req), req.params.change_id);
    if (!change) return reply.status(404).send({ ok: false, error: "code_change_not_found" });
    const call = callerFor(app, req);
    const attempts = await settledAttempts(change, call, deps, true);
    const decision = decideCancel(attempts);
    if (decision.action === "already_terminal") return { ok: true, data: { cancelled: false, ...changeView(change, attempts, deps.now()) } };
    const row = attempts.find((a) => a.attempt === decision.attempt)!;
    if (!row.run_id) return reply.status(409).send({ ok: false, error: "attempt_starting" });
    const res = await call("POST", `/v1/tasks/${encodeURIComponent(row.run_id)}/cancel`, {});
    // The run ending between the read above and the cancel is the attempt having ended, not a failure.
    if (res.status !== 200 && res.status !== 404) {
      return reply.status(res.status >= 400 ? res.status : 502).send({ ok: false, error: "cancel_failed", detail: res.body.error ?? null });
    }
    return { ok: true, data: { cancelled: res.status === 200, ...changeView(change, attempts, deps.now()) } };
  });
}
