// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { randomBytes } from "node:crypto";
import { StringCodec, type KV } from "nats";
import { isRevisionConflict } from "@claw/utils";
import { applyRunEndedIdleFields, readTerminalHold, type RunEndedParkResult } from "@claw/protocol";
// The verdict rules are imported, never restated. `usableSharedVerdict` is read
// here and by the API's orphan-handle sweep, which must not stop a sandbox this
// file is still holding for background work; one definition is what keeps the
// two answering the same question. See sandbox/bg-verdict.ts in @claw/protocol.
// Brain idle-expiry uses first confirmed empty (`quiescedAt`); destroy requires
// a sync jobs count of zero. Multi-node clusters are reclaimed after sandbox destroy.
import {
  BG_VERDICT_TTL_MS, SHARED_VERDICT_FIELDS, measuredUnderThisIdlePeriod,
  sameIdlePeriod, usableSharedVerdict,
  type BackgroundWork, type SharedVerdictFields,
} from "@claw/protocol";
import {
  SANDBOX_KEEPALIVE_INTERVAL_SEC,
  SANDBOX_KEEPALIVE_FAIL_LIMIT,
  SANDBOX_IDLE_REUSE_MS,
  BRAIN_REGISTRY_TTL_MS,
  SANDBOX_RECLAIM_CONFIRM_SWEEPS,
  SANDBOX_RECLAIM_QUIET_MS,
} from "../config.js";
import { metrics } from "../infra/metrics.js";
import { clearRetryPending, getRetryPending, isRetryPendingExpired } from "../tasks/retry-pending.js";
import { isTombstone } from "../tasks/lock.js";
import { drainKeys } from "../infra/kv-keys.js";
import { destroyHands, handsStopCeilingMs } from "./reaper.js";
import {
  bindHandsKv, handsEntryKeys, readHandsEntry, reconcileReservedKeys, retentionStore,
  readRunLeaseState, sessionHasActiveRunLease,
} from "./registry.js";
import { getAgentSandboxProvider, getSafeWorkloadProvider } from "./factory.js";
import { dagsNamingWorkload, listAllDagHandles, releaseHandlesForWorkload } from "./handles.js";
import type { HandleInfo } from "@claw/protocol";
import { reconcileTargets, renewAndReap, type RosterConfig, type RosterStore } from "./admission-roster.js";
import {
  latchRosterStale, markCensusReconciled, markRosterStale, releaseAdmission,
} from "./admission.js";
import { pingsPerSweep } from "./keepalive-capacity.js";
import pino from "pino";
import { isRetentionEntry, sessionIdFromHandsKey } from "./hands-key.js";
import { instanceFromEntry, type HandsProbeEntry } from "./container-probe.js";
import { LIVE_WORK_READ_CEILING_MS, countLiveWork } from "./live-work-gate.js";
import type { SandboxInstance } from "./provider.js";
import {
  ledgerKeyForRetention, reassertRetentions, releaseEndedRetention, releaseRetention,
} from "./retain-container.js";
import { HANDS_STATE_DIR } from "./bootstrap.js";
import { applyHold, putReclaimHold, readReclaimHold, type ReclaimHold } from "./reclaim-hold.js";
import {
  assertSandboxRunning,
  inspectSandboxJobs,
  JOBS_PROBE_BUDGET_MS,
  SandboxJobsUnavailableError,
  SandboxTerminalProbeError,
  SandboxInstanceReplacedError,
  SandboxTrackingLostError,
  type JobsProbeResult,
} from "./job-probe.js";
import {
  applyObservation, later, reclaimDecision,
  type JobsObservation, type ReclaimEvidenceFields, type ReclaimReason, type ReclaimStreak,
} from "./reclaim-evidence.js";
import { SandboxGoneError, SandboxRuntimeTerminalError } from "./errors.js";

const logger = pino({ name: "sandbox-keepalive" });
const sc = StringCodec();

/** Minimal info needed by keepalive to ping a sandbox. */
export interface SandboxEntry {
  /** undefined / "safe-workload": SaFE path; "agent-sandbox": kubernetes path. */
  provider?: "safe-workload" | "agent-sandbox";
  workloadId?: string;   // safe-workload
  platformKey?: string;  // safe-workload
  sessionId?: string;    // agent-sandbox
  sandboxName?: string;  // agent-sandbox
  namespace?: string;
  userId?: string;       // agent-sandbox: BYOK identity forwarded to the Router
  /** Multi-node cluster workload id (= message id) for cascade reclaim. */
  messageId?: string;
}

/**
 * Brain's view of a `hands.<session>` entry.
 *
 * The idle-period and verdict halves are inherited rather than restated: they
 * are read by the API's orphan sweep as well as by this file, and written by
 * `applyRunEndedIdleFields` in a third place, so the declaration lives with the
 * rules that interpret it (`@claw/protocol` sandbox/bg-verdict).
 */
interface HandsKvEntry extends SharedVerdictFields, ReclaimEvidenceFields {
  status?: "pending" | "ready" | "reclaiming" | "closing";
  provider?: "safe-workload" | "agent-sandbox";
  workloadId?: string;
  sessionId?: string;
  sandboxName?: string;
  handsUrl: string;
  sandboxImage?: string | null;
  platformKey?: string;
  token?: string;
  namespace?: string;
  userId?: string;
  createdAt?: string;
  /**
   * The key the run lease is under: the DAG root when the run has one, the
   * session otherwise. Absent on entries written before it was recorded, and
   * the readers fall back to the session for those.
   */
  runScope?: string;
  /**
   * Who holds this sandbox for REPORTING purposes -- see sandbox/attribution.ts.
   *
   * Declared here, on the shared entry type, rather than re-declared inline by
   * each reader. Every defect in this family began the same way: the fields
   * were in the bytes and in no type, so a reader that forgot them cost nothing
   * at compile time and was found in production instead. Neither field is ever
   * a precondition for reuse -- a session's next task takes the sandbox the
   * last one left warm, and that is decided at DAG-root grain elsewhere.
   */
  taskId?: string | null;
  attemptId?: string | null;
  dagRootTaskId?: string | null;
  /** False on a post-task idle reuse handle: kept for reuse but not pinged.
   *  Brain idle reclaim (or the workload hard TTL) tears it down. */
  keepalive?: boolean;
  /** Epoch ms when EnvD first reported no tracked user jobs. */
  quiescedAt?: number;
  /** Identity of the Pod and EnvD process that produced the jobs verdict. */
  podUid?: string;
  envdInstanceId?: string;
  /**
   * Per-call token used to confirm an idle write whose acknowledgement was lost.
   * The sweep does not use it.
   */
  idleWriter?: string;
  /**
   * Fleet-visible probe reservations, keyed by per-probe token. Reclaim waits
   * while any unexpired reservation remains; each probe releases only its token.
   */
  bgProbes?: Record<string, number>;
  /** Sandbox terminal reason observed after the workload reached Running. */
  terminalReason?: string;
  /** True on a handle parked by a session delete rather than by a finished task.
   *  The multi-node sweep reclaims these without waiting out the idle window,
   *  there being no next message to hold a cluster for. Set by parkHandsHandle. */
  sessionDeleted?: boolean;
  /** Multi-node cluster workload id (= message id) for destroyHands cascade. */
  messageId?: string;
}

interface KeepaliveDeps {
  kv: KV;
  /** Test seam for the EnvD jobs probe. Production never calls Hands here. */
  countActiveShells?: (url: string, token: string, owner: string) => Promise<number>;
  /** Publish a terminal sandbox event to the session event stream. */
  emitSandboxFailure?: (
    sessionId: string,
    event: Record<string, unknown>,
  ) => Promise<void>;
  /** Test seam for the durable DAG handle map, which needs JetStream otherwise. */
  listDagHandles?: () => Promise<Array<[string, Record<string, HandleInfo>]>>;
  /**
   * Test seam for freeing a released container's DAG handle -- same reason as
   * `listDagHandles`: it needs JetStream, and a sweep whose release always
   * throws never releases anything, which is not the behaviour under test.
   */
  releaseDagHandles?: (
    workloadId: string,
    opts?: { rows?: Array<[string, Record<string, HandleInfo>]> },
  ) => Promise<void>;
  /**
   * Called once when an idle sandbox's background work is seen to have finished:
   * the verdict that recorded zero jobs replaced one, from the same idle period,
   * that counted some. `key` names that finish (the sandbox and its idle period),
   * so the replica that wins the write is the only one that calls this for it.
   */
  onBackgroundWorkFinished?: (sessionId: string, key: string) => void;
  /** Test seam for the ping-phase budget. */
  pingBudgetMs?: number;
  /** Test seam for the idle-expiry budget. */
  idleExpiryBudgetMs?: number;
  /**
   * Test seam for the clock the ping deadline is measured against.
   *
   * The budget is what makes a sweep defer, and deferral is what the refresh
   * bound is stated over -- so a test that cannot move this clock cannot
   * exercise the bound at all, whatever it does to the pings themselves.
   * Never set in production.
   */
  now?: () => number;
  /**
   * The fleet-wide admission roster, where one is bound.
   *
   * Every distinct target a sweep may face holds a slot, including one reached
   * only through a handle record another replica wrote or one recovered after a
   * restart. An un-admitted target is reconciled in before this sweep serves
   * it, because the alternative is serving it from whatever capacity the
   * admitted ones leave -- which starves exactly the target holding live work.
   */
  roster?: { store: RosterStore; config: RosterConfig };
}

/** Read the authoritative user-job count for idle reclaim. */
async function probeUserProcesses(
  deps: KeepaliveDeps,
  info: HandsKvEntry,
  sessionId: string,
  opts?: { persistIdentity?: boolean },
): Promise<number> {
  return (await probeJobs(deps, info, sessionId, opts)).count;
}

/** The jobs probe with the identity it answered from, for reclaim evidence. */
async function probeJobs(
  deps: KeepaliveDeps,
  info: HandsKvEntry,
  sessionId: string,
  opts?: { persistIdentity?: boolean },
): Promise<JobsProbeResult> {
  const entry = { ...info, sessionId: info.sessionId || sessionId };
  if (deps.countActiveShells) {
    // The roster read is substituted; the control-plane check is not. A
    // workload reported absent or terminal is that regardless of who counts
    // its jobs, and the substitution must not turn it into an unknown.
    await assertSandboxRunning(entry);
    return { count: await deps.countActiveShells(info.handsUrl ?? "", info.token ?? "", sessionId) };
  }
  const result = await inspectSandboxJobs(entry);
  // Expiry CAS is conditioned on the enrollment revision. Persisting identity
  // here bumps that revision and the subsequent closing write self-collides.
  if (opts?.persistIdentity !== false) {
    await persistJobsIdentity(deps, sessionId, result);
  }
  return result;
}

/**
 * Readings of the jobs probe closer together than this are one sweep's worth of
 * evidence: several replicas may each sweep a record inside one interval, and a
 * background probe and the expiry probe can both land in the same sweep.
 */
const RECLAIM_OBSERVATION_SPACING_MS = Math.max(1, SANDBOX_KEEPALIVE_INTERVAL_SEC) * 1000 / 2;

/**
 * Evidence this process has seen that can only hold a destroy, kept beside the
 * record rather than instead of it.
 *
 * Every such reading -- a failed probe, a positive count, a reading that ends a
 * streak -- is written to the hands record under CAS, and a write can still be
 * lost: the record moves under every probe (TTL renewals, another replica's
 * sweep, a turn's reactivation), and a bounded retry can run out. A lost
 * failure marker left the streak it should have ended on the record with no
 * quiet window behind it, and the next empty reading a sweep later completed it.
 *
 * So the reading is noted here first, and every decision this process makes
 * reads the record through it (`withLocalHolds`): a write that never lands
 * cannot shorten the quiet window or let an ended streak complete, here. The
 * other replicas get it from the hold key (sandbox/reclaim-hold.ts), which
 * recordHold puts in the same step; the next write this process makes to the
 * record also carries the merged view.
 *
 * Only recordHold adds to this map. A reading noted here and not put to the
 * hold key is a hold on one replica only, which is the defect this exists to
 * close (codex round 6: the background verdict noted a positive count here,
 * lost every CAS, and another replica completed the replaced run it ended).
 */
interface LocalHold {
  failureAt?: number;
  positiveAt?: number;
  /** Per reason, when a streak of it was last ended by a contrary reading. */
  endedAt: Partial<Record<ReclaimReason, number>>;
  /** Last time anything was noted, for pruning. */
  at: number;
}

const localHolds = new Map<string, LocalHold>();

/**
 * How long a noted hold is kept. The quiet window bounds what a failure or a
 * positive count can hold; an ended streak is kept longer, since nothing but
 * this note stops the stale streak a lost write left behind from continuing.
 */
const LOCAL_HOLD_TTL_MS = Math.max(SANDBOX_RECLAIM_QUIET_MS, 60 * 60_000);

const ALL_REASONS: readonly ReclaimReason[] = ["idle_empty", "instance_replaced"];

/** The streak reasons a reading is contrary to, whatever the record holds. */
function reasonsEndedBy(obs: JobsObservation): ReclaimReason[] {
  if (obs.kind === "failure" || (obs.count ?? 0) > 0) return [...ALL_REASONS];
  // An answer from the bound instance is contrary to any replacement run.
  if (obs.kind === "count") return ["instance_replaced"];
  return [];
}

/**
 * `info` as this process knows it: the later of its own and the record's
 * failure and positive-count times, and no streak that began before a reading
 * this process saw end it.
 */
function withLocalHolds(identity: string, info: HandsKvEntry, now: number): HandsKvEntry {
  const hold = localHolds.get(identity);
  if (!hold) return info;
  if (now - hold.at > LOCAL_HOLD_TTL_MS) {
    localHolds.delete(identity);
    return info;
  }
  const merged: HandsKvEntry = {
    ...info,
    lastProbeFailureAt: later(info.lastProbeFailureAt, hold.failureAt),
    lastPositiveCountAt: later(info.lastPositiveCountAt, hold.positiveAt),
  };
  const streak = merged.reclaimStreak;
  const endedAt = streak ? hold.endedAt[streak.reason] : undefined;
  // Strictly before: a streak that starts on the very reading that ended the
  // previous one is the new run, not the old.
  if (streak && typeof endedAt === "number" && streak.firstAt < endedAt) {
    delete merged.reclaimStreak;
  }
  return merged;
}

/**
 * One jobs-probe reading as it bears on a destroy. `holds` is true when the
 * reading can only hold one: a failed probe, a positive count, or a reading
 * that ends the streak the record held (an answer from the bound instance
 * ending a replaced run, a replaced answer ending an empty one). Such a reading
 * must reach the record through persistHoldingObservation, never through a
 * single CAS whose conflict is swallowed.
 */
interface ObservedReading {
  /** The record as read, before the reading was applied. */
  base: HandsKvEntry;
  obs: JobsObservation;
  holds: boolean;
}

/**
 * The record after one jobs-probe reading; see sandbox/reclaim-evidence.ts.
 * Pure: it records nothing, so a caller that writes the result must have
 * passed the reading through recordHold first.
 */
function observe(
  deps: KeepaliveDeps, identity: string, info: HandsKvEntry, obs: JobsObservation, now?: number,
): { info: HandsKvEntry; ended: ReclaimReason[] } {
  now ??= (deps.now ?? Date.now)();
  const prev = withLocalHolds(identity, info, now);
  const fields = applyObservation(prev, obs, {
    identity,
    idleEpoch: prev.idleEpoch,
    idleSince: prev.idleSince,
    now,
    spacingMs: RECLAIM_OBSERVATION_SPACING_MS,
  });
  const before = prev.reclaimStreak;
  const after = fields.reclaimStreak;
  const ended = before && !(after && after.reason === before.reason && after.firstAt === before.firstAt)
    ? [before.reason] : [];
  return { info: { ...prev, ...fields }, ended };
}

/**
 * Apply one reading and record it (recordHold) before returning, also saying
 * whether it can only hold a destroy. Whatever the caller then writes, the
 * evidence is already where every replica's confirmation reads it.
 */
async function observeReading(
  deps: KeepaliveDeps, identity: string, info: HandsKvEntry, obs: JobsObservation,
): Promise<{ info: HandsKvEntry; reading: ObservedReading }> {
  const now = (deps.now ?? Date.now)();
  const applied = observe(deps, identity, info, obs, now);
  await recordHold(deps, identity, obs, { seen: info, ended: applied.ended, now });
  const holds = obs.kind === "failure" || (obs.count ?? 0) > 0 || applied.ended.length > 0;
  return { info: applied.info, reading: { base: info, obs, holds } };
}

function sameStreak(a: ReclaimStreak | undefined, b: ReclaimStreak | undefined): boolean {
  return !!a && !!b && a.reason === b.reason && a.firstAt === b.firstAt;
}

/** Attempts at landing a reading that can only hold a destroy. */
const HOLD_WRITE_ATTEMPTS = 3;

/**
 * The shared-hold note for one holding reading: what it holds and which
 * streaks it ends. `seen` is the record the reading was taken against, when
 * the caller holds one; a streak there that the reading does not continue is
 * recorded as ended, bound to its idle period.
 */
function holdNote(
  identity: string, now: number, obs: JobsObservation, seen?: HandsKvEntry,
): ReclaimHold {
  const note: ReclaimHold = {
    identity, endedAt: {}, endedStreaks: {}, at: now, expiresAt: now + LOCAL_HOLD_TTL_MS,
  };
  if (obs.kind === "failure") note.failureAt = now;
  else if ((obs.count ?? 0) > 0) note.positiveAt = now;
  for (const reason of reasonsEndedBy(obs)) note.endedAt[reason] = now;
  const streak = seen?.reclaimStreak;
  if (seen && streak) {
    const after = applyObservation(seen, obs, {
      identity, idleEpoch: seen.idleEpoch, idleSince: seen.idleSince, now,
      spacingMs: RECLAIM_OBSERVATION_SPACING_MS,
    }).reclaimStreak;
    if (!sameStreak(after, streak)) {
      note.endedAt[streak.reason] = later(note.endedAt[streak.reason], now);
      note.endedStreaks[streak.reason] = {
        firstAt: streak.firstAt,
        ...(streak.idleEpoch !== undefined ? { idleEpoch: streak.idleEpoch } : {}),
        ...(streak.idleSince !== undefined ? { idleSince: streak.idleSince } : {}),
      };
    }
  }
  return note;
}

/**
 * Record one jobs-probe reading as evidence that can hold a destroy: the ONLY
 * way such evidence is recorded, and it must be awaited before the reading
 * reaches any write of the hands record.
 *
 * It notes the reading in this process (see LocalHold) and, when the reading
 * holds anything -- a failed probe, a positive count, or the end of a streak --
 * puts it to the sandbox's hold key, merged as the later of each field. The
 * put is unconditional (no revision to lose), so the evidence reaches every
 * replica's confirmation whatever happens to the record CAS that follows; a
 * bucket that fails the put is logged, and the local note still holds here.
 * A reading that holds nothing (an empty roster that ends no streak) is noted
 * locally only: it is not evidence another replica needs, and putting it would
 * write the bucket on every sweep of every idle sandbox.
 *
 * `seen` is the record the reading was taken against, when the caller has
 * one: a streak there that the reading does not continue is put as ended,
 * bound to its idle period. `ended` names streaks the caller saw end on a view
 * the record does not show (this process's own holds).
 */
async function recordHold(
  deps: KeepaliveDeps,
  identity: string,
  obs: JobsObservation,
  opts: { seen?: HandsKvEntry; ended?: ReclaimReason[]; now?: number } = {},
): Promise<void> {
  const now = opts.now ?? (deps.now ?? Date.now)();
  const ended = opts.ended ?? [];
  const local = localHolds.get(identity) ?? { endedAt: {}, at: now };
  if (obs.kind === "failure") local.failureAt = later(local.failureAt, now);
  else if ((obs.count ?? 0) > 0) local.positiveAt = later(local.positiveAt, now);
  for (const reason of [...reasonsEndedBy(obs), ...ended]) {
    local.endedAt[reason] = later(local.endedAt[reason], now);
  }
  local.at = Math.max(local.at, now);
  localHolds.set(identity, local);

  const note = holdNote(identity, now, obs, opts.seen);
  for (const reason of ended) note.endedAt[reason] = later(note.endedAt[reason], now);
  const holds = obs.kind === "failure" || (obs.count ?? 0) > 0
    || ended.length > 0 || Object.keys(note.endedStreaks).length > 0;
  if (!holds) return;
  await putReclaimHold(deps.kv, note).catch((err: unknown) => {
    logger.warn(
      { identity, kind: obs.kind, err: (err as Error)?.message ?? String(err) },
      "keepalive.reclaim_hold_put_failed",
    );
  });
}

/**
 * Land a reading that can only hold a destroy (a failed probe, a positive
 * count) on the record, re-reading and re-applying it on a lost CAS.
 *
 * The first attempt may be made under a revision the caller is holding
 * (`first`), which renews the record exactly as the single write this replaces
 * did. Each retry reads the record fresh and applies the reading to whatever
 * is there, so the failure or positive-count time is merged as the later of the
 * two and the streak is ended in the same write. A reading that still cannot be
 * written is held by this process (see LocalHold), so a lost write never
 * shortens the quiet window; it is logged, not swallowed.
 *
 * Before any of that, the reading is put to the sandbox's hold key (see
 * sandbox/reclaim-hold.ts), which no revision race can refuse: the hands
 * record is renewed on every sweep and a CAS on it can lose every attempt,
 * which left the hold in this process only and let another replica destroy.
 * Every destructive confirmation reads that key.
 *
 * A positive count -- from the bound instance or a replaced one -- also clears
 * the reuse anchor (`quiescedAt`): live work restarts the reuse window.
 */
