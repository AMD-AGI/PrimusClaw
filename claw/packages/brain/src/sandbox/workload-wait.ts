// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The one wait loop for a SaFE workload that is being provisioned.
 *
 * Single-node sandboxes and multi-node GPU clusters are created with different
 * bodies and become usable on different conditions, but how they are waited on
 * has to be one behaviour: the same poll rhythm, the same reading of a status,
 * the same set of ways to stop waiting. They were two loops before this, and the
 * two came to disagree -- the multi-node one had a queue ceiling and none of the
 * three backstops, so a SaFE that stopped answering left a GPU cluster being
 * polled forever, which is the stuck `launching` session the single-node loop
 * had already been taught to end.
 *
 * What stays a parameter is only what genuinely differs: what counts as ready
 * (a phase for a sandbox, live pod IPs for an Infera cluster), what to do with
 * the workload when the wait is given up (a cluster is reaped so it stops
 * holding GPUs; a sandbox is left to the reaper), and the shape of the progress
 * events each side's consumers already parse.
 */

import pino from "pino";
import { sleep } from "@claw/utils";
import {
  SAFE_API_URL, SANDBOX_POLL_TIMEOUT_MS, SANDBOX_PENDING_TIMEOUT_MS, SANDBOX_START_TIMEOUT_MS,
} from "../config.js";
import { SandboxProvisionTerminalError, classifyWorkloadTerminalReason, workloadTerminalText } from "./errors.js";
import { cleanPlatformText, readWaitingState, type WaitingState } from "./workload-stall.js";

const logger = pino({ name: "workload-wait" });

/**
 * How many different messages a stall may have from the platform before a new one
 * stops counting as progress. A handful of states (the node counts moving as a
 * node cordons or returns) is the platform at work; a message that is new on every
 * read is a counter, and must not keep a stall that never ends alive.
 */
const MAX_STALL_MESSAGES = 16;

/** The platform's text, as much of it as a log line should carry. */
const LOGGED_TEXT_LIMIT = 2000;

/**
 * Gap between status reads once a wait has gone on for a while.
 *
 * A constant rather than a setting. The two loops this replaces both polled every
 * 5s -- one hardcoded, one from RAY_JOB_POLL_INTERVAL_MS, which no deployment set
 * and which named only one of the two paths it would now govern. Keeping it a
 * knob would mean a key whose name implies it tunes multi-node while tuning
 * sandboxes as well; the timeouts that decide when a wait ends are the settings
 * worth exposing, and those are configured.
 */
const POLL_INTERVAL_MS = 5000;

/**
 * Gap between status reads at the start of a wait, and how long the start lasts.
 *
 * A sandbox is usually Running a few seconds after its create (measured on the
 * CPU sandbox workspace, 480 sandboxes over four days: 4.2s p50, 6.8s p90), and a
 * read every POLL_INTERVAL_MS finds it there up to that much later -- on the path
 * the first tool call of every cold run waits on. So a wait reads every
 * POLL_FAST_MS for its first POLL_FAST_WINDOW_MS and then backs off to the old
 * interval, on the old grid: a workload still queued or pulling its image by then
 * is read exactly as often as before, and no workload is seen later than it was.
 * What that costs the platform is bounded per wait, not per minute of waiting:
 * at most POLL_FAST_WINDOW_MS / POLL_FAST_MS reads of one workload's status where
 * there were four, all in the wait's first seconds.
 */
const POLL_FAST_MS = 1000;
const POLL_FAST_WINDOW_MS = 20_000;

/**
 * The gap before the next status read, `elapsedMs` into the wait: POLL_FAST_MS
 * during the window, then whatever reaches the next multiple of POLL_INTERVAL_MS
 * (never less than POLL_FAST_MS). Exported for its test.
 */
export function nextPollGapMs(elapsedMs: number): number {
  if (elapsedMs < POLL_FAST_WINDOW_MS) return POLL_FAST_MS;
  return Math.max(POLL_FAST_MS, POLL_INTERVAL_MS - (elapsedMs % POLL_INTERVAL_MS));
}

/**
 * Phases from which a workload will never become ready.
 *
 * The union of what the two loops each used to check: the sandbox loop knew
 * Failed and Stopped, the multi-node one added Succeeded, Terminated and
 * Cancelled. None of the three can precede a Running, so recognising all of them
 * on both paths only closes a hang -- a Succeeded sandbox workload used to be
 * polled indefinitely, being neither Running nor Pending nor terminal.
 */
