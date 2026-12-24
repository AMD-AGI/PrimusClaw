// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * How long a task's settled artifacts are kept. They are held from settling
 * until the caller confirms, by the manifest's digest, that it persisted them
 * (released), or until the hold runs out (expired); either way they are then
 * deleted from the store. The two orders differ on purpose. A release is
 * recorded first and its artifacts deleted after, so a deletion that fails
 * leaves nothing held and a repeated release deletes again. A hold that ran
 * out is marked expired only after its artifacts are deleted, so a deletion
 * that fails leaves it held for the next expiry pass.
 */
import pino from "pino";
import { retentionAt, type CodeChangeRetention } from "@claw/protocol";
import type { LeaderLease } from "../infra/leader-lock.js";
import type { ArtifactStore } from "./store.js";

const logger = pino({ name: "task-artifacts" });

/** The columns a row keeps its retention in. */
export interface RetentionColumns {
  retention_state: "held" | "released" | "expired" | null;
  hold_until: string | null;
  released_at: string | null;
}

export function retentionOf(row: RetentionColumns): CodeChangeRetention | null {
  if (row.retention_state === "released" && row.released_at) return { state: "released", released_at: row.released_at };
  if (row.retention_state === "held" && row.hold_until) return { state: "held", hold_until: row.hold_until };
  if (row.retention_state === "expired" && row.hold_until) return { state: "expired", hold_until: row.hold_until };
  return null;
}

/** Why a row's artifacts can no longer be read as of `now`; null while they can. */
export function artifactsGone(row: RetentionColumns, now: Date): "artifacts_released" | "artifacts_expired" | null {
  if (row.retention_state === "released") return "artifacts_released";
  const retention = retentionOf(row);
  return retention && retentionAt(retention, now).state === "expired" ? "artifacts_expired" : null;
}

export interface ArtifactDeleter {
  store: Pick<ArtifactStore, "list">;
  deleteObjects(keys: readonly string[]): Promise<void>;
}

/**
 * Delete every object under `prefix`, at most `maxKeys`. False when the store
 * could not be listed or a deletion failed; `context` goes into the log.
 */
export async function deleteArtifactsUnder(
  prefix: string, maxKeys: number, deps: ArtifactDeleter, context: Record<string, unknown>,
): Promise<boolean> {
  try {
    const keys = (await deps.store.list(prefix, maxKeys)).map((o) => o.key);
    await deps.deleteObjects(keys);
    logger.info({ ...context, deleted: keys.length }, "task_artifacts.deleted");
    return true;
  } catch (err) {
    logger.warn({ ...context, err }, "task_artifacts.not_deleted");
    return false;
  }
}

export interface ExpirySweepResult {
  found: number;
  expired: number;
  failed: number;
}

/**
 * Expire holds that ran out: each row's artifacts are deleted, then the row is
 * moved to expired. A row whose deletion fails stays held for the next pass;
 * `markExpired` is a compare-and-swap, so a pass repeating another's changes
 * nothing.
 */
export async function expireHolds<R>(
  rows: readonly R[],
  ops: { deleteArtifacts(row: R): Promise<boolean>; markExpired(row: R): Promise<boolean> },
  lease?: LeaderLease,
): Promise<ExpirySweepResult> {
  const result: ExpirySweepResult = { found: rows.length, expired: 0, failed: 0 };
  for (const row of rows) {
    if (lease?.lost()) break;
    if (!(await ops.deleteArtifacts(row))) {
      result.failed += 1;
      continue;
    }
    if (await ops.markExpired(row)) result.expired += 1;
  }
  return result;
}