async function persistHoldingObservation(
  deps: KeepaliveDeps,
  key: string,
  identity: string,
  obs: JobsObservation,
  first?: { info: HandsKvEntry; revision: number },
): Promise<{ info: HandsKvEntry; revision: number } | null> {
  // Recorded before any write is tried, here and on the hold key: a KV that
  // fails every read below, or a CAS that loses every attempt, must hold the
  // destroy on every replica. The record as the caller read it, not through
  // this process's holds: the streak to mark ended is the one on the record,
  // which those may already hide.
  await recordHold(deps, identity, obs, { seen: first?.info });
  for (let attempt = 1; attempt <= HOLD_WRITE_ATTEMPTS; attempt++) {
    try {
      let base: HandsKvEntry;
      let revision: number;
      const reread = !(attempt === 1 && first);
      if (!reread && first) {
        base = first.info;
        revision = first.revision;
      } else {
        const e = await deps.kv.get(key);
        // Gone, or now naming another sandbox or being closed: nothing of
        // this sandbox's is left for the reading to hold.
        if (!e || isTombstone(e)) return null;
        const current = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
        if (entryIdentity(current) !== identity || isClosingStatus(current.status)) return null;
        base = current;
        revision = e.revision;
      }
      const prior = reread
        ? withLocalHolds(identity, base, (deps.now ?? Date.now)()).reclaimStreak : undefined;
      const applied = observe(deps, identity, base, obs);
      // A record that moved may carry a streak the first recording did not
      // see; its end is recorded before this write is tried, too.
      if (reread && applied.ended.length > 0) {
        await recordHold(deps, identity, obs, { seen: base, ended: applied.ended });
      }
      let next = applied.info;
      // On a record that moved since the reading was taken, the reading only
      // holds: it may end the streak there, never start or extend one, since
      // the record may now be in an idle period the reading was not about.
      if (reread) next.reclaimStreak = sameStreak(next.reclaimStreak, prior) ? prior : undefined;
      if (obs.kind !== "failure" && (obs.count ?? 0) > 0) next = { ...next, quiescedAt: undefined };
      const written = await deps.kv.update(key, sc.encode(JSON.stringify(next)), revision);
      return { info: next, revision: written };
    } catch {
      // The revision moved (or the bucket failed): re-read and re-apply.
    }
  }
  logger.warn({ identity, kind: obs.kind, attempts: HOLD_WRITE_ATTEMPTS }, "keepalive.reclaim_hold_unpersisted");
  return null;
}

function replacedObservation(err: SandboxInstanceReplacedError): JobsObservation {
  return {
    kind: "replaced",
    count: err.after.count,
    podUidAfter: err.after.podUid,
    instanceIdAfter: err.after.instanceId,
  };
}

/** Everything a destroy (or a held destroy) was shown, for the warn log. */
function reclaimEvidence(
  sessionId: string,
  info: HandsKvEntry,
  branch: string,
  probe?: { count?: number; podUid?: string; instanceId?: string },
): Record<string, unknown> {
  const streak = info.reclaimStreak;
  return {
    sessionId,
    workloadId: info.workloadId,
    sandboxName: info.sandboxName,
    branch,
    observedCount: probe?.count,
    observedCounts: streak?.counts,
    consecutive: streak?.count ?? 0,
    requiredConsecutive: SANDBOX_RECLAIM_CONFIRM_SWEEPS,
    streakFirstAt: streak?.firstAt,
    podUidBefore: info.podUid,
    podUidAfter: probe?.podUid ?? streak?.podUidAfter,
    instanceIdBefore: info.envdInstanceId,
    instanceIdAfter: probe?.instanceId ?? streak?.instanceIdAfter,
    lastProbeFailureAt: info.lastProbeFailureAt,
    lastPositiveCountAt: info.lastPositiveCountAt,
  };
}

/**
 * Whether the recorded evidence authorises a destroy for `reason`. When it
 * does not, the reading is persisted under `revision` (which also renews the
 * record's TTL) and the hold is logged; the caller then keeps the sandbox.
 */
async function confirmReclaim(
  deps: KeepaliveDeps,
  key: string,
  revision: number,
  sessionId: string,
  identity: string,
  info: HandsKvEntry,
  reason: ReclaimReason,
  probe?: { count?: number; podUid?: string; instanceId?: string },
  /** The reading `info` carries, when it was applied here and not yet written. */
  reading?: ObservedReading,
): Promise<boolean> {
  const now = (deps.now ?? Date.now)();
  // A terminal the owner has open is a use of the sandbox that no jobs roster
  // shows. Only idleness is held back: a replaced or dead instance is not
  // something a person's terminal can make worth keeping. The claim lapses on
  // its own (see `terminal-hold.ts`), so this is bounded by the panel that
  // renews it, and an unreadable claim holds for the same reason an unreadable
  // reclaim hold does.
  if (reason === "idle_empty") {
    const term = await readTerminalHold(deps.kv, sessionId, now);
    if (term.state !== "none") {
      metrics.onKeepaliveReclaimHeld(reason, "terminal_hold");
      logger.info(
        { sessionId, hold: term.state, ...(term.state === "held" ? { until: term.until } : {}) },
        "keepalive.reclaim_held_terminal",
      );
      return false;
    }
  }
  // Through what this process has seen, too: a hold whose write was lost is
  // still a hold here (see LocalHold).
  info = withLocalHolds(identity, info, now);
  const decide = (fields: HandsKvEntry) => reclaimDecision(
    fields, reason,
    { identity, idleEpoch: fields.idleEpoch, idleSince: fields.idleSince, now },
    { sweeps: SANDBOX_RECLAIM_CONFIRM_SWEEPS, quietMs: SANDBOX_RECLAIM_QUIET_MS },
  );
  let decision = decide(info);
  if (decision.allowed) {
    // And through what every replica has put to the hold key: a holding
    // reading whose record write lost every CAS is there, whichever replica
    // made it. Unreadable, it holds the destroy.
    let shared: ReclaimHold | null;
    try {
      shared = await readReclaimHold(deps.kv, identity);
    } catch (err) {
      metrics.onKeepaliveReclaimHeld(reason, "hold_unreadable");
      logger.warn(
        { ...reclaimEvidence(sessionId, info, reason, probe), err: (err as Error)?.message ?? String(err) },
        "keepalive.reclaim_hold_unreadable",
      );
      return false;
    }
    const applied = applyHold(info, shared, identity, now);
    info = applied.info;
    decision = decide(info);
    if (decision.allowed) return true;
    if (shared) {
      // Still holding: re-put so the bucket's max age does not drop it while it
      // is the only thing ending the streak on the record.
      await putReclaimHold(deps.kv, shared).catch((err: unknown) => {
        logger.warn({ identity, err: (err as Error)?.message ?? String(err) }, "keepalive.reclaim_hold_put_failed");
      });
    }
  }
  metrics.onKeepaliveReclaimHeld(reason, decision.hold);
  logger.info(
    { ...reclaimEvidence(sessionId, info, reason, probe), hold: decision.hold },
    "keepalive.reclaim_held",
  );
  if (reading?.holds) {
    // A reading that can only hold a destroy is re-read and re-applied on a
    // lost CAS: dropped, it leaves another replica the streak it ended or the
    // quiet window it opened.
    await persistHoldingObservation(deps, key, identity, reading.obs, { info: reading.base, revision });
    return false;
  }
  // ADVANCING only: the reading extends or starts a streak and ended none. A
  // lost write costs a sweep of confirmation, never the hold.
  await deps.kv.update(key, sc.encode(JSON.stringify(info)), revision).catch(() => {});
  return false;
}

/**
 * Whether `current` is still parked in the idle period `atStart` was read in.
 *
 * Matched the way persistVerdict matches a verdict: epoch for current writers,
 * `idleSince` for older ones, `idleRev` against same-millisecond reuse. A
 * reactivation clears `idleSince`, and the next park writes a new one under a
 * new revision, so no reading taken before either can pass.
 */
function stillInIdlePeriod(atStart: HandsKvEntry, current: HandsKvEntry): boolean {
  return current.keepalive === false
    && typeof current.idleSince === "number"
    && sameIdlePeriod(atStart.idleEpoch, current)
    && current.idleSince === atStart.idleSince
    && current.idleRev === atStart.idleRev;
}

/**
 * Record one reading on the current record, re-read under CAS. Used where no
 * enrollment revision is being held for a claim (the background probe).
 * Returns the record as written, or null when it could not be.
 *
 * A reading that can advance a destroy streak is about the idle period the
 * probe started in (`atStart`), and is dropped once the handle has left it: a
 * probe still in flight when a turn takes the sandbox back must not complete
 * the old period's streak against a handle that is now in use. A reading that
 * only ever holds a destroy -- a failed probe, a positive count -- is recorded
 * regardless, through persistHoldingObservation.
 */
async function recordObservation(
  deps: KeepaliveDeps, key: string, identity: string, obs: JobsObservation, atStart: HandsKvEntry,
): Promise<{ info: HandsKvEntry; revision: number } | null> {
  if (obs.kind === "failure" || (obs.count ?? 0) > 0) {
    return persistHoldingObservation(deps, key, identity, obs);
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const e = await deps.kv.get(key);
      if (!e || isTombstone(e)) return null;
      const current = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
      if (entryIdentity(current) !== identity || isClosingStatus(current.status)) return null;
      if (!stillInIdlePeriod(atStart, current) || localRegistry.has(identity)) {
        logger.info({ identity }, "keepalive.reclaim_observation_reactivated");
        return null;
      }
      // An empty or replaced answer can still end a streak: recorded first.
      const next = (await observeReading(deps, identity, current, obs)).info;
      const revision = await deps.kv.update(key, sc.encode(JSON.stringify(next)), e.revision);
      return { info: next, revision };
    } catch {
      // Re-read: the revision moved.
    }
  }
  return null;
}

function isClosingStatus(status: HandsKvEntry["status"]): boolean {
  return status === "closing" || status === "reclaiming";
}

let timer: ReturnType<typeof setInterval> | null = null;
/** Guards both the startup sweep and interval sweeps from overlap. */
let sweeping = false;
const failCounts = new Map<string, number>();

// ── In-memory registry: the primary source of truth for active sandboxes ──
// Brain itself creates these sandboxes — it knows about them without
// needing to discover them through NATS KV. NATS KV is only used as a
// secondary source to recover sessions that survived a Brain restart.
interface RegisteredSandbox {
  sessionId: string;
  entry: SandboxEntry;
  /**
   * Set on a target the walk found a retention naming, with the two records that
   * are the retention. Where the retention enrolled the target, its `sessionId`
   * is the retention's key read back as one, which names no session; where a
   * registration this replica made or a binding earlier in the walk had already
   * enrolled it, it is that one's. Either way a failure on the target is the
   * retention's to answer for: it is not an eviction's, which would stop the
   * workload the retention protects.
   */
  retention?: { key: string; ledgerKey: string };
}

const localRegistry = new Map<string, RegisteredSandbox>();


/**
 * One retained container's turn in the walk.
 *
 * It is a target like any other -- pinged, its lifetime refreshed -- and it is
 * never probed for a shell count: its key names no session, so the owner a
 * probe would ask about owns nothing, and the zero that came back would file
 * the container idle and reclaim the very work the retention protects.
 *
 * What ends a retention is the evidence that caused it reaching zero, read the
 * same way it was taken. Without this the entry is permanent and the container
 * never returns to the ordinary lifetime machinery. That read is the one
 * expensive thing on this path, and it does not happen here: the walk enrols
 * the retention and queues it, and `runRetentionReadPhase` decides whose turn it
 * is once the whole walk is known. See `retentionDeferred` for why the decision
 * cannot be made from inside the walk at all.
 *
 * Everything this does for a retention it does for every retention, with no
 * branch on whether the read will be taken this sweep: target and identity go
 * into the census, the record behind the projection is refreshed, and the
 * projection is renewed. That is what makes a deferred read free -- the
 * container is pinged and named to `renewAndReap` exactly as a read one is --
 * and it is why the refreshes now precede the read rather than following it.
 *
 * @returns false where the sweep could not complete this entry, which is not
 * the same as an entry it completed and found nothing in.
 */
async function sweepRetention(
  deps: KeepaliveDeps,
  census: TargetCensus,
  key: string,
  entry: { value: Uint8Array; revision: number },
  info: HandsKvEntry,
): Promise<boolean> {
  const held = sandboxEntryFrom(info);
  if (!held) {
    logger.error({ key }, "keepalive.retention_unaddressable");
    return false;
  }
  const sessionId = sessionIdFromHandsKey(key);
  // Under the same physical identity as every other target: a retention names
  // its own key and no session, so keying by it would give a container already
  // reached through a session binding or a DAG handle a second roster slot and
  // a second ping a sweep.
  const identity = sandboxRegistryKey(held);
  const ledgerKey = ledgerKeyForRetention(key);
  census.seenIdentities.add(identity);
  // Marked even where something else enrolled the target first -- a registration
  // this replica made when it created the sandbox, or a session binding earlier
  // in the walk -- because the retention is what says the workload still holds
  // work, and a failed ping on it must not reach the eviction that stops it. A
  // copy: the registered object is the local registry's own, and outlives this
  // sweep.
  const enrolled = census.targets.get(identity);
  if (!enrolled?.retention) {
    census.targets.set(identity, {
      ...(enrolled ?? { sessionId, entry: held }),
      retention: { key, ledgerKey },
    });
  }

  const inst = instanceFromEntry(sessionId, info as never);
  // An entry nothing can be addressed through is not queued at all rather than
  // queued and answered `unknown` every sweep: a read that can never be taken
  // would otherwise hold a place in the queue for as long as the entry exists,
  // and the bound the queue states is a number of turns.
  if (inst) census.retentionReads.set(key, { key, ledgerKey, inst });
  else logger.warn({ key }, "keepalive.retention_unreadable");

  // The record behind the projection, which this bucket expires like everything
  // else in it: written once when the retention was taken and never again, it
  // outlives the retention by one TTL window and no longer, after which a
  // projection an old replica writes over is restored from nothing. At the
  // value the projection holds, byte for byte, so what a later reassertion puts
  // back is still what was retained.
  //
  // Refreshed, never created, and before the projection rather than after it --
  // between them is the one order that cannot resurrect a retention another
  // replica has given up. `releaseRetention` removes the record first and the
  // projection second, so a release interleaved anywhere around these two
  // writes settles as removed: ahead of both, the record is gone and this
  // refuses to put it back; between them, the release's own delete of the
  // projection lands after this refresh; after both, it removes what was just
  // written. Creating the record here instead -- an unconditional put -- would
  // write it back in that middle window, and the next `reassertRetentions`
  // would restore a retention whose work had already finished.
  //
  // Both refreshes now run ahead of the read rather than only on the branch
  // where the read said the retention still holds, and that is safe on the same
  // argument: they extend the lifetime of a retention that is still held at the
  // moment they run -- nothing has read anything yet, and `unknown` is what an
  // unread retention is worth -- while the only irreversible act, the release,
  // still happens strictly after a read that answered `clear`. A release that
  // follows them in this sweep deletes what they just refreshed, and one that
  // another replica interleaves with them settles as removed by the ordering
  // above, unchanged. What the old order bought was skipping two writes on the
  // sweep that released; what it cost was that the writes could not be reached
  // at all without first spending the read.
  //
  // Its failure is not the projection's. The projection is the live protection
  // and this is only what repairs it, so a record that could not be refreshed
  // is logged and the sweep goes on to the refresh that matters.
  await refreshRetentionLedger(deps.kv, ledgerKey, entry.value);

  try {
    await deps.kv.update(key, entry.value, entry.revision);
  } catch (err) {
    // A lost revision is not a failed refresh. Every replica sweeps this key on
    // the same cadence, and replicas that read one revision cannot all write on
    // it; what a loser's conflict says is that the entry was refreshed -- or
    // released -- by someone else in this window, which is the outcome it wanted.
    // It is the same reading `refreshRetentionLedger` gives the record behind it.
    // Counted as a failure it made this replica's census incomplete: the shared
    // roster was marked stale and every claim in the fleet waited on it, over a
    // target the walk had already counted.
    //
    // Provided what the key holds now is still that retention, or nothing: an
    // older replica that is mid-rollout can put a session binding on this key (a
    // session id that starts with the reserved marker has the same name), and
    // then the workload the key names is one this walk did not count.
    if (isRevisionConflict(err) && await retentionStillStands(deps.kv, key, held)) return true;
    // This bucket expires entries on its own, so a refresh that failed and was
    // swallowed is a retained container that silently falls out of the sweep.
    logger.error({ err: (err as Error)?.message, key }, "keepalive.retention_refresh_failed");
    return false;
  }
  return true;
}

/**
 * Whether `key` still holds the retention of the workload `held` names, or
 * nothing at all -- the two things a lost revision on it can mean that leave the
 * census as complete as it was. A binding for another workload under the same
 * key, or a read that cannot say, is neither.
 */
async function retentionStillStands(kv: KV, key: string, held: SandboxEntry): Promise<boolean> {
  try {
    const now = await kv.get(key);
    if (!now || isTombstone(now)) return true;
    const value = JSON.parse(sc.decode(now.value)) as HandsKvEntry;
    const named = isRetentionEntry(value) ? sandboxEntryFrom(value) : null;
    return !!named && sameRegisteredSandbox(held, named);
  } catch {
    return false;
  }
}

/**
 * The reads a sweep may take, in the order they are owed.
 *
 * The same shape `orderedPingTargets` uses, for the same reason: everything
 * still waiting leads, in the order it has been waiting, and everything else
 * follows. What it buys here is that the schedule stops being a function of the
 * walk.
 *
 * That matters because the walk is not an order at all. `KV.keys()` enumerates
 * the last value per subject in stream-sequence order, so a key moves to the
 * back of the next walk every time anything writes it -- and this sweep writes
 * them itself: the projection refresh above touches every retention, and
 * `pingSandbox` writes the `hands.` record of every retention it pinged, from a
 * ping phase that rotates its own batch whenever its budget runs out. A scheme
 * that decides whose turn it is from a position in that walk -- a resume point,
 * a cursor, "everything from here on" -- is reading a permutation that its own
 * writes reshuffle between sweeps, and an unread retention carried ahead of the
 * resume point is skipped for being ahead of it, sweep after sweep, while its
 * refreshes keep it alive and its ping keeps its admission slot.
 *
 * A queue cannot be reshuffled by a write. Every retention still owed a read is
 * ahead of every retention that has had one, whatever order the keyspace is
 * handed over in, so each sweep the position of a waiting retention strictly
 * decreases by the number of reads that sweep took -- at least one, because the
 * budget bars *starting* a read and the phase begins with the budget whole. With
 * R retentions present, every one of them is read within R sweeps.
 *
 * Counted over the sweeps the walk could read it, which is the only kind of
 * sweep that could have served it. A key this walk failed to read is not in
 * `reads` and so is not offered here, and `rebuildRetentionQueue` leaves it
 * where it was waiting rather than dropping it; the reads that sweep does take
 * come from the same queue in the same order, so on every sweep a waiting
 * retention IS visible the phase reads either it or something ahead of it, and
 * what it reads leaves the queue -- released, or re-entering behind it. Nothing
 * enters ahead of it: a key deferred keeps the place it had, and a key seen for
 * the first time follows every key already waiting.
 */
function orderedRetentionReads(reads: Map<string, RetentionRead>): RetentionRead[] {
  const waiting = retentionDeferred.filter((key) => reads.has(key));
  const waitingSet = new Set(waiting);
  return [
    ...waiting.map((key) => reads.get(key)!),
    ...[...reads.entries()].filter(([key]) => !waitingSet.has(key)).map(([, read]) => read),
  ];
}

/**
 * Read live-work evidence out of as many retained containers as the budget
 * allows, and release the ones whose work has finished.
 *
 * A phase of its own, after the walk, rather than a decision taken inside it.
 * Three things follow from that and none of them followed from the alternative:
 *
 *   - The order is the queue's, not the keyspace's. Whose turn it is cannot be
 *     decided until the whole set of retentions is known, and inside the walk it
 *     is not known.
 *   - The budget is the phase's own wall clock, armed when the phase starts.
 *     Inside the walk the same budget had to be metered over the reads by hand,
 *     because a deadline armed at the top of the census is spent by the store
 *     round trips the walk makes -- and a store slow enough to retire it before
 *     the first retention is reached leaves nothing to read any of them with, on
 *     this sweep or any sweep after it. Here there is nothing else inside the
 *     phase to spend it.
 *   - The term it contributes to `keepaliveSweepCeilingSec()` is the phase's
 *     whole span, which is what a term in that sum has to be.
 *
 * Serial, like the evictions in the failure phase: these reads are the thing
 * being bounded, and starting several at once would make the bound a function of
 * how many containers are stuck rather than of the budget.
 */