export const TERMINAL_PHASES = new Set([
  "failed",
  "stopped",
  "succeeded",
  "terminated",
  "cancelled",
]);

/**
 * SaFE's non-terminal WorkloadPhase values, in SaFE's own casing.
 *
 * Sent to the list endpoint so a session's finished workloads stay out of both the
 * page and its totalCount. Nothing ever removes them from that list -- a sandbox is
 * retired with `stop`, which only moves it to `Stopped`, and only an actual DELETE
 * sets `is_deleted` -- so unfiltered they accumulate for the life of a session.
 *
 * A whitelist over a closed set: WorkloadPhase in SaFE's api package
 * (apis/pkg/apis/amd/v1/workload_types.go) defines exactly Succeeded, Failed,
 * Pending, Running, Updating, NotReady and Stopped, and the four non-terminal ones
 * are listed here.
 *
 * It has to be updated alongside that enum, in a different repository, and getting
 * that wrong is silent: a new non-terminal phase left out would be filtered from
 * the page AND from totalCount, so the shortfall check -- which compares exactly
 * those two -- could not notice it either. The session would report clean and its
 * clusters would run to the workload's own timeout. The client-side TERMINAL_PHASES
 * skip stays for that reason, covering the case where this filter does not apply.
 */
export const ACTIVE_PHASES = "Pending,Running,Updating,NotReady";

/**
 * Seams for the wait loop, defaulted to the real runtime.
 *
 * Present so the rules below can be tested with a scripted status sequence and a
 * clock the test moves itself. Every one of them is a rule about elapsed time,
 * and there is no waiting an hour to find out whether an hour-long backstop
 * fires.
 */
export interface WorkloadWaitDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  /** A fixed gap between reads, in place of the schedule of `nextPollGapMs`. */
  pollMs?: number;
  /** Per-request timeout for one status read. */
  requestTimeoutMs?: number;
  /** 0 disables the backstop (wait forever even when unreadable). */
  unreadableTimeoutMs?: number;
  /** 0 disables the ceiling (queue forever). */
  pendingTimeoutMs?: number;
  /** 0 disables the ceiling (a dispatched workload may stay short of ready forever). */
  startTimeoutMs?: number;
  /** Consecutive 404s that mean the workload is gone. */
  notFoundLimit?: number;
  /**
   * How long those 404s must span as well. Defaults to the span the limit had when
   * every read was POLL_INTERVAL_MS apart (or `pollMs` apart, when that is given), so
   * that reading faster at the start of a wait does not also give up on a workload
   * the platform has not synced yet sooner than it used to.
   */
  notFoundWindowMs?: number;
  /** Minimum gap between progress events. */
  notifyIntervalMs?: number;
  /**
   * Minimum gap between two progress events that announce a change in what the
   * workload is waiting for. The first announcement is not held back, except for
   * a wait the platform has said nothing about (no message): that is announced
   * only once it has lasted this long, because it is also what a workload looks
   * like in the seconds before the platform has synced it, and a sandbox that is
   * simply starting must not be announced as stuck.
   */
  waitNoticeGapMs?: number;
}

/** What a caller is told about a workload that is still coming up. */
export interface WorkloadWaitProgress {
  phase: string;
  queuePosition: number;
  /**
   * What the platform says the workload is waiting for, when it says: queued
   * behind others, or admitted with nothing yet willing to run its pod. Absent
   * for a workload that is starting. Only the line for the user: the platform's
   * own text, which carries its identifiers, goes to the log and no further.
   */
  waiting?: Pick<WaitingState, "kind" | "reason">;
}

/** What a caller is told about a workload that will never come up. */
export interface WorkloadWaitTerminal {
  phase: string;
  /** "stopped" for a stop, "failed" for everything else. */
  status: string;
  reason: string;
  /** What to tell the user, for an ending whose reason alone does not say it. */
  message?: string;
}

