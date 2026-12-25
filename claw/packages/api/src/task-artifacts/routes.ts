// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The artifacts a task left, by its id, for its owner:
 *
 *   GET  /v1/tasks/:taskId/artifacts           the manifest, its digest and the retention
 *   GET  /v1/tasks/:taskId/artifacts/<name>    one artifact's bytes, with `x-claw-artifact-sha256`
 *   POST /v1/tasks/:taskId/artifacts/release   `{manifest_digest}`: the caller persisted them; delete them
 *
 * A task is settled the first time one of these reads it after its run ended,
 * or by the expiry sweep when nobody does: its artifacts are hashed into the
 * manifest and held until a release names that manifest's digest, or the hold
 * (TASK_ARTIFACT_HOLD_DAYS) runs out. Another user's task is not found.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CODE_CHANGE_MAX_VERIFICATION_FILES, decideRelease, retentionAt, type TaskArtifactKind } from "@claw/protocol";
import { getUser } from "../auth/middleware.js";
import { callerFor, defaultDeps, settleCodeChangeTask } from "../code-changes/routes.js";
import type { LeaderLease } from "../infra/leader-lock.js";
import { artifactsGone, deleteArtifactsUnder, expireHolds, retentionOf, type ExpirySweepResult } from "./retention.js";
import {
  getTaskArtifacts, listExpiredHolds, markHoldExpired, releaseTaskArtifacts, taskArtifactKey, type TaskArtifactRow,
} from "./rows.js";
import { deleteStoredObjects, s3ArtifactStore, sendStoredArtifact, type ArtifactStore } from "./store.js";

/** Call another route of this API as the caller. */
export type TaskRouteCaller = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;

export interface TaskArtifactDeps {
  store: Pick<ArtifactStore, "list">;
  /** Stream a stored artifact to the reply; false when there is none. */
  sendArtifact(reply: FastifyReply, key: string, contentType: string): Promise<boolean>;
  deleteObjects(keys: readonly string[]): Promise<void>;
  /**
   * Settle the task if its run has ended and it is not settled yet, writing
   * its row first if it has none; for each kind of task that keeps artifacts.
   * The caller's credentials read the run.
   */
  settle(owner: string, taskId: string, call: TaskRouteCaller): Promise<void>;
  callerFor(app: FastifyInstance, req: FastifyRequest): TaskRouteCaller;
  now(): Date;
}

/** The most objects one task keeps: a code change's patch, result and verification files. */
const TASK_ARTIFACT_MAX_KEYS = CODE_CHANGE_MAX_VERIFICATION_FILES + 2;

/** The most expired holds one pass takes; the rest wait for the next. */
export const TASK_ARTIFACT_EXPIRY_BATCH = 200;

const CONTENT_TYPES: Record<TaskArtifactKind, string> = {
  patch: "text/x-diff; charset=utf-8",
  result: "application/json",
  verification: "application/octet-stream",
  file: "application/octet-stream",
};

/**
 * Delete a task's artifacts from the object store: everything under its
 * prefix. False when the store could not be listed or a deletion failed.
 */
export async function deleteTaskArtifacts(
  row: TaskArtifactRow, deps: Pick<TaskArtifactDeps, "store" | "deleteObjects">,
): Promise<boolean> {
  const prefix = taskArtifactKey(row, "");
  if (prefix === null) return true;
  return deleteArtifactsUnder(prefix, TASK_ARTIFACT_MAX_KEYS, deps, { taskId: row.task_id });
}

/** One sweep over the expired holds, without the lock. */
export async function sweepExpiredHolds(
  deps: Pick<TaskArtifactDeps, "store" | "deleteObjects">,
  lease?: LeaderLease,
): Promise<ExpirySweepResult> {
  const rows = await listExpiredHolds(TASK_ARTIFACT_EXPIRY_BATCH);
  return expireHolds(rows, { deleteArtifacts: (row) => deleteTaskArtifacts(row, deps), markExpired: markHoldExpired }, lease);
}

export const defaultTaskArtifactStore = {
  store: s3ArtifactStore,
  sendArtifact: sendStoredArtifact,
  deleteObjects: deleteStoredObjects,
};

/** The routes' dependencies over an object store, settling with the code-change deps given. */
export function taskArtifactDeps(
  objects: Pick<TaskArtifactDeps, "store" | "sendArtifact" | "deleteObjects">,
  codeChanges: Parameters<typeof settleCodeChangeTask>[3] = defaultDeps,
  now: () => Date = () => new Date(),
): TaskArtifactDeps {
  return {
    ...objects,
    // Code-change attempts are the only tasks that keep artifacts.
    async settle(owner, taskId, call) { await settleCodeChangeTask(owner, taskId, call, codeChanges); },
    callerFor,
    now,
  };
}