async function runRetentionReadPhase(
  deps: KeepaliveDeps, census: TargetCensus, scanComplete: boolean,
): Promise<boolean> {
  const ordered = orderedRetentionReads(census.retentionReads);
  const clock = deps.now ?? Date.now;
  const deadline = clock() + CENSUS_READ_BUDGET_MS;
  const deferred: string[] = [];
  let complete = true;
  let taken = 0;
  let released = 0;
  for (const target of ordered) {
    // Barring the start of a read is the whole of the budget's authority; it
    // never interrupts one, which is why the ceiling pairs it with the ceiling
    // of a single read. At the head of the phase the budget is whole, so a sweep
    // always takes at least one read however long that read then holds -- which
    // is the forward progress the bound in `orderedRetentionReads` rests on.
    //
    // A read not taken is deferred rather than guessed at, and the deferral
    // costs this entry nothing: its target and its identity went into the census
    // during the walk, so the container is pinged this sweep and named to
    // `renewAndReap` like every other target, and both its records were
    // refreshed there too. `unknown` is the verdict that keeps a retention, so
    // all a deferral delays is the release of one whose work has already
    // finished -- and a retention held one sweep too long protects, where one
    // released on a guess destroys the work it was taken for.
    if (clock() >= deadline) {
      deferred.push(target.key);
      continue;
    }
    taken += 1;
    // Per entry, as the walk this phase was lifted out of already did. One
    // container's read or release is nothing to the rest of the fleet: a store
    // that refuses a delete, or a provider call that throws rather than timing
    // out, used to cost that entry its turn and no more, because every entry in
    // `collectKvTargets` is wrapped. Let it out of this loop instead and the
    // sweep exits before the roster is renewed and before a single ping goes
    // out -- so one unreachable retained container leaves every live sandbox in
    // the fleet without the refresh its idle deadline is proven against, and
    // does so again on every sweep for as long as the store keeps refusing.
    //
    // The entry is counted against the census rather than retried here: an
    // incomplete census is what stops `renewAndReap` from reaping on a fleet it
    // could not read whole, and a release that failed is exactly the case where
    // this sweep's account of the fleet is not to be trusted. The retention
    // stands meanwhile, which is the safe direction -- it protects work that may
    // already be finished rather than reclaiming work that is not.
    try {
      const live = await countLiveWork(target.inst, HANDS_STATE_DIR);
      if (live.verdict !== "clear") continue;
      // The only irreversible act on this path, and it still happens only after
      // a read that answered `clear`, on this sweep, about this container.
      // The handle first, the records second, and that order is the recovery.
      //
      // The records are what a later registration reads to know the container
      // was handed over (`mayTakeFrom`). Deleting them first and then failing to
      // free the handle leaves a handle with no evidence behind it and nothing
      // that will try again -- the entry is gone from the retention set, so no
      // later sweep revisits it, and every replacement is refused for the life
      // of the DAG. Freeing first, a failure leaves the retention standing and
      // the next sweep runs this again.
      //
      // The reverse residue is harmless: a freed handle whose records outlive it
      // by one sweep is a container that is simply released a sweep later.
      //
      // And it is not unconditional, which is the other half of the same rule.
      // `releaseHandlesForWorkload` frees EVERY DAG's handle on the workload,
      // so it may only be issued by somebody who has established that the
      // workload is nobody else's -- exactly the precondition
      // `retainInsteadOfDestroying` carries in its `releaseHandles` parameter,
      // and exactly the precondition the displaced-sandbox path cannot meet.
      // That path retains a container PRECISELY because a sibling DAG may still
      // hold it, and it therefore hands the container over with the sibling's
      // handle deliberately left in place. This sweep is what finally lets that
      // retention go, and it used to free the handle here regardless: the
      // sibling's run lease was still valid, its only reference to the sandbox
      // was deleted, and its next `sandbox.use` node failed outright. The
      // parameter protected the call that took the retention and nothing after
      // it; this is the same precondition, asked again by the caller that acts
      // on it.
      if (target.inst.id) {
        let heldBy: string[] = [];
        try {
          // Bounded on this side of the call, like every other term in the
          // phase ceiling: the release scans the whole handle table and then
          // CASes per handle, and only the enumeration carries a limit of its
          // own. A deadline here is what keeps the ceiling above a number the
          // phase can actually exceed.
          //
          // ONE enumeration under that deadline, and the previous round of this
          // code is why it has to be said out loud. The holder question was put
          // inside the same deadline on the stated grounds that it "is the same
          // scan of the same table and happens in place of the release, never
          // alongside it" -- a claim about cost, made about a path being written
          // at that moment, and never checked against
          // `releaseHandlesForWorkload`, which enumerates the table AGAIN
          // internally. So the budget that comfortably fits one scan was being
          // asked to fit two: measured against a real bucket with read latency
          // added, a scan is ~5.5s and the pair is ~11.1s against a 10s ceiling,
          // and the sweep timed out on every attempt. The timeout is not a
          // partial failure either -- it aborts before `releaseRetention`, so
          // the records are refreshed and the container is pinged again next
          // sweep, for ever.
          //
          // The rows are therefore read once, here, and both answers are taken
          // from that one read: the holder set by `dagsNamingWorkload`, and the
          // release by handing the same snapshot on. Raising the ceiling would
          // have hidden the doubling instead of removing it, and the ceiling is
          // the term `keepaliveCensusPhaseCeilingSec()` -- and every refresh gap
          // and reclaim horizon derived from it -- is stated over.
          let timer: NodeJS.Timeout;
          await Promise.race([
            (async () => {
              // Read HERE, immediately before the delete, and never carried
              // from anywhere earlier. The verdict this branch acts on is a
              // process count taken INSIDE the container, and a count of
              // processes is not an answer about who holds the container: a DAG
              // sitting between two nodes runs nothing in it and still owns the
              // handle that its next node resolves. So the two reads answer
              // different questions -- one is a container, one is a table -- and
              // the container read cannot stand in for the table read. Nor can
              // the table read come from `collectDagTargets`, which walked this
              // same table earlier in the sweep: between that walk and this line
              // sit the whole ping phase and every read this phase has already
              // taken, and a handle registered in that window would be deleted
              // on the strength of a snapshot that predates it.
              //
              // What the two answers may share is THIS read, and sharing it is
              // stricter than two reads rather than merely cheaper: with two, a
              // handle registered between them is invisible to the holder check
              // and visible to the release, so a reference nothing had ruled on
              // could be freed. With one, the set cleared and the set acted on
              // are the same set. A row that changes after the snapshot is still
              // handled at the write, where `releaseHandlesForWorkload` re-reads
              // each row and removes the name only while it still names this
              // workload, under the revision it was just read at.
              const rows = await (deps.listDagHandles ?? listAllDagHandles)();
              heldBy = dagsNamingWorkload(rows, target.inst.id);
              // Somebody still names this container, so its handle is not this
              // sweep's to take and the records that back it are not this
              // sweep's to delete either. Both stay, together: the retention
              // ledger is what `mayTakeFrom`/`retainedTaker` reads to let a
              // later registration take the name back from a handed-over
              // workload, so releasing the records while a handle still names
              // the workload would strand that handle with nothing behind it --
              // the same ordering failure the paragraph above refuses in the
              // other direction.
              if (heldBy.length > 0) return;
              await (deps.releaseDagHandles ?? releaseHandlesForWorkload)(
                target.inst.id, { rows },
              );
            })().finally(() => clearTimeout(timer)),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(
                  `dag-handle release exceeded ${HANDLE_RELEASE_CEILING_MS}ms`,
                )),
                HANDLE_RELEASE_CEILING_MS,
              );
              timer.unref?.();
            }),
          ]);
        } catch (err) {
          // Caught here, not by the outer handler: this is the one failure on
          // this path that must leave the retention exactly where it is, and it
          // is not a failed retention READ. Letting it reach the outer catch
          // marked the whole sweep incomplete and disturbed the walk's budget
          // and queue -- six of the roster-tick tests say so.
          //
          // The entry keeps its place: the records still stand, so the next
          // sweep reaches this line again. A holder read that threw lands here
          // too, and lands in the right place: an unreadable handle table is
          // not a table with nothing in it, and the release must not proceed on
          // a question it could not ask.
          logger.warn(
            { key: target.key, workloadId: target.inst.id, err: (err as Error)?.message },
            "keepalive.retention_handle_release_failed",
          );
          continue;
        }
        if (heldBy.length > 0) {
          // Reported, never silent: a retention that outlives the work it was
          // taken for is the state this phase exists to end, so an operator
          // reading "released" counts has to be able to see the ones that were
          // deliberately kept, and whose handle kept them.
          //
          // It is a deferral and not a refusal. The retention is released by
          // the first sweep that finds the last handle gone, and a handle
          // outliving its DAG does not wait on this sweep to notice: api's
          // `reapOrphanHandles` walks the same table every TASK_SWEEPER_TICK_MS,
          // and for a DAG root whose task row is terminal or missing with no
          // live work holding the workload it calls `stopSandboxByHandle`,
          // which on a RETAINED workload skips the stop and destroys the
          // mapping anyway (`sandbox.stop_skipped_retained`). So the holder set
          // shrinks without anything here having to guess at liveness -- which
          // is just as well, because it could not: the run lease is keyed by
          // `pickLockKey`, which under the default `RUN_GATE_KEY=workspace` is
          // `ws.<workspaceId>`, and a handle row carries neither that nor
          // anything to derive it from. Presence of the handle IS the holding.
          logger.warn(
            { key: target.key, workloadId: target.inst.id, heldBy },
            "keepalive.retention_kept_handle_still_held",
          );
          continue;
        }
      }
      await releaseRetention(retentionStore(deps.kv), target.key, target.ledgerKey);
      released += 1;
    } catch (err) {
      complete = false;
      logger.warn(
        { err: (err as Error)?.message, key: target.key },
        "keepalive.retention_read_failed",
      );
    }
  }
  retentionDeferred = rebuildRetentionQueue(
    retentionDeferred, census.retentionReads, deferred, scanComplete,
  );
  if (deferred.length) {
    logger.warn(
      { taken, released, deferred: deferred.length, total: ordered.length,
        budgetMs: CENSUS_READ_BUDGET_MS },
      "keepalive.census_read_deferred",
    );
  }
  return complete;
}

/**
 * The queue the next sweep inherits: every retention still owed a read, in the
 * order it has been owed.
 *
 * Rebuilt rather than pruned, because the rebuild is what keeps a released or
 * expired key out without a separate pruning step to forget. What the rebuild
 * cannot do on its own is tell the two reasons a key is missing apart. A
 * retention another replica released is gone, and a rebuild that drops it is
 * right. A retention whose `hands.` record this walk could not read is still
 * there -- still refreshed by whoever can read it, still pinged, still holding
 * its admission slot -- and a rebuild that drops it forgets a waiting position
 * that was earned. The key then re-enters at the BACK the next sweep the store
 * answers for it, and with reads that outlast the budget ahead of it that is a
 * livelock and not a delay: the sweeps it is visible for are spent on the
 * containers ahead of it, and the sweeps that would have advanced it are the
 * ones that forget it. Its work has finished and it holds a slot forever.
 *
 * So absence removes a key only from a walk that was COMPLETE, which is the one
 * state in which absence is evidence: `collectKvTargets` reports false the
 * moment any key could not be read, and a walk that read every key and did not
 * name this one is a walk saying it is gone. Anything else keeps it. A key kept
 * this way costs a queue position and nothing else -- it is not in `reads`, so
 * `orderedRetentionReads` never offers it and no sweep spends a read on it --
 * and it leaves on the first complete walk that does not name it, which is the
 * same filter that keeps a released one out.
 *
 * Order is the old queue's: a key kept or deferred holds the place it had, and
 * keys waiting for the first time follow in the order the phase deferred them.
 * That is what makes the position of a waiting retention monotone, which is
 * what the bound in `orderedRetentionReads` rests on.
 */
function rebuildRetentionQueue(
  previous: string[],
  reads: Map<string, RetentionRead>,
  deferred: string[],
  scanComplete: boolean,
): string[] {
  const deferredSet = new Set(deferred);
  const kept = previous.filter(
    (key) => deferredSet.has(key) || (!scanComplete && !reads.has(key)),
  );
  const keptSet = new Set(kept);
  return [...kept, ...deferred.filter((key) => !keptSet.has(key))];
}

/**
 * Put a retention's record back at the age it was written, if it is still there.
 *
 * On the revision it was just read at, so two replicas sweeping the same entry
 * do not both count as a refresh: the loser's conflict says the record was
 * refreshed by someone else in this window, which is the outcome it wanted.
 * A record that is simply gone is left gone -- see the ordering note above.
 */
async function refreshRetentionLedger(
  kv: KV, ledgerKey: string, value: Uint8Array,
): Promise<void> {
  try {
    const held = await kv.get(ledgerKey);
    if (!held || isTombstone(held)) {
      logger.warn({ ledgerKey }, "keepalive.retention_ledger_absent");
      return;
    }
    await kv.update(ledgerKey, value, held.revision);
  } catch (err) {
    if (isRevisionConflict(err)) return;
    logger.error(
      { err: (err as Error)?.message, ledgerKey }, "keepalive.retention_ledger_refresh_failed",
    );
  }
}

/**
 * The sandbox an entry names, or null where it names none this can address.
 *
 * safe-workload needs a workload id and platform key; agent-sandbox needs a
 * session id. An entry short of either is not a sandbox with no work in it --
 * it is one nothing can be sent to, which is a different answer.
 */
function sandboxEntryFrom(info: HandsKvEntry): SandboxEntry | null {
  const provider = info.provider === "agent-sandbox" ? "agent-sandbox" : "safe-workload";
  const usable = provider === "agent-sandbox"
    ? !!info.sessionId
    : !!(info.workloadId && info.platformKey);
  if (!usable) return null;
  return {
    provider,
    workloadId: info.workloadId,
    platformKey: info.platformKey,
    sessionId: info.sessionId,
    sandboxName: info.sandboxName,
    namespace: info.namespace,
    userId: info.userId,
    messageId: info.messageId || undefined,
  };
}

/**
 * The identity of one ping target.
 *
 * Exported because admission reserves a slot per target and has to name the
 * same thing the sweep pings: a slot bound to anything else would leave the
 * target un-admitted and reconciled in later, which is the ceiling being
 * enforced after the fact rather than before provisioning.
 */
export function pingTargetIdentity(entry: SandboxEntry): string {
  return sandboxRegistryKey(entry);
}

/**
 * What the provider assigned, and nothing logical.
 *
 * One physical sandbox is reachable under more than one logical name -- a
 * session binding and a DAG handle map naming the same container under
 * different roots -- and keying by the name it was reached through counts it
 * twice: two admission slots against one ceiling and two pings a sweep, which
 * understates the deferral count the idle-GC deadline is proven against by
 * exactly the number of doubly-named sandboxes.
 */
function sandboxRegistryKey(entry: SandboxEntry): string {
  return entry.provider === "agent-sandbox"
    ? `agent:${entry.sessionId || ""}:${entry.namespace || ""}:${entry.sandboxName || ""}`
    : `safe:${entry.workloadId || ""}`;
}

/**
 * The key holding the generation `entry` names.
 *
 * A canonical-first read returns whichever key exists, which is the wrong
 * record when both do: the local registry names one particular generation, and
 * its sibling under the other key belongs to a different, live one. Matching on
 * identity is the only way to tell them apart, so an unreadable or
 * non-matching record is passed over rather than guessed at.
 */
async function recordNamingSandbox(
  kv: KV, sessionId: string, entry: SandboxEntry,
): Promise<{ key: string; info: HandsKvEntry; record: HandsRecord } | null> {
  for (const key of handsEntryKeys(sessionId)) {
    const found = await kv.get(key).catch(() => null);
    if (!found) continue;
    try {
      const info = JSON.parse(sc.decode(found.value)) as HandsKvEntry;
      if (sameRegisteredSandbox(entry, info)) {
        return { key, info, record: { value: found.value, revision: found.revision } };
      }
    } catch { /* unreadable is not evidence that this is the record we want */ }
  }
  return null;
}

async function recordKeyNamingSandbox(
  kv: KV, sessionId: string, entry: SandboxEntry,
): Promise<string | null> {
  return (await recordNamingSandbox(kv, sessionId, entry))?.key ?? null;
}

/**
 * Delete the binding this decision was taken on.
 *
 * Not a key re-derived from the session id: during a rolling upgrade the
 * binding can sit under the legacy name, and the canonical key can hold a
 * different generation of the same session -- so re-deriving either leaves the
 * orphan behind or deletes a live sibling.
 *
 * Deleting nothing is the safe end of that: an orphan costs a sandbox until the
 * bucket TTL takes it, while deleting a sibling strands a running workload.
 */
async function deleteExpiredRetryRecord(
  kv: KV, sessionId: string, recordKey?: string, entry?: SandboxEntry,
): Promise<void> {
  const key = recordKey
    ?? (entry ? await recordKeyNamingSandbox(kv, sessionId, entry) : null);
  if (!key) {
    logger.warn({ sessionId, workloadId: entry?.workloadId },
      "keepalive.retry_pending_record_unresolved");
    return;
  }
  await kv.delete(key).catch((err) => logger.warn(
    { err: String(err), sessionId, key }, "keepalive.retry_pending_record_not_deleted",
  ));
}

/**
 * The sandbox identity a KV entry names.
 * A session key may point to different pods over time, so probe results are
 * matched against this identity before being persisted.
 */
function entryIdentity(info: HandsKvEntry): string {
  return sandboxRegistryKey({
    provider: info.provider === "agent-sandbox" ? "agent-sandbox" : "safe-workload",
    workloadId: info.workloadId,
    sessionId: info.sessionId,
    sandboxName: info.sandboxName,
    namespace: info.namespace,
  });
}

/** Drop orphaned READY sandboxes when a retryable attempt was never redelivered. */
async function shouldSkipExpiredRetry(
  deps: KeepaliveDeps,
  census: TargetCensus,
  sessionId: string,
  source: "local" | "kv",
  entry?: SandboxEntry,
  recordKey?: string,
): Promise<boolean> {
  const pending = await getRetryPending(deps.kv, sessionId);
  const nowMs = Date.now();
  if (!pending || !isRetryPendingExpired(pending, nowMs)) return false;
  const lockKey = pending.lockKey || sessionId;
  // A read that failed is not a lock that is absent. Collapsing the two with
  // `.catch(() => null)` made a KV hiccup indistinguishable from "nobody holds
  // this", and the unregister below then ran on the strength of an error.
  let activeLock: Awaited<ReturnType<typeof deps.kv.get>> | null = null;
  let lockReadFailed = false;
  try {
    activeLock = await deps.kv.get(`lock.${lockKey}`);
  } catch (err) {
    lockReadFailed = true;
    logger.warn({ err, sessionId, lockKey }, "keepalive.retry_lock_read_failed");
  }
  if (lockReadFailed) {
    // Nothing is known, so nothing is released: the next sweep asks again.
    return false;
  }
  // A released lease reads back as a tombstone, not a miss.
  if (activeLock && !isTombstone(activeLock)) {
    logger.warn(
      {
        sessionId,
        source,
        lockKey,
        attempt: pending.attempt,
        messageId: pending.messageId,
        reasonClass: pending.reasonClass,
        workloadId: entry?.workloadId || pending.workloadId,
        deadlineMs: pending.deadlineMs,
        deadlineIso: new Date(pending.deadlineMs).toISOString(),
      },
      "keepalive.retry_pending_expired_but_lock_active",
    );
    return false;
  }

  // The retry owned one generation of this session. A pending record is
  // session-scoped, so the sibling generation's handle sees it too -- and that
  // sibling can be live. A record naming something else is not this retry's to
  // stop, and stays an ordinary target of the walk.
  if (pending.workloadId && entry?.workloadId && pending.workloadId !== entry.workloadId) {
    return false;
  }


  // Resolved by identity, not by whichever key answers first: during a rolling
  // upgrade the canonical key can hold a different, live generation, and both
  // the stop and the delete have to land on the one this retry owned.
  let record: Awaited<ReturnType<typeof recordNamingSandbox>> = null;
  try {
    record = entry ? await recordNamingSandbox(deps.kv, sessionId, entry) : null;
  } catch (err) {
    logger.warn({ err, sessionId }, "keepalive.retry_pending_entry_read_failed");
    return false;
  }
  if (!record) {
    // Nothing on record names it, so there is nothing to stop and nothing this
    // may delete -- deleting the record that does answer would strand the
    // workload it names. The orphan, if there is one, is left to the bucket TTL.
    unregisterSandbox(sessionId, entry);
    await clearRetryPending(deps.kv, sessionId, pending.lockKey);
    logger.warn(
      { sessionId, source, workloadId: entry?.workloadId || pending.workloadId },
      "keepalive.retry_pending_record_unresolved",
    );
    return true;
  }

  const named = record;
  const info = named.info;

  // An undelivered retry says nothing about what is running inside the
  // sandbox, and this path stops the workload rather than only dropping its
  // pointer -- so the reclaim evidence has to be asked for at the destructive
  // boundary (confirm below), not from the walk-time peek cache. A background
  // shell started by an earlier task of this session outlives the message that
  // started it; the lock this retry released is a statement about that
  // message, not about the container. READY / keepalive:true handles never
  // carry a usable peek verdict here (clearIdleMarkers / registerSandbox wipe
  // it), so peeking would always pass and stop live work.
  //
  // Walk-time lease filter only: the queue confirm rechecks lease and lock
  // after the (bounded) delay before destroyHands. Unknown is not free.
  {
    const scope = typeof info.runScope === "string" && info.runScope
      ? info.runScope : sessionId;
    if ((await readRunLeaseState(deps.kv, scope)) !== "free") return false;
  }

  // Stop the workload (and messageId-scoped MN cluster) before dropping the
  // hands pointer. Control-plane idle-GC no longer cleans up after a bare KV
  // delete, so releasing the pointer alone would orphan the sandbox until its
  // workload timeout.
  const known: HandsProbeEntry = {
    provider: info.provider,
    workloadId: info.workloadId || entry?.workloadId || pending.workloadId,
    platformKey: info.platformKey || entry?.platformKey,
    token: info.token,
    sessionId: info.sessionId || entry?.sessionId,
    sandboxName: info.sandboxName || entry?.sandboxName,
    namespace: info.namespace || entry?.namespace,
    userId: info.userId || entry?.userId,
    // Only from the handle. `pending.messageId` is the message the retry was
    // for, which every session has; the cascade field is a multi-node cluster
    // id, which only a multi-node handle records. Backfilled from the retry it
    // sent every single-node teardown looking for clusters that never existed.
    messageId: info.messageId || entry?.messageId,
  };

  // Queued, not awaited: this runs inside the serial walk of the bucket, and a
  // stop carries its own retries and sleeps. Run here, one unresponsive control
  // plane spends the sweep on teardowns and the ping phase behind it never
  // renews a live record. The queue is bounded by the idle-expiry budget, and
  // the bookkeeping below is only correct once the stop has succeeded, so it
  // travels with the item rather than running now.
  if (teardownDeferred(sessionId, nowMs)) return true;
  if (census.expiredRetriesQueued.has(sessionId)) return true;
  census.expiredRetriesQueued.add(sessionId);
  census.teardowns.push({
    sessionId,
    info: known,
    token: info.token,
    site: "retry_pending_stop_retry",
    confirm: () => confirmExpiredRetryStop(
      deps, sessionId, info, lockKey, named.key, named.record, known,
    ),
    after: async () => {
      unregisterSandbox(sessionId, entry);
      // A teardown that owned the record has already removed it under its own
      // CAS; only one it could not claim is left for this to drop.
      if (entry && await recordKeyNamingSandbox(deps.kv, sessionId, entry)) {
        await deleteExpiredRetryRecord(deps.kv, sessionId, recordKey, entry);
      }
      await clearRetryPending(deps.kv, sessionId, pending.lockKey);
      logger.warn(
        {
          sessionId,
          source,
          attempt: pending.attempt,
          messageId: pending.messageId,
          lockKey,
          reasonClass: pending.reasonClass,
          reason: pending.reason,
          workloadId: entry?.workloadId || pending.workloadId,
          graceSec: pending.graceSec,
          ageMs: nowMs - pending.createdAtMs,
          createdAtMs: pending.createdAtMs,
          createdAtIso: new Date(pending.createdAtMs).toISOString(),
          deadlineMs: pending.deadlineMs,
          deadlineIso: new Date(pending.deadlineMs).toISOString(),
          expiredByMs: nowMs - pending.deadlineMs,
        },
        "keepalive.retry_pending_expired",
      );
    },
  });
  return true;
}

/**
 * Destructive-boundary evidence for an expired retry-pending stop.
 *
 * Same shape as idle reclaim: only an explicit empty jobs roster authorises
 * destroyHands, and after that probe the enrollment must still be claimable
 * through claimIdleStop (lock / lease / identity / ready→closing CAS). Lock
 * and run-lease are checked before the probe as a cheap filter, then again
 * after it -- a redelivery that lands during the probe window must win.
 */