export interface WorkloadWaitOptions {
  workloadId: string;
  apiKey: string;
  /**
   * Whether a readable detail means the workload can be used. Also gates the
   * pod-exited check, so anything still short of ready is still watched for a
   * pod that died on the way -- for Infera that is a cluster reporting Running
   * whose role pods are gone, which is exactly when it matters.
   */
  isReady: (detail: Record<string, unknown>) => boolean;
  /** Prefix for this caller's log events, e.g. "hands" or "mn.safe". */
  logPrefix: string;
  /** Progress, throttled by the loop rather than by the caller. */
  onProgress?: (p: WorkloadWaitProgress) => Promise<void>;
  onReady?: (p: WorkloadWaitProgress) => Promise<void>;
  onTerminal?: (t: WorkloadWaitTerminal) => Promise<void>;
  /**
   * Last chance to act on the workload before the wait throws. Runs for every
   * terminal outcome, so a caller that must reclaim resources reclaims them
   * however the wait ended, rather than only on the reasons it thought of.
   */
  onGiveUp?: (g: { reason: string; phase: string }) => Promise<void>;
  /**
   * The run's cancel signal. Aborting it ends the wait at once with
   * `sandbox_wait_interrupted` -- during the sleep between reads and during a
   * read in flight -- and, for a cancel (see `reclaimOnAbort`), runs `onGiveUp`, so
   * the workload this wait was provisioning is reclaimed instead of left for the
   * sweeper.
   */
  signal?: AbortSignal;
  /**
   * Whether the abort that ended the wait is a cancel the wait itself should
   * reclaim for. False for everything the caller will settle on its own -- a
   * graceful restart or a successor taking the run over (the next run adopts the
   * workload), and a deadline or a terminal run row (the failure path reads the
   * platform's account of the workload before it reaps it) -- so `onGiveUp` is
   * not run for those and the workload is left exactly as it is. Read when the
   * abort is seen, not when the wait starts. Absent means every abort is a
   * cancel.
   */
  reclaimOnAbort?: () => boolean;
  /**
   * How long a workload the platform has admitted, whose pod nothing has taken,
   * and for which no node is being added, is waited on before the wait is given up
   * as `sandbox_unschedulable`.
   *
   * Per caller, and absent (off) by default, because it is a policy about what
   * is worth waiting for rather than a fact about workloads. A single-node
   * sandbox that no node will run does not start by waiting longer; a multi-node
   * GPU cluster is another matter, and a hosted application has its own owner.
   * Counted from the first read that shows the pod untaken, restarted whenever the
   * platform says something about it that it has not said during the stall, and
   * cleared the moment anything takes the pod, so it measures an absence of
   * progress and never the time a healthy start takes.
   *
   * What the platform writes on such a workload -- the scheduler's "0/7 nodes are
   * available", the autoscaler's "pod didn't trigger scale-up" -- says why the pod
   * is stuck, and is not progress by being there: a message is on every unplaced
   * pod, including one that no node will ever take. Progress is a scale-up the
   * platform reports as triggered, or a message that changes. The platform
   * writes only the newest of its scheduling events on the workload, and the
   * scheduler keeps repeating its own after the autoscaler's one, so a scale-up
   * that was reported stays in force through the scheduler's account that follows
   * it, and ends only when the autoscaler says it will not add a node, when the
   * platform withdraws its message, or when a pod is taken. Not covered: a
   * queued workload (a queue moves, and the Pending ceiling bounds it) and an
   * admitted one with a scale-up under way (a node can take minutes to arrive);
   * those keep the ceilings of their phase, the Pending one while Pending and the
   * start one once the platform reports it NotReady. Nor an admitted one the
   * autoscaler says capacity can come for (`capacityWait`: an account at its
   * per-user limit, a node being given back): that is a wait for capacity too, on
   * the same ceilings as a node being added. 0 or absent disables.
   */
  unschedulableTimeoutMs?: number;
  /**
   * The ceiling for a workload the platform reports dispatched (NotReady) while it
   * says a node is being added for it (`TriggeredScaleUp`): such a wait is for
   * capacity, which for a GPU node can take hours, not for a start. When set, that
   * wait runs on this ceiling, counted from the first read of the scale-up, and the
   * start ceiling does not run during it; 0 means no ceiling. Absent (the default,
   * and what a multi-node cluster passes) keeps the ceilings of the phase: the
   * start ceiling applies as it always did. Opt-in, so that a caller whose start
   * ceiling is "wait indefinitely" is never given a limit it did not ask for.
   *
   * The same ceiling, on the same clock, covers a dispatched workload the
   * autoscaler says capacity can come for (`capacityWait`), which is a wait for
   * capacity of the same kind; the clock runs on through a change between the two.
   */
  scaleUpTimeoutMs?: number;
  /**
   * The ceiling on one continuous Pending wait, in place of
   * SANDBOX_PENDING_TIMEOUT_SECONDS, for a caller that derives its own (the sandbox
   * a run opens bounds it by what the run's own timeout leaves; see
   * `capacityWaitTimeoutMs`). 0 means no ceiling; absent keeps the setting.
   */
  pendingTimeoutMs?: number;
  /** Status URL read each poll; the SaFE workload detail of `workloadId` when absent. */
  detailUrl?: string;
  /** Maps a status body to the workload detail shape the loop reads; the body itself when absent. */
  readDetail?: (body: unknown) => Record<string, unknown>;
  deps?: WorkloadWaitDeps;
}