export const defaultTaskArtifactDeps: TaskArtifactDeps = taskArtifactDeps(defaultTaskArtifactStore);

function view(row: TaskArtifactRow, now: Date) {
  const retention = retentionOf(row);
  return {
    task_id: row.task_id,
    session_id: row.session_id,
    manifest: row.manifest,
    manifest_digest: row.manifest_digest,
    retention: retention ? retentionAt(retention, now) : null,
    settled_at: row.settled_at,
  };
}

export async function registerTaskArtifactRoutes(app: FastifyInstance, deps: TaskArtifactDeps = defaultTaskArtifactDeps): Promise<void> {
  const ownerOf = (req: FastifyRequest) => getUser(req)?.userId ?? "default";

  /**
   * The task's row under this caller, settled first if its run has ended; null
   * when it is not found. A task with no row yet is given to `settle` too, which
   * writes the row of a task it keeps artifacts for.
   */
  const settledRow = async (req: FastifyRequest, taskId: string): Promise<TaskArtifactRow | null> => {
    const owner = ownerOf(req);
    const row = await getTaskArtifacts(owner, taskId);
    if (row && row.settled_at !== null) return row;
    await deps.settle(owner, taskId, deps.callerFor(app, req));
    return getTaskArtifacts(owner, taskId);
  };

  app.get<{ Params: { taskId: string } }>("/v1/tasks/:taskId/artifacts", async (req, reply) => {
    // authz: the row is read under the caller's own id (getTaskArtifacts); another user's task is not found.
    const row = await settledRow(req, req.params.taskId);
    if (!row) return reply.status(404).send({ ok: false, error: "task_artifacts_not_found" });
    if (!row.manifest) return reply.status(409).send({ ok: false, error: "task_not_ended" });
    return { ok: true, data: view(row, deps.now()) };
  });

  app.get<{ Params: { taskId: string; "*": string } }>("/v1/tasks/:taskId/artifacts/*", async (req, reply) => {
    // authz: the row is read under the caller's own id (getTaskArtifacts); another user's task is not found.
    const row = await settledRow(req, req.params.taskId);
    if (!row) return reply.status(404).send({ ok: false, error: "task_artifacts_not_found" });
    if (!row.manifest) return reply.status(409).send({ ok: false, error: "task_not_ended" });
    const gone = artifactsGone(row, deps.now());
    if (gone) return reply.status(410).send({ ok: false, error: gone });
    const artifact = row.manifest.artifacts.find((a) => a.name === req.params["*"]);
    const key = artifact ? taskArtifactKey(row, artifact.name) : null;
    if (!artifact || key === null) return reply.status(404).send({ ok: false, error: "artifact_not_found" });
    reply.header("x-claw-artifact-sha256", artifact.sha256);
    if (!(await deps.sendArtifact(reply, key, CONTENT_TYPES[artifact.kind]))) {
      return reply.status(410).send({ ok: false, error: "artifact_gone" });
    }
    return reply;
  });

  app.post<{ Params: { taskId: string } }>("/v1/tasks/:taskId/artifacts/release", async (req, reply) => {
    // authz: the row is read under the caller's own id (getTaskArtifacts); another user's task is not found.
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.manifest_digest !== "string") return reply.status(400).send({ ok: false, error: "manifest_digest required" });
    const row = await settledRow(req, req.params.taskId);
    if (!row) return reply.status(404).send({ ok: false, error: "task_artifacts_not_found" });
    const decision = decideRelease(retentionOf(row), row.manifest_digest, body.manifest_digest, deps.now());
    if (decision.action === "refuse") {
      return reply.status(decision.error === "expired" ? 410 : 409).send({ ok: false, error: decision.error });
    }
    // The row decides a release racing the expiry or another release: read it again and say what it holds.
    if (decision.action === "release") await releaseTaskArtifacts(row, body.manifest_digest);
    const current = (await getTaskArtifacts(row.owner_user_id, row.task_id))!;
    const after = retentionOf(current);
    if (after?.state !== "released") {
      const expired = after && retentionAt(after, deps.now()).state === "expired";
      return reply.status(expired ? 410 : 409).send({ ok: false, error: expired ? "expired" : "not_released" });
    }
    // Released is recorded first, so a deletion that fails leaves nothing held; a repeated release deletes again.
    const deleted = await deleteTaskArtifacts(current, deps);
    return { ok: true, data: { ...view(current, deps.now()), artifacts_deleted: deleted } };
  });
}