async function confirmExpiredRetryStop(
  deps: KeepaliveDeps,
  sessionId: string,
  info: HandsKvEntry,
  lockKey: string,
  recordKey: string,
  enrollment: HandsRecord,
  expected: SandboxEntry,
): Promise<boolean> {
  try {
    const lock = await deps.kv.get(`lock.${lockKey}`);
    if (lock && !isTombstone(lock)) {
      logger.warn(
        { sessionId, lockKey, workloadId: info.workloadId },
        "keepalive.retry_pending_stop_deferred_lock_active",
      );
      return false;
    }
  } catch (err) {
    logger.warn({ err, sessionId, lockKey }, "keepalive.retry_pending_stop_lock_read_failed");
    return false;
  }
  {
    const scope = typeof info.runScope === "string" && info.runScope
      ? info.runScope : sessionId;
    if ((await readRunLeaseState(deps.kv, scope)) !== "free") {
      logger.info(
        { sessionId, workloadId: info.workloadId },
        "keepalive.retry_pending_stop_deferred_run_lease",
      );
      return false;
    }
  }
  if (!canProbeJobs(info, sessionId)) {
    logger.warn(
      { sessionId, workloadId: info.workloadId },
      "keepalive.retry_pending_stop_deferred_unprobeable",
    );
    return false;
  }
  const identity = entryIdentity(info);
  // Enrollment revision is taken here, not at walk queue time: the KV walk may
  // renew the same key after the teardown was queued, and a stale revision
  // would self-collide on the closing CAS.
  let enrollmentNow = enrollment;
  let infoNow = info;
  try {
    const fresh = await deps.kv.get(recordKey);
    if (!fresh || isTombstone(fresh)) return false;
    const parsed = JSON.parse(sc.decode(fresh.value)) as HandsKvEntry;
    if (!sameRegisteredSandbox(expected, {
      provider: parsed.provider === "agent-sandbox" ? "agent-sandbox" : "safe-workload",
      workloadId: parsed.workloadId,
      platformKey: parsed.platformKey,
      sessionId: parsed.sessionId,
      sandboxName: parsed.sandboxName,
      namespace: parsed.namespace,
    })) {
      logger.info(
        { sessionId, workloadId: info.workloadId },
        "keepalive.retry_pending_stop_deferred_identity",
      );
      return false;
    }
    infoNow = { ...info, ...parsed };
    enrollmentNow = { value: fresh.value, revision: fresh.revision };
  } catch {
    return false;
  }
  const claimRevision = enrollmentNow.revision;
  let probed: JobsProbeResult;
  try {
    probed = await probeJobs(deps, infoNow, sessionId, {
      persistIdentity: false,
    });
    const running = probed.count;
    if (running > 0) {
      logger.info(
        { sessionId, workloadId: infoNow.workloadId, running },
        "keepalive.retry_pending_stop_deferred_jobs_busy",
      );
      // Live work holds the destroy on every replica: landed even when the
      // record moved during the probe (see persistHoldingObservation).
      await persistHoldingObservation(
        deps, recordKey, identity, { kind: "count", count: running },
        { info: infoNow, revision: claimRevision },
      );
      return false;
    }
  } catch (err) {
    if (!(err instanceof SandboxTerminalProbeError) && !(err instanceof SandboxInstanceReplacedError)) {
      // A failed read ends any destroy streak and opens the quiet window.
      await recordFailedProbe(deps, recordKey, identity, infoNow, claimRevision);
    }
    // Unavailable / tracking_lost / soft control-plane faults never authorise
    // a stop. Terminal/absent are conclusions about the workload, not a zero
    // roster, and this path is only for reclaiming an orphaned READY handle.
    logger.warn(
      {
        err: (err as Error)?.message ?? String(err),
        sessionId,
        workloadId: infoNow.workloadId,
      },
      "keepalive.retry_pending_stop_evidence_unavailable",
    );
    return false;
  }

  // Probe window: a redelivery may have taken the lock or run lease, or written
  // a new generation onto the same key. Recheck and CAS via claimIdleStop.
  try {
    const lock = await deps.kv.get(`lock.${lockKey}`);
    if (lock && !isTombstone(lock)) {
      logger.warn(
        { sessionId, lockKey, workloadId: infoNow.workloadId },
        "keepalive.retry_pending_stop_deferred_lock_active",
      );
      return false;
    }
  } catch (err) {
    logger.warn({ err, sessionId, lockKey }, "keepalive.retry_pending_stop_lock_read_failed");
    return false;
  }
  let claimedInfo = infoNow;
  try {
    const latest = await deps.kv.get(recordKey);
    if (!latest || isTombstone(latest)) return false;
    const parsed = JSON.parse(sc.decode(latest.value)) as HandsKvEntry;
    if (!sameRegisteredSandbox(expected, {
      provider: parsed.provider === "agent-sandbox" ? "agent-sandbox" : "safe-workload",
      workloadId: parsed.workloadId,
      platformKey: parsed.platformKey,
      sessionId: parsed.sessionId,
      sandboxName: parsed.sandboxName,
      namespace: parsed.namespace,
    })) {
      logger.info(
        { sessionId, workloadId: infoNow.workloadId },
        "keepalive.retry_pending_stop_deferred_identity",
      );
      return false;
    }
    claimedInfo = { ...infoNow, ...parsed };
  } catch {
    return false;
  }
  // Same confirmation as idle expiry: one empty roster does not stop a sandbox.
  const observed = await observeReading(deps, identity, claimedInfo, { kind: "count", count: 0 });
  claimedInfo = observed.info;
  if (!(await confirmReclaim(
    deps, recordKey, claimRevision, sessionId, identity, claimedInfo, "idle_empty", probed,
    observed.reading,
  ))) {
    return false;
  }
  const claimedStop = await claimIdleStop(
    deps, recordKey, identity, sessionId, claimedInfo, claimRevision, enrollmentNow,
    undefined,
    { collectingIdentity: identity, expected },
  );
  if (claimedStop) {
    logger.warn(
      reclaimEvidence(sessionId, claimedInfo, "idle_empty_retry_pending", probed),
      "keepalive.reclaim_destroy",
    );
    metrics.onKeepaliveReclaim("idle_empty");
  }
  return claimedStop;
}

/** Register a sandbox for keepalive pinging. Called by ensureHands. */
export function registerSandbox(sessionId: string, entry: SandboxEntry): void {
  const key = sandboxRegistryKey(entry);
  // A new task invalidates verdicts measured before it took the sandbox.
  forgetBackgroundWork(key);
  localRegistry.set(key, { sessionId, entry });
  logger.info({ sessionId, workloadId: entry.workloadId }, "keepalive.registered");
}

function sameRegisteredSandbox(a: SandboxEntry, b: SandboxEntry): boolean {
  const aAgent = a.provider === "agent-sandbox";
  const bAgent = b.provider === "agent-sandbox";
  if (aAgent !== bAgent) return false;
  return aAgent
    ? !!(
      a.sessionId
      && a.sessionId === b.sessionId
      && a.sandboxName
      && a.sandboxName === b.sandboxName
      && (a.namespace || "") === (b.namespace || "")
    )
    : !!(a.workloadId && a.workloadId === b.workloadId);
}

/**
 * Unregister a sandbox. With `known`, only remove that exact registration;
 * a DAG sibling may have replaced the session-keyed local entry meanwhile.
 */
export function unregisterSandbox(
  sessionId: string,
  known?: SandboxEntry,
  /**
   * Whether this sandbox is finished with.
   *
   * A turn that ends stops pinging its sandbox but keeps the handle for the
   * next message, and a background shell started in that turn is expected to
   * still be there. Releasing the slot then hands the ceiling to somebody else
   * while the sandbox is still a target the sweep will reconcile back in --
   * which is the over-cap state admission exists to prevent, reached through
   * ordinary use.
   */
  opts: { releaseSlot?: boolean } = { releaseSlot: true },
): void {
  const keys = known
    ? [sandboxRegistryKey(known)]
    : [...localRegistry.entries()]
      .filter(([, value]) => value.sessionId === sessionId)
      .map(([key]) => key);
  let had = false;
  for (const key of keys) {
    had = localRegistry.delete(key) || had;
    failCounts.delete(key);
    // The slot goes with the target where the target is gone. Held past that,
    // it counts against the ceiling for a sandbox that no longer exists and an
    // ordinary teardown becomes a capacity refusal for the next request.
    if (opts.releaseSlot !== false) {
      void releaseAdmission(key).then((ok) => {
        if (!ok) logger.error({ sessionId, key }, "keepalive.admission_release_unconfirmed");
      });
    }
  }
  if (had) {
    logger.info({ sessionId }, "keepalive.unregistered");
  }
}

/** Number of locally active sandbox identities for a session. */
export function registeredSandboxCount(sessionId: string): number {
  let count = 0;
  for (const registered of localRegistry.values()) {
    if (registered.sessionId === sessionId) count++;
  }
  return count;
}

/**
 * Resolve an unacknowledged idle update by matching its per-call writer token.
 * A matching revision with another token means a concurrent park superseded it.
 */
async function idleWriteOutcome(
  kv: KV,
  kvKey: string,
  witness: string,
  revision: number,
): Promise<"parked" | "superseded" | "unverified"> {
  try {
    const latest = await kv.get(kvKey);
    if (!latest) return "unverified";
    const info = JSON.parse(sc.decode(latest.value)) as HandsKvEntry;
    if (info.idleWriter === witness) return "parked";
    return info.idleRev === revision ? "superseded" : "unverified";
  } catch {
    return "unverified";
  }
}

/**
 * Mark a READY `hands.<sid>` entry idle (keepalive:false) so it is kept as a
 * reuse handle but no longer pinged. The promise reports failures rather than
 * rejecting, and unreadable ownership entries are preserved.
 *
 * `stillOwned`, when given, is the caller's claim that it is still the run this
 * entry belongs to, asked after the entry has been read and before anything is
 * written: a check made before the call is a read's round trip older than the
 * entry it is about to rewrite, and in that time the run can lose its lock and a
 * successor reuse the sandbox. A claim that no longer holds writes nothing and
 * reports `superseded`, as a write that lost to the successor's would.
 */
export function markHandsIdle(
  kv: KV,
  sessionId: string,
  known: SandboxEntry | string,
  opts: { stillOwned?: () => boolean } = {},
): Promise<RunEndedParkResult> {
  return readHandsEntry(kv, sessionId)
    .then(async (entry): Promise<RunEndedParkResult> => {
      if (!entry) return { outcome: "gone" };
      // A deleted key is not an absent one to `kv.get`: it answers with the
      // tombstone, whose value is empty. Parsed, that reads as an unreadable
      // entry -- which the adoption undo reports as an undo that did not
      // happen, when in fact there is nothing left to park.
      if (entry.entry.operation === "DEL" || entry.entry.operation === "PURGE") {
        return { outcome: "gone" };
      }
      if (entry.entry.value.length === 0) return { outcome: "gone" };
      const kvKey = entry.entry.key;
      let info: HandsKvEntry;
      try {
        info = JSON.parse(entry.value) as HandsKvEntry;
      } catch (err) {
        // Preserve unreadable ownership data for repair or natural TTL expiry.
        logger.warn(
          { err: (err as Error)?.message || String(err), sessionId },
          "hands.mark_idle_unreadable",
        );
        return { outcome: "skipped", reason: "unreadable" };
      }
      // Only keep a READY handle that still points at the workload we ran on.
      if (info.status !== "ready") return { outcome: "skipped", reason: "not_ready" };
      const sameTarget = typeof known === "string"
        ? !(known && info.workloadId && info.workloadId !== known)
        : sameRegisteredSandbox(known, info);
      if (!sameTarget) return { outcome: "skipped", reason: "other_sandbox" };
      if (opts.stillOwned && !opts.stillOwned()) return { outcome: "superseded" };

      // Verdicts measured while the task held the sandbox cannot cross re-idling.
      forgetBackgroundWork(sandboxRegistryKey({
        provider: info.provider === "agent-sandbox" ? "agent-sandbox" : "safe-workload",
        workloadId: info.workloadId,
        sessionId: info.sessionId,
        sandboxName: info.sandboxName,
        namespace: info.namespace,
      }));

      // All run-ended parkers must open idle periods with the same field set.
      applyRunEndedIdleFields(
        info as unknown as Record<string, unknown>,
        Date.now(),
        entry.revision,
      );
      delete info.quiescedAt;
      // Conditional update prevents resurrecting a concurrently deleted handle.
      const witness = nextEntryToken();
      info.idleWriter = witness;
      try {
        await kv.update(kvKey, sc.encode(JSON.stringify(info)), entry.revision);
      } catch (err) {
        if (isRevisionConflict(err)) throw err;
        const landed = await idleWriteOutcome(kv, kvKey, witness, entry.revision);
        if (landed === "unverified") throw err;
        logger.info({ sessionId, landed }, "hands.mark_idle_ack_lost");
        return { outcome: landed };
      }
      return { outcome: "parked" };
    })
    .catch((err): RunEndedParkResult => {
      if (isRevisionConflict(err)) {
        // Deleted or rewritten while we were deciding; whoever did it wins.
        logger.info({ sessionId }, "hands.mark_idle_superseded");
        return { outcome: "superseded" };
      }
      logger.warn({ err: err?.message || String(err), sessionId }, "hands.mark_idle_failed");
      return { outcome: "failed", error: err };
    });
}

/** Local measured-verdict reuse interval. */
const BG_PROBE_TTL_MS = 5 * 60_000;
const BG_PROBE_REFRESH_MS = 4 * 60_000;

/**
 * Consecutive unanswered probes before reporting an unreconciled handle.
 */
const BG_UNKNOWN_TOLERANCE = 5;
/**
 * Failed-probe streak lifetime. It must cover the interval until the same replica
 * revisits an identity, which can span several fleet rotations.
 */
const BG_UNKNOWN_STREAK_TTL_MS = 4 * 60 * 60_000;

/**
 * Fleet probe concurrency cap per replica. Deferred candidates remain `unknown`
 * and are rotated into later sweeps.
 */
const BG_PROBE_MAX_IN_FLIGHT = 8;
const IDLE_EXPIRY_MAX_IN_FLIGHT = 4;

/**
 * How long a teardown that failed waits before the walk offers it again.
 *
 * A stop that cannot succeed leaves its record `closing`, and the walk reaches
 * a `closing` record every sweep. Attempted unconditionally, one unreachable
 * control plane makes every sweep re-pay the stop's full cost for a set that
 * never shrinks, and the phase that renews every live record is the one behind
 * it. Deferring converges the cost without abandoning the teardown: the record
 * stays, and the next sweep past the backoff tries again.
 *
 * Derived from the sweep cadence rather than fixed, because a backoff at or
 * below one interval expires before the next sweep reaches the record and defers
 * nothing at all. A fixed number would read as a backoff while being none on
 * any deployment whose interval caught up with it.
 *
 * Kept in memory rather than on the record. The cost being bounded is this
 * replica's sweep, a replica that restarted has no teardown of its own left to
 * defer, and writing it would put a conditional update in the path of a stop
 * that is already failing.
 */
// Capped below the bucket TTL: a closing record is not renewed by the ping
// phase, so a backoff at or above the TTL expires the entry before the retry
// can fire and silently abandons the stop.
export const TEARDOWN_RETRY_BACKOFF_MS = Math.min(
  Math.max(1, SANDBOX_KEEPALIVE_INTERVAL_SEC) * 5 * 1000,
  Math.max(1, Math.floor(BRAIN_REGISTRY_TTL_MS / 2)),
);
const teardownRetryAt = new Map<string, number>();

/**
 * Drop the backoffs whose wait has passed.
 *
 * `teardownDeferred` clears an entry when it is asked about one, and a handle
 * that leaves the bucket is never asked about again -- so without this the map
 * keeps a row per session that was ever deferred, for the life of the process.
 */
function pruneTeardownBackoff(now: number): void {
  for (const [sessionId, until] of teardownRetryAt) {
    if (now >= until) teardownRetryAt.delete(sessionId);
  }
}

/** Whether a teardown that failed is still inside its backoff. */
function teardownDeferred(sessionId: string, now: number): boolean {
  const until = teardownRetryAt.get(sessionId);
  if (until === undefined) return false;
  if (now >= until) {
    teardownRetryAt.delete(sessionId);
    return false;
  }
  return true;
}

/**
 * Refresh every target the census still holds after a phase that can outlast a
 * single bucket TTL between the walk's renew and the ping phase's.
 */
async function renewCensusTargets(
  deps: KeepaliveDeps,
  targets: Map<string, RegisteredSandbox>,
): Promise<void> {
  for (const registered of targets.values()) {
    const sid = registered.entry.sessionId || registered.sessionId;
    if (!sid) continue;
    try {
      const existing = await readHandsEntry(deps.kv, sid);
      if (!existing) continue;
      await deps.kv.update(existing.key, existing.entry.value, existing.revision);
    } catch {
      // The ping phase retries; a missed refresh here is not a stop.
    }
  }
}

/** Refresh hands keys still held after the idle-expiry phase. */
async function renewIdleExpiryCandidates(
  deps: KeepaliveDeps,
  expiries: Array<{ candidate: ProbeCandidate }>,
): Promise<void> {
  for (const { candidate } of expiries) {
    const sid = candidate.sessionId;
    if (!sid) continue;
    try {
      const existing = await readHandsEntry(deps.kv, sid);
      if (!existing) continue;
      await deps.kv.update(existing.key, existing.entry.value, existing.revision);
    } catch {
      // Same stance as renewCensusTargets: a missed refresh is not a stop.
    }
  }
}

/** Refresh parked idle handles that are still inside the reuse window. */
async function renewIdleHolds(
  deps: KeepaliveDeps,
  holds: Array<{ sessionId: string }>,
): Promise<void> {
  for (const { sessionId: sid } of holds) {
    if (!sid) continue;
    try {
      const existing = await readHandsEntry(deps.kv, sid);
      if (!existing) continue;
      await deps.kv.update(existing.key, existing.entry.value, existing.revision);
    } catch {
      // A missed refresh is not a stop; the next sweep asks again.
    }
  }
}

/**
 * Cutoff for starting idle expiries in one sweep, a quarter of the record TTL.
 * The ping phase behind it needs what is left to renew every live record before
 * the bucket drops it.
 */
const IDLE_EXPIRY_BUDGET_MS = Math.max(1_000, Math.floor(BRAIN_REGISTRY_TTL_MS / 4));

/**
 * Reservation deadline for a probe and its verdict write. It is shorter than
 * the probe cadence so abandoned reservations cannot defer reclaim indefinitely.
 */
const BG_PROBE_RESERVE_MS = 60_000;

/**
 * Conditional-write retries for publishing a probe reservation. Exhaustion
 * leaves the handle `unknown` and defers the probe to a later sweep.
 */
const BG_PROBE_RESERVE_ATTEMPTS = 8;

/**
 * Retry ceiling for a `running` verdict that loses conditional updates. Running
 * must outlast concurrent idle writes, but a persistent store fault stays bounded.
 */
const BG_VERDICT_WRITE_ATTEMPTS = 64;

/**
 * Retry ceiling for an `idle` verdict. Lower than a running one, which still
 * outlasts it under contention, but not one: every sweep writes this key -- the
 * window on a working handle, the record renewal behind it, a probe reservation
 * -- and a fleet has more than one replica sweeping. A single attempt made an
 * empty roster contingent on landing in a gap between those writes, and a
 * verdict that never lands leaves the sandbox held. Yielding to a newer running
 * verdict is the guard below, not this ceiling.
 */
const BG_IDLE_VERDICT_WRITE_ATTEMPTS = 8;

/**
 * How long the retention read phase may go on starting live-work reads.
 *
 * A budget rather than a count, and for the same reason the failure phase has
 * one: each retention's read awaits a container exec, so a fleet of
 * unresponsive retained containers makes an unbudgeted phase fleet-sized -- and
 * the declared sweep span, which every refresh gap and the reclaim horizon are
 * derived from, becomes a number the sweep routinely exceeds.
 *
 * Sized by subtraction, not by taste. What the declared span has to cover is the
 * phase's whole worst case, which is this budget plus `LIVE_WORK_READ_CEILING_MS`
 * for the one read the budget lets start; `keepaliveCensusPhaseCeilingSec()` is
 * that sum and 50s is what the span was already sized for. The per-read term used
 * to name the container's 20s command timeout, which the provider does not hold
 * the awaited call to -- it adds transport slack on top, and the SaFE path can
 * add a status lookup after that -- so the real term is 35s and the honest budget
 * at an unchanged phase ceiling is 15s. Paying for a true term out of the budget
 * rather than out of the span is deliberate: the span is what the operator's
 * config envelope is checked against, and moving it a second time would narrow
 * that envelope again for a correction that costs the schedule nothing.
 *
 * It costs the schedule nothing because what the budget buys is throughput, not
 * progress. Progress is one read a sweep, which is guaranteed at any budget at
 * all -- the budget bars the *starting* of a read and the phase starts with it
 * whole -- and that guarantee is the whole of the bound in
 * `orderedRetentionReads`. What 15s still buys is hundreds of reads a sweep from
 * containers that answer, which is every sweep in which nothing is wrong, and
 * one read a sweep from a fleet that will not answer, which is the case the
 * bound is stated for.
 *
 * Metered by the phase's own wall clock, which it can be because the phase runs
 * after the walk and contains nothing but these reads. Metering it inside the
 * walk was the only thing that made the number mean what its name says while the
 * walk was also spending it on store round trips.
 */
const CENSUS_READ_BUDGET_MS = 15_000;
/**
 * The ceiling on freeing a released container's DAG handle.
 *
 * This work happens inside the retention read phase, after the read that
 * answered `clear`, so it lands on the same wall clock the phase's ceiling is
 * stated over -- and it is a full-table scan plus a CAS per handle, neither of
 * which the scan's own 10s enumeration limit bounds end to end. Unbounded, a
 * phase whose stated worst case is `CENSUS_READ_BUDGET_MS +
 * LIVE_WORK_READ_CEILING_MS` could exceed it, and every span and refresh
 * interval derived from that number would be wrong by however long the cleanup
 * took.
 *
 * ONE scan is what this number is sized for, and the census phase is why it is
 * not simply raised when the work under it grows. This term is the difference
 * between `keepaliveCensusPhaseCeilingSec()` and the budget the census reads
 * actually get: `CENSUS_READ_BUDGET_MS` was sized by subtracting the other two
 * terms from a 50s span the operator's config envelope is already checked
 * against, so every second added here is a second taken off the reads, or a
 * second added to a span that has been deliberately held still twice. When a
 * caller needs a second question answered over the same table, the answer is to
 * make it share the one enumeration -- `releaseHandlesForWorkload` takes the
 * rows -- not to buy it a second one out of this.
 *
 * Exceeding it is not a failure of the sweep: the retention records stay, so the
 * next sweep tries again -- the same recovery a refused CAS already gets. It IS
 * a failure of the release, though, and of the retention delete sequenced behind
 * it, so a ceiling that the ordinary case cannot fit inside is a container
 * retained for ever rather than a container retained one sweep longer.
 */