/**
 * `sleep`, cut short when the signal aborts. The timer behind `sleep` is left
 * to run out; only the wait on it is abandoned.
 */
async function sleepUnlessAborted(
  doSleep: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return await doSleep(ms);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([doSleep(ms), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

/**
 * Poll a workload until it is ready, and return the detail that said so.
 *
 * A readable Pending is a healthy queued state and is waited on indefinitely --
 * a queued workload is never dispatched and SaFE never times it out for us --
 * bounded only by the queue ceiling. The wait ends on:
 *   - ready                            -> returns the detail;
 *   - a terminal phase                 -> reason from the classifier;
 *   - a pod that exited before ready    -> sandbox_exited_before_ready;
 *   - consecutive 404s past the limit  -> sandbox_gone;
 *   - an unreadable status past the deadline -> sandbox_status_unreadable:
 *     persistent non-2xx (401 and 403 included, since a flaky auth backend can
 *     blip one and a single sample must not be terminal), fetch failures, or a
 *     2xx whose body carries no phase;
 *   - Pending past the ceiling         -> sandbox_pending_timeout, counted only
 *     while queued and reset on dispatch;
 *   - dispatched with a node being added, or with the autoscaler saying capacity
 *     can come (an account at its limit, a node being given back), past
 *     `scaleUpTimeoutMs`, for a caller that set it -> sandbox_pending_timeout,
 *     counted from the first read of either and reset once it is neither;
 *   - admitted, no node has taken the pod, none is being added and none can come
 *     by waiting, past
 *     `unschedulableTimeoutMs` -> sandbox_unschedulable, counted from the first
 *     such read, restarted by a message the stall has not had before, and
 *     cleared the moment a pod is taken, a scale-up is triggered (and it stays
 *     cleared while the scheduler's account follows the scale-up, until the
 *     autoscaler says it will not add a node) or the workload goes back to the
 *     queue;
 *   - dispatched but not ready past its own ceiling -> sandbox_start_timeout,
 *     counted from the first read that is not Pending (nor, for a caller that set
 *     `scaleUpTimeoutMs`, a node being added), and reset if it falls back to either. SaFE reports a container's waiting state nowhere
 *     (an image that can never be pulled reads as an ordinary slow start), so
 *     the only honest signal that a start will not finish is time;
 *   - the run's signal aborting        -> sandbox_wait_interrupted.
 *
 * Any readable status refreshes the unreadable deadline, so healthy queuing and
 * a dark SaFE are never confused for one another.
 */
export async function waitForWorkloadReady(
  opts: WorkloadWaitOptions,
): Promise<Record<string, unknown>> {
  const { workloadId, apiKey, isReady, logPrefix, deps } = opts;
  const doFetch = deps?.fetchImpl ?? fetch;
  const doSleep = deps?.sleepImpl ?? sleep;
  const now = deps?.nowImpl ?? Date.now;
  const FIXED_POLL_MS = deps?.pollMs;
  const REQUEST_TIMEOUT_MS = deps?.requestTimeoutMs ?? 15_000;
  const UNREADABLE_TIMEOUT_MS = deps?.unreadableTimeoutMs ?? SANDBOX_POLL_TIMEOUT_MS;
  const PENDING_TIMEOUT_MS = opts.pendingTimeoutMs ?? deps?.pendingTimeoutMs ?? SANDBOX_PENDING_TIMEOUT_MS;
  const START_TIMEOUT_MS = deps?.startTimeoutMs ?? SANDBOX_START_TIMEOUT_MS;
  const NOT_FOUND_LIMIT = deps?.notFoundLimit ?? 12;
  const NOT_FOUND_WINDOW_MS = deps?.notFoundWindowMs
    ?? Math.max(0, NOT_FOUND_LIMIT - 1) * (FIXED_POLL_MS ?? POLL_INTERVAL_MS);
  const NOTIFY_INTERVAL_MS = deps?.notifyIntervalMs ?? 600_000;
  const WAIT_NOTICE_GAP_MS = deps?.waitNoticeGapMs ?? 30_000;
  const UNSCHEDULABLE_TIMEOUT_MS = opts.unschedulableTimeoutMs ?? 0;
  const SCALE_UP_TIMEOUT_MS = opts.scaleUpTimeoutMs;

  const detailUrl = opts.detailUrl ?? `${SAFE_API_URL}/api/v1/workloads/${workloadId}`;
  const pollStart = now();
  let lastNotifyMs = 0;
  let consecutiveNotFound = 0;
  // When the current run of 404s began; meaningful only while consecutiveNotFound > 0.
  let notFoundSince = 0;
  // What the last `poll_status` line said, and when, so a read every second does
  // not also log every second: a line is written when the status changes, and
  // otherwise no more often than the old poll interval.
  let lastStatusLog = "";
  let lastStatusLogMs = 0;
  let lastReadableMs = pollStart;
  let lastProblem = "";
  // When the workload was first seen queued. Measured only while it is still
  // Pending; leaving Pending stops the clock for good.
  let pendingSince: number | null = null;
  // When the workload was first seen dispatched (a readable phase other than
  // Pending) and still short of ready. Cleared on a fall back to Pending.
  let dispatchedSince: number | null = null;
  // When the workload was first seen admitted with its pod untaken. Cleared as
  // soon as a read shows anything else, so it only grows through an unbroken
  // absence of progress.
  let unscheduledSince: number | null = null;
  // When a dispatched workload was first seen with a node being added for it, in
  // an unbroken run of such reads; used only when the caller set scaleUpTimeoutMs.
  let scaleUpSince: number | null = null;
  // What the platform has said about the pod during this stall. A message not
  // among them is the platform doing something, so the stall starts over; one it
  // has already said, again, is not. Bounded, so a message that changes on every
  // read (a counter, a timestamp) cannot hold the stall open for ever.
  const unscheduledDetails = new Set<string>();
  // Whether the last read was a node being added. A scale-up is visible on the
  // workload only while it is the newest scheduling event, so the next read is
  // asked to keep it in force (see readWaitingState).
  let scaleUpSeen = false;
  // The same for a wait for capacity: the reason the last read was given, or
  // false when it was not one.
  let capacitySeen: string | false = false;
  // When the workload was first seen waiting with nothing said about why, in an
  // unbroken run of such reads. Such a wait is announced only once it has lasted
  // WAIT_NOTICE_GAP_MS: a workload the platform has not synced yet looks the same.
  let silentSince: number | null = null;
  // The last waiting state the user was told about, and when. Compared on
  // (kind, queue position, reason) so a change is announced and a repeat is not.
  let lastWaitingSig = "";
  let lastWaitingNoticeMs = 0;
  const signal = opts.signal;

  /** Run the caller's last-chance hook, then end the wait terminally. */
  const giveUp = async (reason: string, phase: string, message: string): Promise<never> => {
    // Swallowed deliberately: a hook that fails must not replace the reason the
    // wait ended with, which is the part the caller acts on.
    await opts.onGiveUp?.({ reason, phase }).catch((e) => {
      logger.warn({ err: String(e), workloadId, reason }, `${logPrefix}.give_up_hook_failed`);
    });
    throw new SandboxProvisionTerminalError(reason, message);
  };

  /** End the wait because the run was cancelled, reclaiming what it created. */
  const interrupted = async (phase: string): Promise<never> => {
    const message = `workload ${workloadId} startup was interrupted before it became ready`;
    if (opts.reclaimOnAbort && !opts.reclaimOnAbort()) {
      logger.info({ workloadId }, `${logPrefix}.wait_left_to_caller`);
      throw new SandboxProvisionTerminalError("sandbox_wait_interrupted", message);
    }
    return await giveUp("sandbox_wait_interrupted", phase, message);
  };

  while (true) {
    if (signal?.aborted) return await interrupted("");
    await sleepUnlessAborted(doSleep, FIXED_POLL_MS ?? nextPollGapMs(now() - pollStart), signal);
    if (signal?.aborted) return await interrupted("");
    const elapsed = ((now() - pollStart) / 1000).toFixed(1);

    if (UNREADABLE_TIMEOUT_MS > 0 && now() - lastReadableMs > UNREADABLE_TIMEOUT_MS) {
      // Report how long the status has been unreadable rather than the whole
      // wait: a workload that queued healthily for hours before SaFE went dark
      // should read "unreadable for 3600s", not the total elapsed time.
      const unreadableFor = ((now() - lastReadableMs) / 1000).toFixed(1);
      return await giveUp(
        "sandbox_status_unreadable",
        "",
        `workload ${workloadId} status unreadable for ${unreadableFor}s (last: ${lastProblem || "unknown"})`,
      );
    }

    let phase = "";
    let queuePosition = 0;
    let detail: Record<string, unknown> = {};
    try {
      const resp = await doFetch(detailUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
          : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!resp.ok) {
        if (resp.status === 404) {
          if (consecutiveNotFound === 0) notFoundSince = now();
          consecutiveNotFound++;
          if (consecutiveNotFound >= NOT_FOUND_LIMIT && now() - notFoundSince >= NOT_FOUND_WINDOW_MS) {
            return await giveUp(
              "sandbox_gone",
              "",
              `workload ${workloadId} disappeared (${consecutiveNotFound} consecutive 404s)`,
            );
          }
        } else {
          // A non-404 breaks the streak, so it must not leave a stale count
          // that later false-positives sandbox_gone.
          consecutiveNotFound = 0;
        }
        lastProblem = `HTTP ${resp.status}`;
        logger.warn({ workloadId, status: resp.status, elapsed, consecutiveNotFound }, `${logPrefix}.poll_error`);
        continue;
      }
      // A 2xx breaks the streak whatever its body turns out to be.
      consecutiveNotFound = 0;
      const body: unknown = await resp.json();
      detail = opts.readDetail ? opts.readDetail(body) : body as Record<string, unknown>;
      phase = String((detail.phase as string) ?? "").toLowerCase();
      queuePosition = (detail.queuePosition as number) || 0;

      // Readable means a 2xx that parsed into a phase, and only that refreshes
      // the deadline. An unparseable body throws in json() above; a 2xx with no
      // phase is not a status we can act on either, so neither may pass for
      // healthy queuing.
      if (phase) {
        lastReadableMs = now();
        lastProblem = "";
      } else {
        lastProblem = `HTTP ${resp.status} (empty phase)`;
        logger.warn({ workloadId, status: resp.status, elapsed }, `${logPrefix}.poll_empty_phase`);
      }
    } catch (e: any) {
      if (e instanceof SandboxProvisionTerminalError) throw e;
      // A read cut short by the cancel is the cancel, not an unreadable status.
      if (signal?.aborted) return await interrupted("");
      // A fetch exception is not a 404, so it breaks the streak, and it leaves
      // the status unreadable rather than refreshing the deadline.
      consecutiveNotFound = 0;
      lastProblem = String(e?.message ?? e).slice(0, 200);
      logger.warn({ err: e, workloadId, elapsed }, `${logPrefix}.poll_exception`);
      continue;
    }

    const ready = Boolean(phase) && isReady(detail);
    const statusLog = `${phase}|${queuePosition}|${ready}`;
    if (statusLog !== lastStatusLog || now() - lastStatusLogMs >= POLL_INTERVAL_MS) {
      lastStatusLog = statusLog;
      lastStatusLogMs = now();
      logger.info({ workloadId, phase, queuePosition, ready, elapsed }, `${logPrefix}.poll_status`);
    }

    if (ready) {
      await opts.onReady?.({ phase, queuePosition }).catch(() => {});
      logger.info({ workloadId, elapsed }, `${logPrefix}.workload_ready`);
      return detail;
    }

    // Ahead of the phase check, and deliberately: a workload can report a
    // terminal phase because its pod exited, and "the image exits instead of
    // serving" is the more useful of the two answers to hand back.
    //
    // Short of ready, so a pod that has already exited will not be coming back.
    // Gated on readiness rather than on the phase, which is the same thing for a
    // sandbox but not for an Infera cluster: that reports Running while its role
    // pods are still arriving, and a role pod that dies in that window leaves a
    // cluster that reads healthy and never becomes usable.
    const pods = Array.isArray(detail.pods) ? (detail.pods as Record<string, unknown>[]) : [];
    const exited = pods.find((p) => {
      const pp = String(p?.phase ?? "").toLowerCase();
      return pp === "succeeded" || pp === "failed";
    });
    if (exited) {
      const podPhase = String(exited.phase ?? "");
      await opts.onTerminal?.({
        phase: "Failed",
        status: "failed",
        reason: "sandbox_exited_before_ready",
      }).catch(() => {});
      logger.error({ workloadId, podPhase, elapsed }, `${logPrefix}.exited_before_ready`);
      return await giveUp(
        "sandbox_exited_before_ready",
        phase,
        `workload ${workloadId} pod terminated (phase=${podPhase}) before becoming ready`
        + " -- the image likely exits immediately instead of running its server",
      );
    }

    if (TERMINAL_PHASES.has(phase)) {
      // Keep the stop/failure distinction: Stopped covers the workload's own
      // timeout and an admin or owner stopping it, none of which are crashes,
      // and a consumer needs to tell those apart from a failure.
      const reason = classifyWorkloadTerminalReason(detail);
      const status = phase === "stopped" ? "stopped" : "failed";
      await opts.onTerminal?.({ phase, status, reason }).catch(() => {});
      // With the platform's account of why (the AdminFailed condition's message):
      // without it a caller reads that the sandbox failed, never why.
      const said = workloadTerminalText(detail);
      return await giveUp(reason, phase, `workload ${workloadId} entered terminal phase=${phase}${said ? ` (${said})` : ""}`);
    }

    // What the platform says the workload is waiting for, if it is waiting. Read
    // before the ceilings below so that an admitted workload nothing will run is
    // ended on its own, shorter limit rather than on the long one meant for a
    // sandbox that is genuinely starting.
    const waiting = readWaitingState(detail, scaleUpSeen, capacitySeen);
    // A body with no phase says nothing about the workload, so what was seen
    // before it stands; any other read decides it.
    if (phase) {
      scaleUpSeen = waiting?.scalingUp === true;
      capacitySeen = waiting?.capacityWait === true ? waiting.reason : false;
    }
    if (waiting?.kind === "unscheduled") {
      const t = now();
      if (unscheduledSince === null) {
        unscheduledSince = t;
        unscheduledDetails.clear();
        unscheduledDetails.add(waiting.detail);
      } else if (!unscheduledDetails.has(waiting.detail) && unscheduledDetails.size < MAX_STALL_MESSAGES) {
        unscheduledDetails.add(waiting.detail);
        unscheduledSince = t;
      }
      if (UNSCHEDULABLE_TIMEOUT_MS > 0 && t - unscheduledSince > UNSCHEDULABLE_TIMEOUT_MS) {
        const stalledFor = ((t - unscheduledSince) / 1000).toFixed(0);
        // The user and the model read `reason`; the platform's own text, with its
        // identifiers, is for the log.
        const message = `workload ${workloadId} could not be scheduled: ${waiting.reason}`
          + ` (admitted by the platform, but no node took its pod for ${stalledFor}s; phase=${phase})`;
        await opts.onTerminal?.({
          phase, status: "failed", reason: "sandbox_unschedulable", message,
        }).catch(() => {});
        logger.error(
          { workloadId, phase, stalledFor, reason: waiting.reason, platformMessage: cleanPlatformText(waiting.detail, LOGGED_TEXT_LIMIT) },
          `${logPrefix}.unschedulable`,
        );
        return await giveUp("sandbox_unschedulable", phase, message);
      }
    } else {
      unscheduledSince = null;
    }

    // The queue ceiling, enforced only while genuinely queued. The moment the
    // workload leaves the queue the clock stops and stays off, so one that is
    // dispatched and busy pulling a large image is never reaped as "pending".
    // An unreadable phase leaves the clock alone; that case belongs to the
    // backstop above.
    //
    // A dispatched workload with a node being added for it is waiting for
    // capacity, which for a GPU node can take hours, not for a start: for a caller
    // that asked (scaleUpTimeoutMs), it runs on that ceiling, from the first read
    // of the scale-up, and the start ceiling does not run.
    // A node being added and a node the autoscaler will add once capacity frees
    // up are both waits for capacity, on one clock.
    const scalingUp = waiting?.scalingUp === true || waiting?.capacityWait === true;
    if (phase === "pending") {
      dispatchedSince = null;
      scaleUpSince = null;
      if (pendingSince === null) pendingSince = now();
      if (PENDING_TIMEOUT_MS > 0 && now() - pendingSince > PENDING_TIMEOUT_MS) {
        const pendingFor = ((now() - pendingSince) / 1000).toFixed(1);
        return await giveUp(
          "sandbox_pending_timeout",
          phase,
          `workload ${workloadId} still queued (Pending) after ${pendingFor}s`
          + (waiting?.capacityWait ? `: ${waiting.reason}` : ""),
        );
      }
    } else if (phase && scalingUp && SCALE_UP_TIMEOUT_MS !== undefined) {
      pendingSince = null;
      dispatchedSince = null;
      if (scaleUpSince === null) scaleUpSince = now();
      if (SCALE_UP_TIMEOUT_MS > 0 && now() - scaleUpSince > SCALE_UP_TIMEOUT_MS) {
        const scalingFor = ((now() - scaleUpSince) / 1000).toFixed(1);
        return await giveUp(
          "sandbox_pending_timeout",
          phase,
          waiting?.capacityWait
            ? `workload ${workloadId} still waiting for capacity after ${scalingFor}s (phase=${phase}): ${waiting.reason}`
            : `workload ${workloadId} still waiting for the platform to add a node after ${scalingFor}s (phase=${phase})`,
        );
      }
    } else if (phase) {
      pendingSince = null;
      scaleUpSince = null;
      // Dispatched and still short of ready (the terminal and ready cases left
      // above), so the start has to finish within its own ceiling.
      if (dispatchedSince === null) dispatchedSince = now();
      if (START_TIMEOUT_MS > 0 && now() - dispatchedSince > START_TIMEOUT_MS) {
        const startingFor = ((now() - dispatchedSince) / 1000).toFixed(1);
        const message = `workload ${workloadId} was scheduled but did not become ready within ${startingFor}s`
          + " (phase=" + phase + ") -- its container may be unable to start, for example an image that cannot be pulled";
        await opts.onTerminal?.({ phase, status: "failed", reason: "sandbox_start_timeout" }).catch(() => {});
        return await giveUp("sandbox_start_timeout", phase, message);
      }
    }

    // Two reasons to tell the caller: the slow periodic one, and a change in
    // what the workload is waiting for. The second is what lets a user see that
    // the sandbox is held up, and why, the moment the platform says so instead
    // of ten minutes into a progress bar that does not move; it is paced so a
    // reason that flaps cannot flood the stream.
    //
    // A wait the platform has said nothing about is not announced until it has
    // lasted a while: the first read after a create usually finds a workload the
    // platform has not synced yet (Pending, no pods, no message), which is the
    // same state, and a sandbox that starts a few seconds later was never waiting
    // for anything. Until then the caller is told what it was told before there
    // was a reason to say more. The stall clock above is not affected.
    const nowMs = now();
    if (waiting?.silent) silentSince ??= nowMs;
    else silentSince = null;
    const told = waiting && !(waiting.silent && nowMs - silentSince! < WAIT_NOTICE_GAP_MS) ? waiting : null;
    const waitingSig = told ? `${told.kind}|${queuePosition}|${told.reason}` : "";
    if (!told) lastWaitingSig = "";
    const waitingChanged = told !== null && waitingSig !== lastWaitingSig
      && (lastWaitingNoticeMs === 0 || nowMs - lastWaitingNoticeMs >= WAIT_NOTICE_GAP_MS);
    if (waitingChanged || lastNotifyMs === 0 || nowMs - lastNotifyMs >= NOTIFY_INTERVAL_MS) {
      lastNotifyMs = nowMs;
      if (told && waitingChanged) {
        lastWaitingSig = waitingSig;
        lastWaitingNoticeMs = nowMs;
        logger.info(
          { workloadId, phase, queuePosition, waiting: told.kind, reason: told.reason, platformMessage: cleanPlatformText(told.detail, LOGGED_TEXT_LIMIT) },
          `${logPrefix}.waiting`,
        );
      }
      await opts.onProgress?.({
        phase, queuePosition, ...(told ? { waiting: { kind: told.kind, reason: told.reason } } : {}),
      }).catch(() => {});
    }
  }
}