const HANDLE_RELEASE_CEILING_MS = 10_000;
/**
 * Every retention the last read phase left unread, in the order it deferred
 * them.
 *
 * The whole queue rather than a resume point, and this is the correction the
 * previous three rounds were each one step short of. A resume point is a
 * position in the walk, and the walk is `KV.keys()` -- last value per subject in
 * stream-sequence order, which is to say ordered by each key's most recent
 * write. This sweep writes those keys: it refreshes every retention's
 * projection, and `pingSandbox` rewrites the `hands.` record of every retention
 * it managed to ping, out of a ping phase that rotates its own batch whenever
 * its budget runs out. So consecutive sweeps are handed different permutations,
 * an unread retention can be carried ahead of the saved resume point, and being
 * ahead of it is exactly what the resume point takes as "has already had its
 * turn". It is skipped, refreshed, pinged, and skipped again -- holding an
 * admission slot after its work has finished, which is the leak this whole
 * mechanism exists to close.
 *
 * A queue is not a position, so nothing a write does to the keyspace can move
 * anything in it. The order is only ever "how long have you waited", the walk
 * decides nothing but where a retention first entered, and the bound in
 * `orderedRetentionReads` follows from the queue alone.
 *
 * It is also not a set, which is where the round before this one stopped: a set
 * records that a read was deferred and not how long it has been waiting, so with
 * four stuck containers and two reads a sweep the membership check alternates
 * between the first two pairs forever and the tail never comes up.
 *
 * Process-local, like every other rotation state here (`pingDeferred`,
 * `bgProbeCursor`). A restart empties it, which starts the cycle over from the
 * walk order: at most one extra cycle of waiting for a retention that was near
 * the front, and never a release, since nothing in the queue decides a verdict
 * -- an unread retention is `unknown`, and `unknown` keeps what it protects.
 */
let retentionDeferred: string[] = [];
/**
 * The point at which a census's own store latency is worth saying out loud.
 *
 * Reported, not enforced. The discovery half of a census is every handle record
 * the sweep has to renew and every target it has to name to `renewAndReap`;
 * cutting it off at a budget would drop the tail of the keyspace out of both,
 * which costs a live sandbox its refresh -- a worse outcome than the slow sweep
 * it would be protecting the span from. So the reads are held apart from it in
 * a phase of their own and the latency itself is surfaced, because a census
 * whose store round trips alone cost as much as the entire bounded read phase
 * is a store problem, and nothing this file can schedule its way out of.
 */
const CENSUS_DISCOVERY_REPORT_MS = CENSUS_READ_BUDGET_MS + LIVE_WORK_READ_CEILING_MS;
/**
 * Ping concurrency cap. Unlike probes, pings are queued rather than skipped.
 */
const PING_MAX_IN_FLIGHT = 16;
/**
 * Cutoff for starting pings in one sweep. Deferred targets retain their renewed
 * record and lead the next rotated sweep.
 */
const PING_PHASE_BUDGET_MS = Math.max(1_000, Math.floor(BRAIN_REGISTRY_TTL_MS / 2));
/**
 * Every target the last sweep left unserved, in the order it deferred them.
 *
 * The whole list rather than a resume point: the target set is rebuilt each
 * sweep, so a position moves under arrivals and departures and a single
 * identity vanishes when its sandbox does -- and either way an already-served
 * target can be carried back ahead of one still waiting, repeatedly, which is
 * what makes the deferral count unbounded and the refresh gap with it.
 */
let pingDeferred: string[] = [];


const bgProbeCache = new Map<
  string,
  {
    at: number; state: BackgroundWork; epoch?: number; idleSince?: number; idleRev?: number;
    verdictAtStart?: VerdictWitness;
  }
>();

const bgUnknownStreak = new Map<string, { count: number; at: number }>();
const bgProbeInFlight = new Set<string>();
/**
 * Bumped whenever an in-flight answer becomes obsolete. Probes discard results
 * whose captured generation no longer matches.
 */
const bgGeneration = new Map<string, number>();
/**
 * How many pings one sweep is guaranteed to start, from this build's own
 * concurrency and budgets. Read at startup to prove the refresh-gap relation.
 */
export function keepalivePingsPerSweep(): number {
  return pingsPerSweep(PING_MAX_IN_FLIGHT, PING_PHASE_BUDGET_MS, HANDS_PING_CEILING_MS);
}

/**
 * The longest the ping phase can run: its budget bars the *starting* of a ping,
 * so the pings already in flight when it expires run on for their own ceiling.
 */
export function keepalivePingPhaseCeilingSec(): number {
  return Math.ceil((PING_PHASE_BUDGET_MS + HANDS_PING_CEILING_MS) / 1000);
}

/**
 * The longest the retention read phase can run: its budget bars the *starting*
 * of a read, so the one read already in flight when it expires runs on for its
 * own ceiling.
 *
 * `LIVE_WORK_READ_CEILING_MS` and not the container's command timeout. The
 * timeout is the deadline of the process inside the container; the call this
 * phase awaits is bounded by the provider's transport deadline on top of it,
 * and on the SaFE path by a status lookup after that. Naming the smaller number
 * would be naming a timeout nothing holds the awaited call to, which is not a
 * bound -- so the read arms that ceiling itself, and this term is a deadline
 * enforced on this side of the call rather than one hoped for.
 */
export function keepaliveCensusPhaseCeilingSec(): number {
  return Math.ceil(
    (CENSUS_READ_BUDGET_MS + LIVE_WORK_READ_CEILING_MS + HANDLE_RELEASE_CEILING_MS) / 1000,
  );
}

/**
 * The whole guarded tick's worst case: the retention read phase, then the ping
 * phase, then the failure phase. Fleet-size independent, which is the property
 * the declared span has to have -- every phase that awaits per-target work has
 * to appear here, or the span every refresh gap and the reclaim horizon are
 * derived from is a number the sweep routinely exceeds.
 *
 * Each term is a budget paired with the ceiling of the one piece of work that
 * budget lets start, because a budget bars the *starting* of work and never
 * interrupts what is already in flight; each phase runs its work serially, so
 * one is all that can be in flight when the budget expires. The census walk
 * itself carries no term, and deliberately: it starts no container work at all,
 * only store round trips, whose latency is the store's bound and not one this
 * file can state. `CENSUS_DISCOVERY_REPORT_MS` is what happens to it instead.
 * The read phase running after the walk rather than inside it is what makes
 * that split honest -- a term sized for container work cannot be quietly spent
 * on store latency if the phase it bounds contains no store latency.
 *
 * Of the three per-work ceilings this sums, the read's is enforced locally
 * (`LIVE_WORK_READ_CEILING_MS` is armed by the read itself). The ping and stop
 * ceilings are still the deadlines handed to the provider, so a provider that
 * ignores its own timeout under-runs those two the way an omitted phase would.
 */
export function keepaliveSweepCeilingSec(): number {
  return keepaliveCensusPhaseCeilingSec()
    + keepaliveIdleExpiryPhaseCeilingSec()
    + keepalivePingPhaseCeilingSec()
    + Math.ceil((FAILURE_PHASE_BUDGET_MS + handsStopCeiling()) / 1000);
}

/**
 * The longest the idle-expiry phase can run: its budget bars the *starting* of
 * a teardown, so the ones already in flight when it expires run on for their
 * own ceiling. They run concurrently, so one ceiling is the term rather than
 * one per slot.
 *
 * Two ceilings, because the work this phase starts is two calls: it reconfirms
 * the roster at the destructive boundary, then stops the sandbox. The probe
 * term is the budget the probe is given and not the provider's own timeout,
 * which is what `JOBS_PROBE_BUDGET_MS` exists to make true.
 */
export function keepaliveIdleExpiryPhaseCeilingSec(): number {
  return Math.ceil(
    (IDLE_EXPIRY_BUDGET_MS + JOBS_PROBE_BUDGET_MS + handsStopCeiling()) / 1000,
  );
}

/**
 * Longest one started eviction may take, stop and retries together.
 *
 * Read from the retry bounds the stop itself uses rather than written here: as
 * a constant it named a single attempt, so every phase that budgets around a
 * teardown understated it by the retry count. Called rather than captured
 * because the two modules import each other, and a value read at module scope
 * would be read before the bounds it derives from exist.
 */
function handsStopCeiling(): number {
  return handsStopCeilingMs();
}

/** Longest one ping may take before its own timeout ends it. */
const HANDS_PING_CEILING_MS = 15_000;

/** Where the last sweep stopped handing out probe slots. */
let bgProbeCursor = 0;

/**
 * Drop the cached verdict for one sandbox identity, and invalidate any answer
 * still in the air about it.
 * Unknown streaks have their own lifetime and are cleared by success or age.
 */
function forgetBackgroundWork(identity: string): void {
  bgProbeCache.delete(identity);
  bgGeneration.set(identity, (bgGeneration.get(identity) ?? 0) + 1);
}

/** Sizes of the background-work bookkeeping, so a leak in it can be asserted. */
export function backgroundWorkStateSizesForTest(): {
  cache: number; streaks: number; generations: number; inFlight: number;
} {
  return {
    cache: bgProbeCache.size,
    streaks: bgUnknownStreak.size,
    generations: bgGeneration.size,
    inFlight: bgProbeInFlight.size,
  };
}

/** Clear module-level probe bookkeeping for isolated tests. */
export function resetBackgroundWorkStateForTest(): void {
  bgProbeCache.clear();
  bgUnknownStreak.clear();
  bgProbeInFlight.clear();
  bgGeneration.clear();
  bgProbeCursor = 0;
  teardownRetryAt.clear();
  localHolds.clear();
  // Rotation state like the cursor above it: a queue left by one test names keys
  // the next one never walks, and its first read phase would order itself around
  // retentions that do not exist.
  retentionDeferred = [];
}

/** Age cached verdicts and unknown streaks by `ms` for reap tests. */
export function ageBackgroundWorkCacheForTest(ms: number): void {
  for (const [identity, cached] of bgProbeCache) {
    bgProbeCache.set(identity, { ...cached, at: cached.at - ms });
  }
  for (const [identity, streak] of bgUnknownStreak) {
    bgUnknownStreak.set(identity, { ...streak, at: streak.at - ms });
  }
}

/**
 * Per-tick aggregate counters. They expose whether idle handles are progressing
 * toward measured verdicts and reclaim without per-handle log volume.
 */
interface TickStats {
  /** Idle handles by background-work answer. */
  bgRunning: number; bgUnknown: number; bgIdle: number; bgGone: number;
  /** Where those answers came from; see VerdictSource. */
  fromMem: number; fromHandle: number; fromNone: number; fromNoHands: number;
  /** What happened to the handles answered `idle`. */
  expired: number; withinWindow: number; keptLocal: number; keptRunLease: number;
  /** Reclaims deferred because a probe about the handle was still outstanding. */
  keptProbe: number;
  /** Probes this tick actually started; candidates over the cap are not counted. */
  probes: number;
}

function newTickStats(): TickStats {
  return {
    bgRunning: 0, bgUnknown: 0, bgIdle: 0, bgGone: 0,
    fromMem: 0, fromHandle: 0, fromNone: 0, fromNoHands: 0,
    expired: 0, withinWindow: 0, keptLocal: 0, keptRunLease: 0, keptProbe: 0,
    probes: 0,
  };
}

/** Where a verdict came from, for the tick counters. */
type VerdictSource = "mem" | "handle" | "none";

/**
 * Anchor for idle-expiry (scheme B): first confirmed empty jobs roster.
 * Park's `idleSince` opens the idle period but does not start the reuse window;
 * a long bg-shell that outlasts the park must still get a full window after it
 * stops. Without `quiescedAt`, the handle is not clock-expired.
 */
function idleExpiryAnchor(info: HandsKvEntry): number | null {
  return typeof info.quiescedAt === "number" ? info.quiescedAt : null;
}


/** This replica's own last answer, if it is fresh enough to reuse and still
 *  about the idle period the handle is in. */
function usableCachedVerdict(
  identity: string,
  info: HandsKvEntry,
): { at: number; state: BackgroundWork } | null {
  const cached = bgProbeCache.get(identity);
  if (!cached) return null;
  if (Date.now() - cached.at >= BG_PROBE_TTL_MS) return null;
  if (!sameIdlePeriod(cached.epoch, info)) return null;
  // Another replica can reactivate the handle without bumping this process's generation.
  if (!measuredUnderThisIdlePeriod(
    cached.at, cached.idleSince, cached.idleRev, info, cached.state,
  )) return null;
  if ((cached.state === "gone" || cached.state === "unknown")
    && (!cached.verdictAtStart || !sameVerdict(cached.verdictAtStart, info))) return null;
  return cached;
}

/**
 * Whether an idle handle's sandbox still has background work running in it.
 *
 * Background shells are owned by the session, not `runScope`. Handles without
 * probe credentials retain the legacy idle behavior.
 */
function peekBackgroundWork(
  identity: string,
  info: HandsKvEntry,
): { state: BackgroundWork; source: VerdictSource; at?: number } {
  const cached = usableCachedVerdict(identity, info);
  const shared = usableSharedVerdict(info);
  if (cached?.state === "gone" || cached?.state === "unknown") {
    return { state: cached.state, source: "mem", at: cached.at };
  }
  // Cross-replica timestamps are not ordered. `running` therefore wins any
  // disagreement; when both say `running`, the later stamp only advances an anchor.
  if (cached?.state === "running" && shared?.state === "running") {
    return cached.at >= shared.at
      ? { state: "running", source: "mem", at: cached.at }
      : { state: "running", source: "handle", at: shared.at };
  }
  if (cached?.state === "running") return { state: "running", source: "mem", at: cached.at };
  if (shared?.state === "running") return { state: "running", source: "handle", at: shared.at };
  // Any remaining verdict is `idle`; the source matters only for stats.
  if (cached) return { state: cached.state, source: "mem", at: cached.at };
  if (shared) return { state: shared.state, source: "handle", at: shared.at };
  return { state: "unknown", source: "none" };
}

/**
 * Whether the handle contains enough control-plane identity to query EnvD jobs.
 *
 * agent-sandbox needs both the Router session id (header) and the CodeInterpreter
 * name (URL path). sessionId alone still builds `.../code-interpreters//...`,
 * which 404s as jobs-unavailable and never reclaim.
 */
function canProbeJobs(info: HandsKvEntry, sessionId: string): boolean {
  return info.provider === "agent-sandbox"
    ? !!(info.sessionId || sessionId) && !!info.sandboxName
    : !!(info.workloadId && info.platformKey);
}

/** Whether this sandbox identity needs a new background-work probe. */
function needsProbe(identity: string, info: HandsKvEntry, sessionId: string): boolean {
  if (!canProbeJobs(info, sessionId)) return false;
  // A verdict from another idle period cannot suppress a fresh probe.
  const cached = usableCachedVerdict(identity, info);
  if (cached && cached.state !== "unknown" && Date.now() - cached.at < BG_PROBE_REFRESH_MS) return false;
  return !bgProbeInFlight.has(identity);
}

/**
 * Fleet-unique token for probe reservations and idle-write acknowledgement.
 */
const entryTokenPrefix = randomBytes(16).toString("hex");
let entryTokenSeq = 0;
function nextEntryToken(): string {
  entryTokenSeq += 1;
  return `${entryTokenPrefix}${entryTokenSeq.toString(36)}`;
}

/**
 * The reservations on an entry that have not timed out, pruned on the way past.
 * Writers prune expired tokens whenever they touch the map.
 */
function liveProbeReservations(info: HandsKvEntry, now: number): Record<string, number> {
  const live: Record<string, number> = {};
  for (const [token, until] of Object.entries(info.bgProbes ?? {})) {
    if (typeof until === "number" && until > now) live[token] = until;
  }
  return live;
}

/** Whether any replica is still waiting on an answer about this handle. */
function probeOutstanding(info: HandsKvEntry): boolean {
  return Object.keys(liveProbeReservations(info, Date.now())).length > 0;
}

/**
 * Publish a probe reservation before dispatch. Conditional-write conflicts are
 * retried, and the probe proceeds only after its token is visible on the same
 * sandbox identity.
 */
async function reserveProbe(
  deps: KeepaliveDeps, key: string, identity: string, token: string,
): Promise<boolean> {
  for (let attempt = 1; attempt <= BG_PROBE_RESERVE_ATTEMPTS; attempt++) {
    try {
      const e = await deps.kv.get(key);
      if (!e) return false;
      const info = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
      if (entryIdentity(info) !== identity) return false;
      const now = Date.now();
      const bgProbes = { ...liveProbeReservations(info, now), [token]: now + BG_PROBE_RESERVE_MS };
      await deps.kv.update(key, sc.encode(JSON.stringify({ ...info, bgProbes })), e.revision);
      return true;
    } catch {
      // Re-read before retrying because the entry revision may have moved.
    }
  }
  return false;
}

/**
 * Release this probe's reservation when it settles without disturbing other
 * replicas' reservations. The deadline remains the failure backstop.
 */
async function releaseProbe(
  deps: KeepaliveDeps, key: string, identity: string, token: string,
): Promise<void> {
  // Re-read on a lost CAS: the sweep that dispatched this probe renews the
  // same record while the probe finishes, and a release lost to that renewal
  // left the reservation standing until its deadline, holding the expiry.
  for (let attempt = 1; attempt <= PROBE_RELEASE_ATTEMPTS; attempt++) {
    try {
      const e = await deps.kv.get(key);
      if (!e) return;
      const info = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
      if (entryIdentity(info) !== identity) return;
      if (!info.bgProbes || !(token in info.bgProbes)) return;
      const bgProbes = liveProbeReservations(info, Date.now());
      delete bgProbes[token];
      const next: HandsKvEntry = { ...info, bgProbes };
      if (Object.keys(bgProbes).length === 0) delete next.bgProbes;
      await deps.kv.update(key, sc.encode(JSON.stringify(next)), e.revision);
      return;
    } catch { /* re-read; past the last attempt the deadline is the backstop */ }
  }
}

const PROBE_RELEASE_ATTEMPTS = 3;

/** Bind jobs answers to the EnvD process that produced them. */
async function persistJobsIdentity(
  deps: KeepaliveDeps,
  sessionId: string,
  result: JobsProbeResult,
): Promise<void> {
  if (!result.podUid && !result.instanceId) return;
  try {
    const existing = await readHandsEntry(deps.kv, sessionId);
    if (!existing) return;
    const info = JSON.parse(existing.value) as HandsKvEntry;
    const next: HandsKvEntry = {
      ...info,
      podUid: info.podUid || result.podUid,
      envdInstanceId: info.envdInstanceId || result.instanceId,
    };
    if (next.podUid === info.podUid && next.envdInstanceId === info.envdInstanceId) return;
    await deps.kv.update(existing.key, sc.encode(JSON.stringify(next)), existing.revision);
  } catch {
    // The next successful jobs probe retries the identity binding.
  }
}

/** Publish a sandbox-failed event after a successful terminal CAS. */
async function emitTerminalFailureEvent(
  deps: KeepaliveDeps,
  sessionId: string,
  reason: string,
): Promise<void> {
  if (!deps.emitSandboxFailure) return;
  await deps.emitSandboxFailure(sessionId, {
    type: "sandboxStatus",
    status: "failed",
    reason,
    message: `Sandbox workload entered terminal phase (${reason})`,
  }).catch((err) => {
    logger.warn({ err, sessionId, reason }, "keepalive.terminal_event_failed");
  });
}

/**
 * Persist one terminal verdict for a sandbox identity.
 * Writes `terminalReason` and `status: closing` in a single CAS so a later
 * reclaim cannot self-collide on the enrollment revision, then emits.
 */
async function reportTerminalFailure(
  deps: KeepaliveDeps,
  sessionId: string,
  identity: string,
  reason: string,
): Promise<void> {
  try {
    const existing = await readHandsEntry(deps.kv, sessionId);
    if (!existing) return;
    const info = JSON.parse(existing.value) as HandsKvEntry;
    if (entryIdentity(info) !== identity || info.terminalReason) return;
    await deps.kv.update(
      existing.key,
      sc.encode(JSON.stringify({ ...info, terminalReason: reason, status: "closing" })),
      existing.revision,
    );
  } catch {
    // A later provider check reaches the same terminal result.
    return;
  }
  await emitTerminalFailureEvent(deps, sessionId, reason);
}

interface ProbeCandidate {
  key: string;
  identity: string;
  sessionId: string;
  info: HandsKvEntry;
  generation: number;
}

interface BackgroundProbe extends ProbeCandidate {
  token: string;
  verdictAtStart: VerdictWitness;
}

function probeIsStale(probe: ProbeCandidate): boolean {
  return (bgGeneration.get(probe.identity) ?? 0) !== probe.generation;
}

/** Start bounded asynchronous probes, rotating deferred candidates into later sweeps. */
function dispatchProbes(deps: KeepaliveDeps, candidates: ProbeCandidate[]): number {
  if (candidates.length === 0) return 0;
  const start = bgProbeCursor % candidates.length;
  let started = 0;
  for (let n = 0; n < candidates.length; n++) {
    if (bgProbeInFlight.size >= BG_PROBE_MAX_IN_FLIGHT) break;
    const candidate = candidates[(start + n) % candidates.length];
    if (bgProbeInFlight.has(candidate.identity)) continue;
    const probe: BackgroundProbe = {
      ...candidate, info: { ...candidate.info }, token: nextEntryToken(),
      verdictAtStart: verdictWitness(candidate.info),
    };
    bgProbeInFlight.add(probe.identity);
    started += 1;
    void runBackgroundProbe(deps, probe).finally(() => bgProbeInFlight.delete(probe.identity));
  }
  bgProbeCursor = start + started;
  return started;
}

async function runBackgroundProbe(deps: KeepaliveDeps, probe: BackgroundProbe): Promise<void> {
  const { key, identity, sessionId, info, token } = probe;
  try {
    const reserved = await reserveProbe(deps, key, identity, token);
    if (!reserved || probeIsStale(probe)) return;
    try {
      const running = await probeUserProcesses(deps, info, sessionId);
      await recordProbeVerdict(deps, probe, running > 0 ? "running" : "idle", running);
    } catch (err) {
      if (probeIsStale(probe)) return;
      if (await failedUnderRunningVerdict(deps, probe, err)) return;
      await invalidateProbeVerdict(deps, probe);
      if (probeIsStale(probe)) return;
      if (err instanceof SandboxTerminalProbeError) {
        if (err.state === "absent") {
          logger.info(
            { sessionId, workloadId: info.workloadId, reason: err.reason },
            "keepalive.jobs_probe_absent",
          );
          // Published as a verdict rather than acted on here. Absence is not a
          // session failure, so it carries no terminal reason; recording it is
          // what lets the reclaim path act on it under the run-lease and
          // revision guards a teardown from inside the probe would bypass.
          await recordProbeVerdict(deps, probe, "gone");
        } else {
          await reportTerminalFailure(deps, sessionId, identity, err.reason);
        }
      } else if (err instanceof SandboxInstanceReplacedError) {
        // One answer from a new identity is not a replacement: an EnvD that
        // restarted beside a data-path blip answers this way with the user's
        // work still running. Act only on a confirmed run of them.
        const recorded = await recordObservation(
          deps, key, identity, replacedObservation(err), info,
        );
        if (!recorded) return;
        const probeFacts = { count: err.after.count, podUid: err.after.podUid, instanceId: err.after.instanceId };
        if (await confirmReclaim(
          deps, key, recorded.revision, sessionId, identity, recorded.info,
          "instance_replaced", probeFacts,
        ) && await closeConfirmedReplacement(deps, key, sessionId, identity, recorded, err.reason)) {
          logger.warn(
            reclaimEvidence(sessionId, recorded.info, "instance_replaced", probeFacts),
            "keepalive.reclaim_destroy",
          );
          metrics.onKeepaliveReclaim("instance_replaced");
        }
      } else if (err instanceof SandboxRuntimeTerminalError) {
        await reportTerminalFailure(deps, sessionId, identity, err.reason);
      } else if (err instanceof SandboxTrackingLostError) {
        logger.error({ sessionId, workloadId: info.workloadId }, "keepalive.jobs_tracking_lost");
        await recordObservation(deps, key, identity, { kind: "failure" }, info);
      } else if (err instanceof SandboxJobsUnavailableError) {
        logger.info(
          { sessionId, workloadId: info.workloadId, status: err.httpStatus },
          "keepalive.jobs_api_absent",
        );
        await recordObservation(deps, key, identity, { kind: "failure" }, info);
      } else {
        reportUnknownProbe(probe, err);
        await recordObservation(deps, key, identity, { kind: "failure" }, info);
      }
    }
  } catch (err) {
    if (!probeIsStale(probe)) {
      await invalidateProbeVerdict(deps, probe);
      if (!probeIsStale(probe)) reportUnknownProbe(probe, err);
    }
  } finally {
    await releaseProbe(deps, key, identity, token);
  }
}

/**
 * Write the terminal verdict for a confirmed replacement in the same CAS as the
 * reading that confirmed it.
 *
 * Not reportTerminalFailure, which re-reads and writes whatever it finds: a
 * turn that takes the handle back between the confirming write and this one
 * would be marked closing, and the next sweep stops a sandbox in use. The
 * revision the confirming reading was written under is the witness that the
 * handle is still in the idle period the streak was built in; a sandbox held
 * here, under a run lease, or whose lease cannot be read is not closed on a
 * reading the platform has not confirmed.
 */
async function closeConfirmedReplacement(
  deps: KeepaliveDeps,
  key: string,
  sessionId: string,
  identity: string,
  recorded: { info: HandsKvEntry; revision: number },
  reason: string,
): Promise<boolean> {
  if (localRegistry.has(identity)) {
    logger.info({ sessionId, identity }, "keepalive.reclaim_replaced_held");
    return false;
  }
  // A destructive read: unreadable is not free (see sessionHasActiveRunLease).
  const leaseScope = typeof recorded.info.runScope === "string" && recorded.info.runScope
    ? recorded.info.runScope : sessionId;
  if (await readRunLeaseState(deps.kv, leaseScope) !== "free") {
    logger.info({ sessionId, identity, leaseScope }, "keepalive.reclaim_replaced_held");
    return false;
  }
  try {
    await deps.kv.update(
      key,
      sc.encode(JSON.stringify({ ...recorded.info, terminalReason: reason, status: "closing" })),
      recorded.revision,
    );
  } catch {
    // Moved since the confirming reading: a reactivation, or another writer.
    // A later sweep reads it again, under whatever period it is in by then.
    logger.info({ sessionId, identity }, "keepalive.idle_reclaim_superseded");
    return false;
  }
  await emitTerminalFailureEvent(deps, sessionId, reason);
  return true;
}

async function invalidateProbeVerdict(deps: KeepaliveDeps, probe: BackgroundProbe): Promise<void> {
  const { key, identity, info, verdictAtStart } = probe;
  bgProbeCache.set(identity, {
    at: Date.now(), state: "unknown", epoch: info.idleEpoch,
    idleSince: info.idleSince, idleRev: info.idleRev, verdictAtStart,
  });
  try {
    const e = await deps.kv.get(key);
    if (!e || isTombstone(e) || probeIsStale(probe)) return;
    const current = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
    if (entryIdentity(current) !== identity || !sameIdlePeriod(info.idleEpoch, current)
      || info.idleSince !== current.idleSince || info.idleRev !== current.idleRev
      || !sameVerdict(verdictAtStart, current)) return;
    if (current.bgCheckedAt === undefined && current.bgRunning === undefined) {
      bgProbeCache.delete(identity);
      return;
    }
    // The reader's own field list, not a copy of it: see SHARED_VERDICT_FIELDS.
    for (const field of SHARED_VERDICT_FIELDS) delete current[field];
    await deps.kv.update(key, sc.encode(JSON.stringify(current)), e.revision);
    if (!probeIsStale(probe)) bgProbeCache.delete(identity);
    probe.verdictAtStart = verdictWitness(current);
  } catch (err) {
    logger.warn({ err, sessionId: probe.sessionId }, "keepalive.verdict_invalidation_failed");
  }
}

async function recordProbeVerdict(
  deps: KeepaliveDeps,
  probe: BackgroundProbe,
  state: BackgroundWork,
  running?: number,
): Promise<void> {
  if (probeIsStale(probe)) return;
  const { key, identity, sessionId, info, verdictAtStart } = probe;
  // The reading holds a destroy whether or not the verdict below lands: a
  // positive count opens the quiet window, and an answer from the bound
  // instance ends any replacement run. Recorded here and on the hold key
  // before persistVerdict's CAS, which can lose every attempt.
  if (running !== undefined) {
    await recordHold(deps, identity, { kind: "count", count: running }, { seen: info });
  }
  const held = localRegistry.has(identity)
    || await sessionHasActiveRunLease(deps.kv, sessionId, info.runScope);
  if (probeIsStale(probe)) return;
  if (held && state !== "running") return;
  // Verdict freshness is compared against `Date.now` by usableSharedVerdict and
  // usableCachedVerdict, so the reading they age must come off that same clock.
  const measuredAt = Date.now();
  bgProbeCache.set(identity, {
    at: measuredAt, state, epoch: info.idleEpoch,
    idleSince: info.idleSince, idleRev: info.idleRev, verdictAtStart,
  });
  bgUnknownStreak.delete(identity);
  if (running !== undefined) {
    await persistVerdict(
      deps, key, sessionId, identity, running, measuredAt,
      info.idleEpoch, info.idleSince, info.idleRev, verdictAtStart, () => probeIsStale(probe),
    );
  }
  if (state === "running") {
    logger.info(
      { sessionId, sandboxName: info.sandboxName, workloadId: info.workloadId, running },
      "keepalive.idle_handle_kept_background_work",
    );
  }
}

function reportUnknownProbe(probe: BackgroundProbe, err: unknown): number {
  const { identity, sessionId, info } = probe;
  const streak = (bgUnknownStreak.get(identity)?.count ?? 0) + 1;
  bgUnknownStreak.set(identity, { count: streak, at: Date.now() });
  logger.warn(
    { err: (err as Error)?.message ?? err, sessionId, streak },
    "keepalive.background_work_check_failed",
  );
  if (streak > BG_UNKNOWN_TOLERANCE) {
    logger.error(
      { sessionId, workloadId: info.workloadId, streak },
      "keepalive.background_work_unreconciled",
    );
  }
  return streak;
}

/**
 * Settles a failed probe under a measured `running` verdict, which one
 * unanswered probe does not end. Returns false for every other failure.
 *
 * The probe goes through the sandbox's Pod IP, and a node-side restart can
 * drop a request or two while every process inside keeps running. Deleting the
 * verdict on that one failure handed the API's orphan sweep an "awaiting"
 * entry idle for longer than its wait, and it stopped a sandbox with 249
 * processes running sixteen seconds later. So the verdict stands until the
 * failures are consecutive past BG_UNKNOWN_TOLERANCE -- Kubernetes'
 * failureThreshold -- and is invalidated then; its own TTL still bounds it.
 *
 * Only the unclassified failure qualifies. A terminal, absent, untracked or
 * jobs-unavailable answer is an answer and invalidates as before, and so does
 * any failure under an `idle` verdict, the one that can delete.
 */
async function failedUnderRunningVerdict(
  deps: KeepaliveDeps, probe: BackgroundProbe, err: unknown,
): Promise<boolean> {
  if (
    err instanceof SandboxTerminalProbeError || err instanceof SandboxRuntimeTerminalError
    || err instanceof SandboxTrackingLostError || err instanceof SandboxJobsUnavailableError
  ) return false;
  if (usableSharedVerdict(probe.info)?.state !== "running") return false;
  const streak = reportUnknownProbe(probe, err);
  if (streak > BG_UNKNOWN_TOLERANCE) {
    await invalidateProbeVerdict(deps, probe);
    return true;
  }
  logger.info(
    { sessionId: probe.sessionId, workloadId: probe.info.workloadId, streak, tolerance: BG_UNKNOWN_TOLERANCE },
    "keepalive.running_verdict_kept_through_failed_probe",
  );
  return true;
}

/**
 * Identifies the verdict an entry carried. `rev` is unique per key; `at` keeps
 * compatibility with verdicts written before `bgRev` existed.
 */
interface VerdictWitness {
  rev?: number;
  at?: number;
}

function verdictWitness(info: HandsKvEntry): VerdictWitness {
  return { rev: info.bgRev, at: info.bgCheckedAt };
}

/** Whether the entry still carries the witnessed verdict, including no verdict. */
function sameVerdict(witness: VerdictWitness, info: HandsKvEntry): boolean {
  return witness.rev === info.bgRev && witness.at === info.bgCheckedAt;
}

/**
 * Record a measured background-work answer onto the handle itself.
 *
 * Re-read the entry and require the same sandbox identity and idle-period
 * witnesses. Concurrent `running` verdicts dominate `idle`; only `running`
 * retries a lost conditional update so write arrival order cannot reverse that
 * safety rule.
 */
async function persistVerdict(
  deps: KeepaliveDeps,
  key: string,
  sessionId: string,
  identity: string,
  running: number,
  measuredAt: number,
  epoch: number | undefined,
  idleSinceAtStart: number | undefined,
  idleRevAtStart: number | undefined,
  verdictAtStart: VerdictWitness,
  stale: () => boolean,
): Promise<void> {
  try {
    // Re-read all guards after contention, on either verdict: each attempt
    // re-applies them, so a retry cannot carry a stale decision past a
    // reactivation, a replacement, or a newer running answer.
    let workloadId: string | undefined;
    let endRecorded: ReclaimStreak | undefined;
    const attempts = running > 0 ? BG_VERDICT_WRITE_ATTEMPTS : BG_IDLE_VERDICT_WRITE_ATTEMPTS;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const e = await deps.kv.get(key);
      if (!e || stale()) return;
      const info = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
      workloadId = info.workloadId;
      if (entryIdentity(info) !== identity) {
        // Never apply a verdict to a replacement sandbox under the same key.
        logger.info(
          { sessionId, workloadId: info.workloadId },
          "keepalive.background_work_answer_substituted",
        );
        return;
      }
      // Epoch catches current writers, idleSince catches old writers, and idleRev
      // prevents same-millisecond ABA. Values are matched, never clock-ordered.
      if (
        !sameIdlePeriod(epoch, info)
        || info.idleSince !== idleSinceAtStart
        || info.idleRev !== idleRevAtStart
      ) {
        logger.info(
          { sessionId, workloadId: info.workloadId },
          "keepalive.background_work_answer_reactivated",
        );
        return;
      }
      // Do not let an in-flight idle result replace a running verdict published
      // after this probe started. The witness supports binaries without `bgRev`.
      if (
        running === 0
        && usableSharedVerdict(info)?.state === "running"
        && !sameVerdict(verdictAtStart, info)
      ) {
        logger.info(
          { sessionId, workloadId: info.workloadId },
          "keepalive.background_work_answer_superseded",
        );
        return;
      }
      // The reuse window opens on first confirmed empty (`quiescedAt`). Keep an
      // existing anchor; if work cleared it while the shared verdict stayed
      // idle, stamp a new one so the clock cannot stick open forever.
      const quiescedAt = (deps.now ?? Date.now)();
      // A positive count is contrary evidence to any destroy streak and opens
      // the quiet window; an answer from the bound instance ends a replaced
      // streak. See sandbox/reclaim-evidence.ts.
      // Read through this process's holds, so a marker a lost write dropped is
      // carried by this one (see LocalHold).
      const known = withLocalHolds(identity, info, quiescedAt);
      // recordProbeVerdict recorded the reading against the record the probe
      // started from; a streak this re-read shows that the verdict ends is
      // recorded too, before the CAS that may lose.
      const ends = running > 0 ? known.reclaimStreak
        : known.reclaimStreak?.reason === "instance_replaced" ? known.reclaimStreak : undefined;
      if (ends && !sameStreak(ends, endRecorded)) {
        await recordHold(deps, identity, { kind: "count", count: running }, { seen: known, now: quiescedAt });
        endRecorded = ends;
      }
      const evidence: ReclaimEvidenceFields = running > 0
        ? { lastPositiveCountAt: later(known.lastPositiveCountAt, quiescedAt), reclaimStreak: undefined }
        : known.reclaimStreak?.reason === "instance_replaced" ? { reclaimStreak: undefined } : {};
      const next = sc.encode(JSON.stringify({
        ...known,
        ...evidence,
        ...(running === 0
          ? { quiescedAt: info.quiescedAt ?? quiescedAt }
          : { quiescedAt: undefined }),
        bgCheckedAt: measuredAt,
        bgRunning: running,
        bgEpoch: epoch,
        bgIdleSince: idleSinceAtStart,
        bgIdleRev: idleRevAtStart,
        // The conditioned-on revision uniquely names this verdict write.
        bgRev: e.revision,
      }));
      try {
        await deps.kv.update(key, next, e.revision);
        // The work ended in this idle period: the verdict this write replaced
        // counted jobs, and was measured under the same idle period as this one.
        if (
          running === 0 && (info.bgRunning ?? 0) > 0
          && info.bgIdleSince === idleSinceAtStart && info.bgIdleRev === idleRevAtStart
        ) {
          deps.onBackgroundWorkFinished?.(sessionId, `${identity}:${idleSinceAtStart ?? ""}:${idleRevAtStart ?? ""}`);
        }
        return;
      } catch {
        // The next attempt re-reads the entry and all guards.
        logger.info(
          { sessionId, workloadId, attempt },
          "keepalive.background_work_answer_write_contended",
        );
      }
    }
    // Exhausted retries are reported; an unconditional write could overwrite a
    // newer reactivation or replacement. An abandoned idle verdict reads back as
    // `unknown`, which keeps the sandbox until a later sweep measures it again.
    logger.warn(
      { sessionId, workloadId, attempts, running },
      "keepalive.background_work_answer_write_abandoned",
    );
  } catch {
    // Missing verdicts read back as `unknown`, which keeps the sandbox.
  }
}

/**
 * Renew a parked handle after a running jobs answer.
 *
 * Clears `quiescedAt` so the reuse window restarts only after the next confirmed
 * empty roster. `idleSince` stays where park opened the idle period.
 */
async function refreshIdleSince(
  deps: KeepaliveDeps,
  key: string,
  revision: number,
  info: HandsKvEntry,
  workObserved = true,
): Promise<void> {
  try {
    const next = sc.encode(JSON.stringify({
      ...info,
      ...(workObserved ? { quiescedAt: undefined } : {}),
    }));
    await deps.kv.update(key, next, revision);
    if (workObserved) delete info.quiescedAt;
    return;
  } catch {
    if (!workObserved) return; // a plain renewal: the next sweep tries again
  }
  // Clearing the reuse anchor holds the destroy (the window restarts only on
  // the next confirmed empty roster), so a lost race re-reads and re-applies it
  // to the same sandbox in the same idle period rather than dropping it.
  const identity = entryIdentity(info);
  for (let attempt = 1; attempt <= HOLD_WRITE_ATTEMPTS; attempt++) {
    try {
      const e = await deps.kv.get(key);
      if (!e || isTombstone(e)) return;
      const current = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
      if (entryIdentity(current) !== identity || isClosingStatus(current.status)) return;
      if (!stillInIdlePeriod(info, current)) return;
      if (current.quiescedAt === undefined) return;
      await deps.kv.update(key, sc.encode(JSON.stringify({ ...current, quiescedAt: undefined })), e.revision);
      delete info.quiescedAt;
      return;
    } catch {
      // The revision moved again: re-read.
    }
  }
  logger.warn({ identity, attempts: HOLD_WRITE_ATTEMPTS }, "keepalive.reuse_anchor_clear_unpersisted");
}

/** Run `fn` over every item, at most `limit` at a time. */
async function forEachWithLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

/** One retained container the walk enrolled, and everything its read needs. */
interface RetentionRead {
  /** The projection key, which is the key the walk saw and the queue's identity. */
  key: string;
  ledgerKey: string;
  inst: SandboxInstance;
}

type HandsRecord = { value: Uint8Array; revision: number };

interface TargetCensus {
  targets: Map<string, RegisteredSandbox>;
  seenIdentities: Set<string>;
  probeCandidates: ProbeCandidate[];
  stats: TickStats;
  /**
   * Every retention the walk found, keyed by its projection key.
   *
   * Collected rather than acted on, the way `probeCandidates` is: which of them
   * this sweep can afford to read is a question about the whole set, and the
   * walk does not know the whole set until it ends.
   */
  retentionReads: Map<string, RetentionRead>;
  idleExpiries: Array<{ candidate: ProbeCandidate; record: HandsRecord }>;
  /** Stops owed by handles the walk found already closing or already terminal. */
  teardowns: Array<{
    sessionId: string;
    info: HandsKvEntry | HandsProbeEntry;
    site: string;
    token?: string;
    /** Bookkeeping that is only correct once the stop has succeeded. */
    after?: () => Promise<void>;
    /**
     * Destructive-boundary gate. Asked immediately before destroyHands; false
     * skips the stop and its after callback (evidence must be re-checked after
     * the walk→queue delay).
     */
    confirm?: () => Promise<boolean>;
  }>;
  /**
   * Parked idle handles still inside the reuse window.
   *
   * They renew once during the walk, then sit out of census.targets and
   * census.idleExpiries -- so without a mid-sweep refresh a long teardown
   * phase can outlast BRAIN_REGISTRY_TTL_MS and drop them.
   */
  idleHolds: Array<{ sessionId: string }>;
  /**
   * Sessions whose expired retry-pending record is already owed a stop.
   *
   * One session is reachable from the local registry and from its KV record,
   * and a queue built from both would act on that record twice -- which the
   * inline stop this queue replaced could not do, because the first one
   * cleared the record the second would have read. Closing and terminal
   * handles are not deduplicated: those are per record, and one session can
   * legitimately owe a stop for more than one generation.
   */
  expiredRetriesQueued: Set<string>;
}

async function collectTargets(
  deps: KeepaliveDeps,
  seenIdentities: Set<string>,
  stats: TickStats,
): Promise<{
  targets: Map<string, RegisteredSandbox>;
  complete: boolean;
  idleHolds: Array<{ sessionId: string }>;
}> {
  const clock = deps.now ?? Date.now;
  const censusStartedAt = clock();
  pruneTeardownBackoff(censusStartedAt);
  const census: TargetCensus = {
    targets: new Map(), seenIdentities, probeCandidates: [], stats,
    retentionReads: new Map(),
    idleExpiries: [],
    teardowns: [],
    idleHolds: [],
    expiredRetriesQueued: new Set(),
  };
  for (const [key, registered] of localRegistry) {
    if (await shouldSkipExpiredRetry(
      deps, census, registered.sessionId, "local", registered.entry,
    )) continue;
    census.targets.set(key, registered);
  }
  const kvComplete = await collectKvTargets(deps, census);
  // Bounded, because every expiry confirms Running, reads the roster and stops a
  // workload: against a slow control plane this phase can spend the whole sweep,
  // and the phase behind it is the one that renews every live record ahead of
  // its bucket TTL. A deferred candidate is still expired -- the next sweep
  // reaches it through the same scan, on a clock that has not been reset.
  const expiryDeadline = clock() + (deps.idleExpiryBudgetMs ?? IDLE_EXPIRY_BUDGET_MS);
  let deferredExpiries = 0;
  // Teardowns owed by the walk share the budget with the expiries: both end in
  // destroyHands, and what the budget protects is the phase behind them.
  await forEachWithLimit(census.teardowns, IDLE_EXPIRY_MAX_IN_FLIGHT, async (item) => {
    if (clock() >= expiryDeadline) {
      deferredExpiries += 1;
      return;
    }
    if (item.confirm && !(await item.confirm())) return;
    await destroyHands(item.sessionId, item.info, item.token)
      .then(async () => {
        teardownRetryAt.delete(item.sessionId);
        await item.after?.();
      })
      .catch((err) => {
        // Held off rather than retried on the next sweep. The record stays
        // `closing`, so the walk keeps offering this handle, and a stop that
        // cannot succeed would otherwise re-pay its whole cost every sweep for
        // a set that never shrinks.
        teardownRetryAt.set(item.sessionId, clock() + TEARDOWN_RETRY_BACKOFF_MS);
        logger.error(
          {
            err: (err as Error)?.message ?? String(err),
            sessionId: item.sessionId,
            workloadId: item.info.workloadId,
            site: item.site,
            retryInMs: TEARDOWN_RETRY_BACKOFF_MS,
          },
          `keepalive.${item.site}`,
        );
      });
  });
  await forEachWithLimit(census.idleExpiries, IDLE_EXPIRY_MAX_IN_FLIGHT, async (item) => {
    if (clock() >= expiryDeadline) {
      deferredExpiries += 1;
      return;
    }
    await expireIdleTarget(deps, item.candidate, item.record, census.stats);
  });
  if (deferredExpiries > 0) {
    logger.warn(
      { deferred: deferredExpiries, expiries: census.idleExpiries.length,
        teardowns: census.teardowns.length },
      "keepalive.idle_expiry_budget_exhausted",
    );
  }
  // Idle-expiry candidates are not in census.targets. Renew survivors (deferred,
  // keptRunLease, superseded) so a long teardown budget cannot drop their KV TTL.
  // Destroyed keys read as missing and are skipped.
  await renewIdleExpiryCandidates(deps, census.idleExpiries);
  // Within-window parks are likewise outside targets; refresh them here so a
  // sweep whose teardown phase outlasts the bucket TTL does not forget them.
  await renewIdleHolds(deps, census.idleHolds);
  // The idle-expiry phase sits between the census renew and the ping renew.
  // With a long stop ceiling that gap alone can approach the bucket TTL, so
  // live targets are refreshed again before the walk returns.
  await renewCensusTargets(deps, census.targets);
  const dagComplete = await collectDagTargets(deps, census);
  stats.probes += dispatchProbes(deps, census.probeCandidates);
  // Accounted apart from the reads, and only accounted: the reads happen after
  // this line, inside a phase with a budget of its own, so this is the census
  // time that budget deliberately cannot be spent on -- and a walk this
  // expensive is a store to look at rather than a schedule to tighten.
  const discoveryMs = Math.max(0, clock() - censusStartedAt);
  if (discoveryMs >= CENSUS_DISCOVERY_REPORT_MS) {
    logger.warn(
      { discoveryMs, retentions: census.retentionReads.size, budgetMs: CENSUS_READ_BUDGET_MS },
      "keepalive.census_discovery_slow",
    );
  }
  // After the walk, and before anything the tick does with the targets: whose
  // turn it is needs the whole set, and the budget needs a phase that holds
  // nothing but the reads it bounds. Nothing downstream changes either way --
  // a retention released here was already entered into `targets` and
  // `seenIdentities` by the walk, so it is pinged and named to `renewAndReap`
  // this sweep like any other target, and gives its slot back on the next one.
  //
  // A walk that found no retention does not enter the phase at all, and leaves
  // the queue exactly as it was. Not entering is what keeps a sweep over a
  // fleet with no retentions in it the sweep it was before this phase existed;
  // leaving the queue alone is because "no retentions this sweep" is not
  // evidence that the queue is stale -- the scan above may simply have failed,
  // and throwing the waiting order away on a transient store fault would cost a
  // cycle for nothing. A key that really is gone leaves the queue the next time
  // a read phase rebuilds it, which is the same filter that keeps a released
  // one out.
  const readsComplete = census.retentionReads.size
    ? await runRetentionReadPhase(deps, census, kvComplete)
    : true;
  return { targets: census.targets, complete: kvComplete && dagComplete && readsComplete,
    idleHolds: census.idleHolds };
}

async function collectKvTargets(deps: KeepaliveDeps, census: TargetCensus): Promise<boolean> {
  let complete = true;
  try {
    // Listed in full before any is read: reading inside the listing ends it
    // after the first key (see drainKeys), and the sweep saw one sandbox.
    const keys = await drainKeys(await deps.kv.keys("hands.*"));
    for (const key of keys) {
      let e: Awaited<ReturnType<typeof deps.kv.get>>;
      try {
        e = await deps.kv.get(key);
      } catch (err) {
        complete = false;
        logger.warn({ err: (err as Error)?.message, key }, "keepalive.entry_read_failed");
        continue;
      }
      // A key deleted between the listing and this read comes back as a DEL or
      // PURGE marker with an empty payload, not as a miss. It names no sandbox:
      // the record was removed because its target is gone, exactly as if the
      // listing had been taken a moment later. Parsing it instead failed, which
      // marked the census incomplete and the shared roster stale, and every
      // replica then refused new sandboxes until a later sweep read clean --
      // whenever one replica's teardown landed inside another replica's walk.
      if (!e || isTombstone(e)) continue;
      try {
        if (!await collectKvTarget(deps, census, key, e)) complete = false;
      } catch (err) {
        complete = false;
        logger.warn({ err: (err as Error)?.message, key }, "keepalive.entry_unreadable");
      }
    }
  } catch (err) {
    complete = false;
    logger.warn({ err }, "keepalive.kv_scan_failed");
  }
  return complete;
}

async function collectKvTarget(
  deps: KeepaliveDeps, census: TargetCensus, key: string, e: HandsRecord,
): Promise<boolean> {
  const sessionId = sessionIdFromHandsKey(key);
  const info = JSON.parse(sc.decode(e.value)) as HandsKvEntry;
  // Queued rather than awaited here: a stop carries its own retries and sleeps,
  // and this runs inside the serial walk of the bucket. Left inline, one
  // unresponsive control plane spends the sweep on teardowns and the ping phase
  // behind it never renews a single live record.
  // First, and whatever status it carries. A replica of an older release closes
  // the projection of a retention whose ping failed, and one that stops there --
  // it exits, or its stop fails -- leaves a retention marked `closing`: read as a
  // session's closing record it is stopped here, with the work it protects.
  if (isRetentionEntry(info)) {
    return sweepRetention(deps, census, key, e, info);
  }
  if (isClosingStatus(info.status)) {
    // Renewed here: closing records are not ping targets, and without a refresh
    // the bucket TTL drops them during the teardown backoff.
    await deps.kv.update(key, e.value, e.revision).catch(() => {});
    if (!teardownDeferred(sessionId, (deps.now ?? Date.now)())) {
      census.teardowns.push({ sessionId, info, site: "closing_stop_retry" });
    }
    return true;
  }
  if (info.status && info.status !== "ready") return true;
  if (info.terminalReason) {
    await deps.kv.update(key, e.value, e.revision).catch(() => {});
    if (!teardownDeferred(sessionId, (deps.now ?? Date.now)())) {
      logger.error(
        { sessionId, workloadId: info.workloadId, reason: info.terminalReason },
        "keepalive.sandbox_terminal_recorded",
      );
      census.teardowns.push({ sessionId, info, site: "terminal_stop_retry" });
    }
    return true;
  }
  const identity = entryIdentity(info);
  census.seenIdentities.add(identity);
  if (info.keepalive === false && await collectIdleTarget(deps, census, key, e, info)) return true;
  const entry = sandboxEntryFrom(info);
  if (!entry) return true;
  // Renew before queueing so bounded ping concurrency cannot exhaust the TTL,
  // and before the expired-retry check so a teardown deferred by that queue's
  // budget still finds its record on the next sweep.
  await deps.kv.update(key, e.value, e.revision).catch(() => {});
  if (await shouldSkipExpiredRetry(deps, census, sessionId, "kv", entry, key)) return true;
  if (!census.targets.has(identity)) census.targets.set(identity, { sessionId, entry });
  return true;
}

function stampIdlePeriod(info: HandsKvEntry, e: HandsRecord): Uint8Array {
  if (typeof info.idleEpoch === "number" && typeof info.idleRev === "number") return e.value;
  if (typeof info.idleEpoch !== "number") {
    info.idleEpoch = typeof info.idleSince === "number" ? info.idleSince : Date.now();
  }
  if (typeof info.idleRev !== "number") info.idleRev = e.revision;
  return sc.encode(JSON.stringify(info));
}

async function collectIdleTarget(
  deps: KeepaliveDeps, census: TargetCensus, key: string, e: HandsRecord, info: HandsKvEntry,
): Promise<boolean> {
  const identity = entryIdentity(info);
  const sessionId = sessionIdFromHandsKey(key);
  const value = stampIdlePeriod(info, e);
  const peeked = peekBackgroundWork(identity, info);
  const bgWork = peeked.state;
  const stats = census.stats;
  if (bgWork === "running") stats.bgRunning += 1;
  else if (bgWork === "unknown") stats.bgUnknown += 1;
  else if (bgWork === "gone") stats.bgGone += 1;
  else stats.bgIdle += 1;
  if (peeked.source === "mem") stats.fromMem += 1;
  else if (peeked.source === "handle") stats.fromHandle += 1;
  else if (!canProbeJobs(info, sessionId)) stats.fromNoHands += 1;
  else stats.fromNone += 1;
  const candidate = { key, identity, sessionId, info, generation: bgGeneration.get(identity) ?? 0 };
  if (needsProbe(identity, info, sessionId)) census.probeCandidates.push(candidate);
  if (bgWork === "running") {
    await refreshIdleSince(deps, key, e.revision, info);
    return false;
  }
  // Incomplete control-plane identity cannot confirm an empty jobs roster.
  // Renew the KV TTL so Brain does not forget the handle; do not reclaim.
  if (!canProbeJobs(info, sessionId) && bgWork !== "gone") {
    census.idleHolds.push({ sessionId });
    await deps.kv.update(key, value, e.revision).catch(() => {});
    return true;
  }
  const anchor = idleExpiryAnchor(info);
  const expired = bgWork === "gone"
    || (anchor !== null
      && (deps.now ?? Date.now)() - anchor > SANDBOX_IDLE_REUSE_MS);
  // Hold an in-window unknown for an in-flight probe; renew TTL only.
  if (bgWork === "unknown" && canProbeJobs(info, sessionId) && !expired) {
    await deps.kv.update(key, value, e.revision).catch(() => {});
    return false;
  }
  if (expired) {
    census.idleExpiries.push({ candidate, record: { ...e, value } });
  }
  else {
    stats.withinWindow += 1;
    census.idleHolds.push({ sessionId });
    await deps.kv.update(key, value, e.revision).catch(() => {});
  }
  return true;
}

/**
 * How long an expiry may wait for the sandbox's own work evidence.
 *
 * Short on purpose: the answer only ever *holds* a binding, so a slow read
 * costs a binding that would have been released a tick later, while a long one
 * costs the whole sweep its schedule.
 */

async function expireIdleTarget(
  deps: KeepaliveDeps, candidate: ProbeCandidate, e: HandsRecord, stats: TickStats,
): Promise<void> {
  const { key, identity, sessionId } = candidate;
  let info = candidate.info;
  if (registeredSandboxCount(sessionId) > 0 || localRegistry.has(identity)) {
    stats.keptLocal += 1;
    return;
  }
  {
    const scope = typeof info.runScope === "string" && info.runScope
      ? info.runScope : sessionId;
    if ((await readRunLeaseState(deps.kv, scope)) !== "free") {
      stats.keptRunLease += 1;
      return;
    }
  }
  if (probeIsStale(candidate) || localRegistry.has(identity) || registeredSandboxCount(sessionId) > 0) {
    stats.keptLocal += 1;
    return;
  }
  if (probeOutstanding(info)) {
    stats.keptProbe += 1;
    await deps.kv.update(key, e.value, e.revision).catch(() => {});
    return;
  }
  // Reconfirm Running and an empty EnvD jobs roster at the destructive boundary.
  // Destroy requires a readable jobs count of zero; unavailable / tracking_lost
  // never authorise reclaim. CAS uses the enrollment revision so a concurrent
  // ensureHands / clearIdleMarkers write wins instead of being overwritten.
  let claimed = false;
  const claimRevision = e.revision;
  const expected = sandboxEntryFrom(candidate.info);
  const claimOpts = expected ? { expected } : undefined;
  try {
    if (!canProbeJobs(info, sessionId)) {
      await deps.kv.update(key, e.value, e.revision).catch(() => {});
      return;
    }
    const probed = await probeJobs(deps, info, sessionId, {
      persistIdentity: false,
    });
    const running = probed.count;
    if (running > 0) {
      // Live work: the positive count and the cleared reuse anchor are landed
      // even when the record moved during the probe, never dropped with a lost
      // CAS (see persistHoldingObservation).
      await persistHoldingObservation(
        deps, key, identity, { kind: "count", count: running },
        { info, revision: claimRevision },
      );
      return;
    }
    // Refresh fields for the stop payload; CAS still uses claimRevision.
    // Identity binding is deferred past this CAS so the probe cannot
    // self-bump the enrollment revision the closing write conditions on.
    try {
      const latest = await deps.kv.get(key);
      if (!latest || isTombstone(latest)) return;
      info = { ...info, ...JSON.parse(sc.decode(latest.value)) as HandsKvEntry };
    } catch {
      return;
    }
    // One empty roster is not enough: it has to agree with the sweeps before
    // it, with no failed probe or positive count inside the quiet window.
    const observed = await observeReading(deps, identity, info, { kind: "count", count: 0 });
    info = observed.info;
    if (!(await confirmReclaim(
      deps, key, claimRevision, sessionId, identity, info, "idle_empty", probed, observed.reading,
    ))) {
      return;
    }
    // Re-check lease/local registry after the (bounded) jobs probe: a turn that
    // started during the probe must win over this reclaim.
    if (!(await claimIdleStop(
      deps, key, identity, sessionId, info, claimRevision, e, undefined, claimOpts,
    ))) {
      return;
    }
    claimed = true;
    logger.warn(reclaimEvidence(sessionId, info, "idle_empty", probed), "keepalive.reclaim_destroy");
    metrics.onKeepaliveReclaim("idle_empty");
    await destroyHands(sessionId, info);
    stats.expired += 1;
    logger.info(
      { sessionId, sandboxName: info.sandboxName, workloadId: info.workloadId },
      "keepalive.idle_handle_expired",
    );
  } catch (err) {
    if (err instanceof SandboxTerminalProbeError) {
      // The control plane's own answer: authoritative, acted on at once.
      if (err.state === "absent") {
        if (!(await claimIdleStop(
          deps, key, identity, sessionId, info, claimRevision, e, undefined, claimOpts,
        ))) {
          return;
        }
        claimed = true;
        logger.warn(
          { ...reclaimEvidence(sessionId, info, "absent"), reason: err.reason },
          "keepalive.reclaim_destroy",
        );
        metrics.onKeepaliveReclaim("absent");
        await destroyHands(sessionId, info).catch((stopErr) => {
          logger.warn({ err: stopErr, sessionId }, "keepalive.absent_stop_retry");
        });
        stats.expired += 1;
        logger.info(
          { sessionId, workloadId: info.workloadId, reason: err.reason },
          "keepalive.idle_handle_absent",
        );
      } else {
        // One CAS: terminalReason + closing. Splitting those writes bumped the
        // enrollment revision so claimIdleStop always lost to itself.
        if (!(await claimIdleStop(
          deps, key, identity, sessionId, info, claimRevision, e, err.reason, claimOpts,
        ))) {
          return;
        }
        claimed = true;
        logger.warn(
          { ...reclaimEvidence(sessionId, info, "terminal"), reason: err.reason },
          "keepalive.reclaim_destroy",
        );
        metrics.onKeepaliveReclaim("terminal");
        await destroyHands(sessionId, info).catch((stopErr) => {
          logger.warn({ err: stopErr, sessionId }, "keepalive.terminal_stop_retry");
        });
      }
    } else if (err instanceof SandboxRuntimeTerminalError) {
      let branch: "instance_replaced" | "terminal" = "terminal";
      let probeFacts: { count?: number; podUid?: string; instanceId?: string } | undefined;
      if (err instanceof SandboxInstanceReplacedError) {
        // A new EnvD/Pod identity, read once, is held like an empty roster:
        // neither provider's status read names a Pod UID or EnvD instance, so
        // nothing on the platform side can confirm it short of terminal/absent.
        branch = "instance_replaced";
        probeFacts = { count: err.after.count, podUid: err.after.podUid, instanceId: err.after.instanceId };
        const observed = await observeReading(deps, identity, info, replacedObservation(err));
        info = observed.info;
        if (!(await confirmReclaim(
          deps, key, claimRevision, sessionId, identity, info, "instance_replaced", probeFacts,
          observed.reading,
        ))) {
          return;
        }
      }
      if (!(await claimIdleStop(
        deps, key, identity, sessionId, info, claimRevision, e, err.reason, claimOpts,
      ))) {
        return;
      }
      claimed = true;
      logger.warn(
        { ...reclaimEvidence(sessionId, info, branch, probeFacts), reason: err.reason },
        "keepalive.reclaim_destroy",
      );
      metrics.onKeepaliveReclaim(branch);
      await destroyHands(sessionId, info).catch((stopErr) => {
        logger.warn({ err: stopErr, sessionId }, "keepalive.terminal_stop_retry");
      });
    } else if (err instanceof SandboxTrackingLostError) {
      // Tracking loss means jobs cannot prove idle; hard timeout is the backstop.
      logger.error({ sessionId, workloadId: info.workloadId }, "keepalive.idle_reclaim_tracking_lost");
      if (!claimed) await recordFailedProbe(deps, key, identity, info, e.revision);
    } else if (err instanceof SandboxJobsUnavailableError) {
      // No readable jobs roster: never treat as idle-empty.
      logger.info(
        { sessionId, workloadId: info.workloadId, status: err.httpStatus },
        "keepalive.idle_reclaim_jobs_unavailable",
      );
      if (!claimed) await recordFailedProbe(deps, key, identity, info, e.revision);
    } else if (isRevisionConflict(err)) {
      logger.info({ sessionId, identity }, "keepalive.idle_reclaim_superseded");
    } else {
      logger.warn(
        { err, sessionId, workloadId: info.workloadId },
        "keepalive.idle_reclaim_deferred",
      );
      if (!claimed) await recordFailedProbe(deps, key, identity, info, e.revision);
    }
  }
}

/**
 * Renew the record under the enrollment revision with a failed probe recorded,
 * which ends any destroy streak and opens the quiet window.
 *
 * The enrollment revision is read before the probe, and the record moves while
 * it runs (TTL renewals, another replica, a reactivation). This used to be one
 * CAS with the conflict swallowed, which lost the failure marker and left the
 * streak it should have ended in place: the next empty reading a sweep later
 * completed it and destroyed the sandbox inside the quiet window. It is now
 * re-read and re-applied on a lost CAS, and held in this process if it still
 * cannot land.
 */
async function recordFailedProbe(
  deps: KeepaliveDeps, key: string, identity: string, info: HandsKvEntry, revision: number,
): Promise<void> {
  await persistHoldingObservation(deps, key, identity, { kind: "failure" }, { info, revision });
}

/**
 * After a long destructive probe, re-check leases and CAS ready→closing before
 * any unclaimed destroyHands. Returns false when a concurrent turn won.
 * When `terminalReason` is set, the same CAS also records it so emit and
 * destroy do not race a second update against the enrollment revision.
 *
 * Shared gate for idle reclaim, expired-retry, and failure eviction:
 * registry / sibling check, fail-closed run lease, optional identity match,
 * then revision CAS. Paths that must stop a dead sandbox under a live turn
 * pass `claimDespiteLease` and decide MN cascade from the lease themselves.
 * `claimDespiteSiblings` skips the registry / sibling check for a verdict on
 * one identity (failure eviction): another registered sandbox of the same
 * session says nothing about whether this one is alive.
 */
async function claimIdleStop(
  deps: KeepaliveDeps,
  key: string,
  identity: string,
  sessionId: string,
  info: HandsKvEntry,
  claimRevision: number,
  e: HandsRecord,
  terminalReason?: string,
  opts?: {
    collectingIdentity?: string;
    expected?: SandboxEntry;
    claimDespiteLease?: boolean;
    claimDespiteSiblings?: boolean;
  },
): Promise<boolean> {
  if (opts?.expected) {
    const named = sandboxEntryFrom(info);
    if (!named || !sameRegisteredSandbox(opts.expected, named)) {
      logger.info({ sessionId, identity }, "keepalive.idle_reclaim_identity_mismatch");
      return false;
    }
  }
  const collecting = opts?.collectingIdentity;
  if (opts?.claimDespiteSiblings) {
    // Verdict on this identity alone; see the doc comment.
  } else if (collecting) {
    for (const [regKey, registered] of localRegistry) {
      if (registered.sessionId === sessionId && regKey !== collecting) return false;
    }
  } else if (registeredSandboxCount(sessionId) > 0 || localRegistry.has(identity)) {
    return false;
  }
  const leaseScope = typeof info.runScope === "string" && info.runScope
    ? info.runScope : sessionId;
  const lease = await readRunLeaseState(deps.kv, leaseScope);
  if (lease !== "free" && !opts?.claimDespiteLease) {
    if (lease === "unknown") {
      logger.warn(
        { sessionId, identity, leaseScope },
        "keepalive.idle_reclaim_lease_unreadable",
      );
    }
    return false;
  }
  try {
    const next = terminalReason
      ? { ...info, terminalReason, status: "closing" as const }
      : { ...info, status: "closing" as const };
    await deps.kv.update(key, sc.encode(JSON.stringify(next)), claimRevision);
  } catch (err) {
    if (isRevisionConflict(err)) {
      logger.info({ sessionId, identity }, "keepalive.idle_reclaim_superseded");
      return false;
    }
    logger.warn(
      { err, sessionId, workloadId: info.workloadId },
      "keepalive.idle_reclaim_deferred",
    );
    await deps.kv.update(key, e.value, e.revision).catch(() => {});
    return false;
  }
  if (terminalReason) await emitTerminalFailureEvent(deps, sessionId, terminalReason);
  return true;
}

async function collectDagTargets(deps: KeepaliveDeps, census: TargetCensus): Promise<boolean> {
  try {
    for (const [dagRoot, handles] of await (deps.listDagHandles ?? listAllDagHandles)()) {
      for (const info of Object.values(handles)) {
        const entry: SandboxEntry = {
          provider: info.provider === "agent-sandbox" ? "agent-sandbox" : "safe-workload",
          workloadId: info.workload_id,
          platformKey: info.platform_key,
          sessionId: info.session_id,
          sandboxName: info.sandbox_name,
          namespace: info.namespace,
          userId: info.user_id,
        };
        // A handle written before its workload can serve anything is not a
        // ping target. The registration happens as soon as SaFE assigns an id,
        // so this row can name a workload still queued for a GPU: exec against
        // it returns a perfectly ordinary 404, which counts as a failure, and
        // enough sweeps of ordinary queueing then evict a workload that was
        // never unhealthy. The session-row scan already skips PENDING for the
        // same reason.
        if (info.pending) continue;
        const usable = entry.provider === "agent-sandbox"
          ? !!entry.sessionId : !!(entry.workloadId && entry.platformKey);
        if (!usable) continue;
        const key = sandboxRegistryKey(entry);
        census.seenIdentities.add(key);
        if (!census.targets.has(key)) {
          // The Hands entry is keyed by the user session, not the DAG root.
          // Using the root here made reportTerminalFailure and the ping renew
          // look up a key that never exists.
          census.targets.set(key, {
            sessionId: entry.sessionId || dagRoot,
            entry,
          });
        }
      }
    }
    return true;
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "keepalive.dag_handle_scan_failed");
    return false;
  }
}

/** One sweep, exported so its decisions can be tested without an interval. */
export async function runKeepaliveTickForTest(deps: KeepaliveDeps): Promise<void> {
  // Reclaim reaches destroyHands, which reads the process-wide handle KV
  // instead of the bucket passed in here. Binding the injected one keeps a
  // sweep driven through this entry point operating on a single bucket; the
  // production path binds it at boot.
  bindHandsKv(deps.kv);
  return tick(deps);
}

interface KeepaliveFailure {
  targetKey: string;
  sessionId: string;
  entry: SandboxEntry;
  error: unknown;
  gone: boolean;
  /** Present where the target is a retention; see `RegisteredSandbox.retention`. */
  retention?: { key: string; ledgerKey: string };
}

/**
 * End the retention of a workload the control plane reports gone.
 *
 * Nothing in a workload that does not exist is left to protect, and the read
 * that releases a retention normally -- live work counted inside the container --
 * has no container to ask, so without this the two records outlive it for ever.
 * Every replica reaches this verdict in the same sweep; the release is
 * conditioned on the revisions it read, so one of them removes the records and
 * the rest find them gone. A release that does not land is left for the next
 * sweep and is not a gap in the census: the target was counted by the walk.
 *
 * The slot is given back here as eviction gives it back, and for the same
 * reason: the target will not be in the next census, so no sweep reconciles it.
 */
async function dropEndedRetention(
  deps: KeepaliveDeps,
  failure: KeepaliveFailure & { retention: { key: string; ledgerKey: string } },
): Promise<void> {
  const { targetKey, sessionId, entry, retention } = failure;
  // The same workload, held as a retention: a record that has since come to name
  // something else is not removed on a verdict about this one.
  const namesEnded = (value: unknown): boolean => {
    if (!isRetentionEntry(value)) return false;
    const held = sandboxEntryFrom(value as HandsKvEntry);
    return !!held && sameRegisteredSandbox(entry, held);
  };
  try {
    const outcome = await releaseEndedRetention(
      retentionStore(deps.kv), retention.key, retention.ledgerKey, namesEnded,
    );
    if (outcome === "contended" || outcome === "not_this_retention") {
      logger.warn(
        { sessionId, workloadId: entry.workloadId, outcome },
        "keepalive.retention_release_deferred",
      );
      return;
    }
    failCounts.delete(targetKey);
    await releaseAdmission(targetKey);
    logger[outcome === "released" ? "warn" : "info"](
      { sessionId, workloadId: entry.workloadId, outcome },
      "keepalive.retention_workload_gone",
    );
  } catch (err) {
    logger.error(
      { err: (err as Error)?.message, sessionId, workloadId: entry.workloadId },
      "keepalive.retention_release_failed",
    );
  }
}

/**
 * How long the failure-handling phase may spend starting evictions.
 *
 * A budget rather than a count, and independent of how many targets failed:
 * evictions run serially and each awaits a stop, so a fleet-sized failure
 * makes this phase fleet-sized and the declared sweep span -- which every
 * refresh gap is derived from -- becomes a number the sweep routinely exceeds.
 * An eviction not started inside it is deferred, which costs nothing: a handle
 * that stays unreachable keeps failing and is evicted on a later sweep, and no
 * deferral expires a handle or reclaims anything.
 */
const FAILURE_PHASE_BUDGET_MS = 30_000;

async function handleKeepaliveFailures(
  deps: KeepaliveDeps,
  failures: KeepaliveFailure[],
  targetCount: number,
  now: () => number = Date.now,
): Promise<void> {
  // More than one independently "gone" result in one tick is more likely to be
  // a shared routing/control-plane fault than simultaneous sandbox loss. Delay
  // immediate eviction and let the ordinary opt-in failure threshold decide.
  const goneCount = failures.filter((failure) => failure.gone).length;
  const suppressImmediateGone = goneCount > 1;
  if (suppressImmediateGone) {
    logger.error(
      { gone: goneCount, total: targetCount },
      "keepalive.multiple_sandboxes_reported_gone",
    );
  }

  const phaseDeadline = now() + FAILURE_PHASE_BUDGET_MS;
  let deferredEvictions = 0;
  for (const failure of failures) {
    const { targetKey, sessionId, entry, error } = failure;
    const goneCircuitOpen = suppressImmediateGone && failure.gone;
    const gone = failure.gone && !goneCircuitOpen;
    const fails = gone
      ? Math.max(SANDBOX_KEEPALIVE_FAIL_LIMIT, (failCounts.get(targetKey) || 0) + 1)
      : (failCounts.get(targetKey) || 0) + 1;
    failCounts.set(targetKey, fails);
    lastVerdict.set(targetKey, { fails, gone });
    logger.warn(
      {
        err: (error as { message?: string })?.message || String(error),
        sessionId,
        workloadId: entry.workloadId,
        fails,
        gone,
        goneCircuitOpen,
      },
      "keepalive.ping_failed",
    );
    // Automatic eviction is opt-in; the default leaves recovery to platform
    // idle/TTL GC rather than acting on an unavailable control plane.
    const evictionDue = SANDBOX_KEEPALIVE_FAIL_LIMIT > 0
      && fails >= SANDBOX_KEEPALIVE_FAIL_LIMIT
      // A multi-target spike gets one additional full-threshold confirmation;
      // otherwise a genuine node-wide loss would be suppressed forever.
      && (!goneCircuitOpen || fails > SANDBOX_KEEPALIVE_FAIL_LIMIT);
    if (failure.retention) {
      // A workload a retention names is never evicted on a failed ping: nothing
      // below -- naming a record by session, closing it, stopping the workload,
      // deleting the key -- is about it, and it holds live work that a ping the
      // control plane or router could not answer says nothing about. What ends
      // the retention on a failed ping is the control plane saying the workload
      // does not exist, under the same verdict and the same threshold that would
      // evict a session's sandbox; the eviction of a registration that named the
      // same workload follows on the next sweep, once the retention is gone.
      if (evictionDue && failure.gone) {
        await dropEndedRetention(deps, { ...failure, retention: failure.retention });
      }
      continue;
    }
    if (now() >= phaseDeadline) {
      // Counted and left for the next sweep. The fail count is already
      // recorded, so nothing is forgotten -- only postponed.
      deferredEvictions += 1;
      continue;
    }
    if (evictionDue) {
      // Failure eviction shares claimIdleStop with idle/expired-retry: identity
      // + ready→closing CAS before destroyHands. Lease is fail-closed and only
      // gates MN cascade (held/unknown → skip); claimDespiteLease still stops a
      // dead sandbox under a live turn so the message can rebuild.
      const named = await recordNamingSandbox(deps.kv, sessionId, entry);
      let activeMessageId = "";
      if (named) {
        const leaseScope = typeof named.info.runScope === "string" && named.info.runScope
          ? named.info.runScope : sessionId;
        const lease = await readRunLeaseState(deps.kv, leaseScope);
        const messageId = (
          entry.messageId || named.info.messageId || ""
        ).trim();
        if (messageId && lease !== "free") activeMessageId = messageId;
        const identity = entryIdentity(named.info);
        const claimed = await claimIdleStop(
          deps,
          named.key,
          identity,
          sessionId,
          named.info,
          named.record.revision,
          named.record,
          undefined,
          {
            expected: entry,
            claimDespiteLease: true,
            claimDespiteSiblings: true,
          },
        );
        if (!claimed) continue;
      } else {
        // No enrollment naming this generation: still stop the known target,
        // but never cascade on an unreadable lease.
        const lease = await readRunLeaseState(deps.kv, sessionId);
        const messageId = (entry.messageId || "").trim();
        if (messageId && lease !== "free") activeMessageId = messageId;
      }
      await destroyHands(
        sessionId,
        entry,
        undefined,
        undefined,
        activeMessageId ? { activeMessageId } : undefined,
      ).catch((err2) =>
        logger.warn({ err: err2, sessionId }, "keepalive.destroy_failed"),
      );
      failCounts.delete(targetKey);
      localRegistry.delete(targetKey);
      await releaseAdmission(targetKey);
      logger.error(
        { sessionId, workloadId: entry.workloadId, fails },
        "keepalive.sandbox_evicted",
      );
    }
  }
  if (deferredEvictions > 0) {
    logger.warn(
      { deferred: deferredEvictions, budgetMs: FAILURE_PHASE_BUDGET_MS },
      "keepalive.failure_budget_exhausted",
    );
  }
}

/**
 * Take every target of this sweep onto the roster, and renew what this replica
 * already holds, before any of them is pinged.
 *
 * The ceiling is held against ordinary admission, never against work already
 * running: a target the sweep faces is never a confirmed-idle handle, so it is
 * either working or unaccounted for, and refusing it here would leave it
 * unpinged rather than keeping the fleet small.
 */
async function admitTargets(
  deps: KeepaliveDeps,
  targets: Map<string, RegisteredSandbox>,
  censusComplete: boolean,
): Promise<Set<string> | null> {
  if (!deps.roster) return null;
  const identities = [...targets.keys()];
  try {
    const result = await reconcileTargets(
      deps.roster.store, deps.roster.config, identities, censusComplete,
    );
    if (result.admitted.length) {
      logger.info({ admitted: result.admitted.length }, "keepalive.roster_reconciled");
    }
    if (result.breach) {
      logger.error(
        { rosterSize: result.rosterSize, ceiling: deps.roster.config.ceiling,
          beyondCeiling: result.beyondCeiling },
        "keepalive.roster_capacity_breach",
      );
    }
    await renewAndReap(
      deps.roster.store, deps.roster.config, new Set(identities), Date.now(), censusComplete,
    );
    if (censusComplete) {
      // Only a sweep that reconciled a complete census may lift the local
      // latch, or report the fleet counted: anything less returns the replica
      // to apparent health on the strength of a reading it could not take.
      latchRosterStale(false);
      markCensusReconciled();
    } else {
      latchRosterStale(true);
      logger.error({ targets: identities.length }, "keepalive.census_incomplete");
    }
    return null;
  } catch (err) {
    // If the marker itself cannot be written, the shared roster still looks
    // healthy -- so this replica latches locally as well and every claim it
    // sees is refused until a sweep completes clean. A neighbour that can write
    // is unaffected; one that cannot is at least not the one admitting.
    await markRosterStale((err as Error)?.message ?? "reconcile failed")
      .catch((markErr) => {
        latchRosterStale(true);
        logger.error(
          { err: (markErr as Error)?.message },
          "keepalive.roster_stale_marker_unwritten",
        );
      });
    logger.error(
      { err: (err as Error)?.message, targets: identities.length },
      "keepalive.roster_reconcile_failed",
    );
    // Targets the roster already holds keep being pinged -- refusing those is
    // how a sandbox with live work in it is reclaimed. The rest are not served:
    // reconcile-before-serving is what makes the deferral count every handle's
    // refresh gap rests on a number the fleet agrees on, and pinging a target
    // no roster holds spends this sweep's budget against that number.
    return await heldIdentities(deps.roster.store);
  }
}

/**
 * The identities the roster is known to hold, or none where it cannot be read.
 *
 * An unreadable roster is not an empty one, but it is equally not evidence that
 * any particular target was admitted -- and this set is only ever used to decide
 * what may be served without reconciliation having succeeded.
 */
async function heldIdentities(store: RosterStore): Promise<Set<string>> {
  const current = await store.read().catch(() => null);
  return new Set(
    (current?.roster.entries ?? [])
      .map((e) => e.identity)
      .filter((i): i is string => !!i),
  );
}

/**
 * Take the targets reconciliation could not admit out of this sweep.
 *
 * Reported at error level rather than dropped quietly: an un-admitted target
 * that is also unserved is a sandbox whose refresh is not happening, and the
 * failure it precedes -- a handle expiring un-pinged -- looks like nothing at
 * all from the outside.
 */
function dropUnadmitted(
  targets: Map<string, RegisteredSandbox>, servable: Set<string>,
): void {
  const refused: string[] = [];
  for (const key of [...targets.keys()]) {
    if (servable.has(key)) continue;
    targets.delete(key);
    refused.push(key);
  }
  if (refused.length) {
    logger.error({ refused }, "keepalive.unadmitted_targets_unserved");
  }
}

/** The verdict the last sweep reached for a target, for tests. */
const lastVerdict = new Map<string, { fails: number; gone: boolean }>();
export function lastVerdictForTest(identityPart: string): { fails: number; gone: boolean } | null {
  for (const [key, v] of lastVerdict) if (key.includes(identityPart)) return v;
  return null;
}

async function reconcileKeepaliveKeyspaces(kv: KV): Promise<void> {
  // Every sweep, not only at boot: an old replica writes the legacy key
  // throughout a rolling upgrade, after every new one has already scanned.
  await reconcileReservedKeys(kv).catch((err) => logger.error(
    { err: (err as Error)?.message }, "keepalive.reserved_key_reconcile_failed",
  ));
  // After that migration and not before it: a pre-scheme replica's binding
  // sitting on a retention's key is moved to its canonical name there, which is
  // what frees the key this puts the retention back under.
  await reassertRetentions(retentionStore(kv)).catch((err) => logger.error(
    { err: (err as Error)?.message }, "keepalive.retention_reassert_failed",
  ));
}

function pruneSweepState(
  targets: Map<string, RegisteredSandbox>,
  seenIdentities: Set<string>,
): void {
  for (const key of failCounts.keys()) {
    if (!targets.has(key)) failCounts.delete(key);
  }
  // Reap by each verdict's lifetime; absence from one rotating sweep is not stale.
  const now = Date.now();
  for (const [identity, cached] of [...bgProbeCache.entries()]) {
    const floor = now - Math.max(BG_VERDICT_TTL_MS, BG_PROBE_TTL_MS);
    if (cached.at < floor) forgetBackgroundWork(identity);
  }
  // Failure streaks must also survive rotating sweeps and expire by age.
  const streakFloor = Date.now() - BG_UNKNOWN_STREAK_TTL_MS;
  for (const [identity, streak] of [...bgUnknownStreak.entries()]) {
    if (streak.at < streakFloor) bgUnknownStreak.delete(identity);
  }
  // Keep generations through in-flight answers, then discard unseen identities.
  for (const identity of [...bgGeneration.keys()]) {
    if (!seenIdentities.has(identity) && !bgProbeInFlight.has(identity)) {
      bgGeneration.delete(identity);
    }
  }
}

function orderedPingTargets(
  targets: Map<string, RegisteredSandbox>,
): Array<readonly [string, RegisteredSandbox]> {
  // Deferred targets lead the next sweep so repeated budget exhaustion stays fair.
  const waiting = pingDeferred.filter((key) => targets.has(key));
  const waitingSet = new Set(waiting);
  return [
    ...waiting.map((key) => [key, targets.get(key)!] as const),
    ...[...targets.entries()].filter(([key]) => !waitingSet.has(key)),
  ];
}

async function pingSandbox(
  deps: KeepaliveDeps,
  targetKey: string,
  target: RegisteredSandbox,
): Promise<KeepaliveFailure | null> {
  const { sessionId, entry } = target;
  const isAgent = entry.provider === "agent-sandbox";
  if (isAgent ? !entry.sessionId : (!entry.workloadId || !entry.platformKey)) return null;

  try {
    // A control-plane status read on both providers, and no command in the
    // container. Live targets still need a Running check; idle reclaim reads
    // the EnvD jobs roster separately and does not refresh LastActivity.
    const status = isAgent
      ? await getAgentSandboxProvider().get({
        provider: "agent-sandbox",
        id: entry.sessionId!,
        sandboxName: entry.sandboxName ?? "",
        namespace: entry.namespace ?? "",
        handsBaseUrl: "",
        userId: entry.userId,
      })
      : await getSafeWorkloadProvider().get({
        provider: "safe-workload",
        id: entry.workloadId!,
        sandboxName: entry.workloadId!,
        namespace: entry.namespace ?? "",
        handsBaseUrl: "",
        platformKey: entry.platformKey!,
      });
    if (status.state === "terminal") {
      throw new SandboxRuntimeTerminalError(
        status.reason ?? "sandbox_workload_terminal",
        `sandbox workload state=${status.state}`,
      );
    }
    if (status.state === "absent") {
      throw new SandboxGoneError(`sandbox workload state=${status.state}`);
    }
    if (status.state !== "running") {
      // Soft / unknown control-plane states are not keepalive failures: counting
      // them would let a brief SaFE blip burn FAIL_LIMIT and destroyHands every
      // target, including sandboxes with live background shells.
      logger.info(
        { sessionId, provider: entry.provider ?? "safe-workload", state: status.state ?? "unknown" },
        "keepalive.sandbox_state_unknown",
      );
      return null;
    }
    failCounts.delete(targetKey);
    const existing = await readHandsEntry(deps.kv, sessionId).catch(() => null);
    if (existing) {
      try {
        const recorded = JSON.parse(existing.value) as HandsKvEntry;
        if (sameRegisteredSandbox(entry, recorded)) {
          await deps.kv.update(existing.key, existing.entry.value, existing.revision);
        }
      } catch (err) {
        logger.warn({ err, sessionId }, "keepalive.kv_refresh_failed");
      }
    }
    logger.info(
      { sessionId, provider: entry.provider ?? "safe-workload", workloadId: entry.workloadId },
      "keepalive.ping",
    );
    return null;
  } catch (error: any) {
    // Not for a retention: the report reads the key as a session's binding and
    // closes it with the reason, which turns the retention's projection into a
    // record the next sweep stops and deletes while the record behind it stands.
    if (error instanceof SandboxRuntimeTerminalError && !target.retention) {
      await reportTerminalFailure(
        deps,
        entry.sessionId || sessionId,
        targetKey,
        error.reason,
      );
    }
    if (error?.sandboxConfirmedRunning === true) {
      failCounts.delete(targetKey);
      logger.error(
        { err: error?.message || String(error), sessionId, workloadId: entry.workloadId },
        "keepalive.router_failed_for_running_sandbox",
      );
      return null;
    }
    return {
      targetKey, sessionId, entry, error, gone: error?.sandboxGone === true,
      retention: target.retention,
    };
  }
}

interface PingPhaseResult {
  deferred: number;
  deferredNow: string[];
  failures: KeepaliveFailure[];
  orderedCount: number;
  pinged: number;
}

async function runPingPhase(
  deps: KeepaliveDeps,
  targets: Map<string, RegisteredSandbox>,
): Promise<PingPhaseResult> {
  const ordered = orderedPingTargets(targets);
  const clock = deps.now ?? Date.now;
  const pingDeadline = clock() + (deps.pingBudgetMs ?? PING_PHASE_BUDGET_MS);
  let pinged = 0;
  let deferred = 0;
  const failures: KeepaliveFailure[] = [];
  const deferredNow: string[] = [];
  await forEachWithLimit(ordered, PING_MAX_IN_FLIGHT, async ([targetKey, target]) => {
    if (clock() >= pingDeadline) {
      deferred += 1;
      deferredNow.push(targetKey);
      return;
    }
    pinged += 1;
    const failure = await pingSandbox(deps, targetKey, target);
    if (failure) failures.push(failure);
  });

  return { deferred, deferredNow, failures, orderedCount: ordered.length, pinged };
}

async function tick(deps: KeepaliveDeps): Promise<void> {
  const seenIdentities = new Set<string>();
  await reconcileKeepaliveKeyspaces(deps.kv);
  const stats = newTickStats();
  const census = await collectTargets(deps, seenIdentities, stats);
  const targets = census.targets;
  const idleHolds = census.idleHolds;
  const servable = await admitTargets(deps, targets, census.complete);
  if (servable) dropUnadmitted(targets, servable);
  pruneSweepState(targets, seenIdentities);

  // Emit scan stats even when every target was reclaimed before the ping phase.
  const localCount = localRegistry.size;
  const kvOnlyCount = targets.size - localCount;
  if (targets.size || seenIdentities.size) {
    logger.info(
      { total: targets.size, local: localCount, kvOnly: kvOnlyCount,
        seen: seenIdentities.size, ...stats,
        sessions: [...new Set([...targets.values()].map((target) => target.sessionId))] },
      "keepalive.tick_scan",
    );
  }

  if (targets.size) {
    const clock = deps.now ?? Date.now;
    const phase = await runPingPhase(deps, targets);

    await handleKeepaliveFailures(deps, phase.failures, targets.size, clock);

    pingDeferred = phase.deferredNow;
    if (phase.deferred > 0) {
      logger.warn(
        { pinged: phase.pinged, deferred: phase.deferred, total: phase.orderedCount,
          budgetMs: deps.pingBudgetMs ?? PING_PHASE_BUDGET_MS },
        "keepalive.ping_budget_exhausted",
      );
    }
  }

  // After ping/failure (or when there were no ping targets): within-window
  // parks sat out of both phases and need a refresh that outlasts them.
  await renewIdleHolds(deps, idleHolds);
}

/**
 * Start the periodic keepalive. Idempotent.
 *
 * @returns the first sweep, which admission waits on: the roster is stamped
 * empty at boot, so a claim committed before the running fleet has been
 * reconciled onto it is checked against a count that omits every sandbox this
 * replica did not create.
 */
export function startSandboxKeepalive(deps: KeepaliveDeps): Promise<void> {
  if (SANDBOX_KEEPALIVE_INTERVAL_SEC <= 0) {
    logger.info("keepalive.disabled (SANDBOX_KEEPALIVE_INTERVAL_SEC <= 0)");
    return Promise.resolve();
  }
  if (timer) return Promise.resolve();
  logger.info(
    {
      intervalSec: SANDBOX_KEEPALIVE_INTERVAL_SEC,
      failLimit: SANDBOX_KEEPALIVE_FAIL_LIMIT,
    },
    "keepalive.start",
  );
  const census = runGuardedSweep(deps);
  // A sweep may outlast the interval, so interval invocations share the guard.
  timer = setInterval(() => void runGuardedSweep(deps), SANDBOX_KEEPALIVE_INTERVAL_SEC * 1000);
  timer.unref?.();
  return census;
}

/**
 * One sweep, never two at once.
 * Overlap would duplicate writes and race conditional updates.
 */
function runGuardedSweep(deps: KeepaliveDeps): Promise<void> {
  if (sweeping) {
    logger.warn({}, "keepalive.tick_still_running");
    return Promise.resolve();
  }
  sweeping = true;
  return tick(deps)
    .catch((err) => logger.warn({ err }, "keepalive.tick_unhandled"))
    .finally(() => { sweeping = false; });
}

/** Stop the periodic keepalive. */
export function stopSandboxKeepalive(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  failCounts.clear();
  localRegistry.clear();
  logger.info("keepalive.stop");
}
