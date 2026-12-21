// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import {
  SANDBOX_WORKSPACE_NOT_ALLOWED,
  allowedSandboxWorkspaces,
  sandboxWorkspaceAllowed,
  sandboxWorkspaceNotAllowedText,
} from "@claw/protocol";
import { SANDBOX_CPU_NAMESPACE, SANDBOX_NAMESPACE } from "../config.js";

/**
 * A sandbox this deployment has no way to stop, ever.
 *
 * Distinct from a stop that failed, because the two want opposite handling and
 * folding them together wedges sessions. Teardown refuses to replace a sandbox
 * it could not confirm stopped -- correctly, since a workload that is still
 * running would otherwise be orphaned while its replacement writes the same
 * workspace. But that reasoning assumes retrying could still succeed. An entry
 * with no platform key, or a deployment with no control-plane URL, has nothing
 * to retry: the stop is not failing, it is unavailable, and refusing forever
 * leaves the session unusable until its TTL with no operator action that helps.
 *
 * So this one is caught and the teardown continues: local state is released and
 * the entry cleared, and the workload is left to the control plane's own GC --
 * which is what happened before teardown could refuse at all. One leaked
 * workload, bounded by that GC, beats a session that can never be rebuilt.
 */
export class SandboxStopUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxStopUnavailable";
  }
}

/**
 * SandboxProvisionTerminalError marks a sandbox-provisioning outcome that is
 * TERMINAL — the SaFE Workload reached a terminal phase (Failed/Stopped, incl.
 * the TTL timeout that stops a running workload), the pod died before becoming
 * ready, or the workload disappeared. These must NOT be retried: the outcome
 * will not be fixed by re-queuing, and blind retries produce zombie
 * `launching`/`active` sessions (never a queryable terminal state).
 *
 * The task runner routes this ahead of the generic retryable-error check so the
 * session is failed terminally (ack, no nak, no reap-then-retry) with a stable
 * `failure_reason`.
 */
export class SandboxProvisionTerminalError extends Error {
  /** Stable machine reason surfaced as sandboxStatus.reason / failure_reason. */
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "SandboxProvisionTerminalError";
    this.reason = reason;
  }
}

/**
 * The provisioning give-up behind `err`, wherever it sits in the cause chain.
 *
 * A lazy sandbox open reaches the runner wrapped in `SandboxAttachError`
 * (agent/attach-error.ts), so matching on the thrown class alone reads a
 * terminal give-up as an ordinary failure: it is recorded as `agent_error`,
 * and one whose message names a retryable status is naked back into the queue.
 */
/**
 * A sandbox or multi-node refusal whose banner code is fixed at the throw.
 *
 * The message stays human-readable. Classification reads `code`, so a wording
 * change does not move the failure into another bucket.
 */
export class SandboxFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SandboxFailure";
    this.code = code;
  }
}

/**
 * The coded sandbox failure behind `err`, wherever it sits in the cause chain.
 *
 * A lazy sandbox open wraps the original error. Matching the thrown class
 * alone would miss it and fall through to message text.
 */
export function sandboxFailureOf(err: unknown): SandboxFailure | null {
  let current: unknown = err;
  for (let depth = 0; current && depth < 4; depth++) {
    if (current instanceof SandboxFailure) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export function provisionTerminalOf(err: unknown): SandboxProvisionTerminalError | null {
  let current: unknown = err;
  for (let depth = 0; current && depth < 4; depth++) {
    if (current instanceof SandboxProvisionTerminalError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * The provisioning endings that mean the platform cannot give this run a sandbox
 * right now, after the run has already waited as long as the deployment allows
 * for one: the early limit on a workload no node will run, the ceiling on one
 * that was admitted and never became ready, and the queue ceiling.
 *
 * What they share is what a second try inside the same run buys: the same wait
 * again, for the same cause, ending the same way. It used to be bought anyway --
 * the open failed as a tool error, the model read it and called the tool again,
 * and the user sat through the whole wait a second time. These are the endings
 * the rest of the run is told about instead of offered another go at.
 *
 * Not the other provisioning endings (a pod that exited, a workload that
 * vanished, a status that could not be read): those do not say that waiting is
 * what failed.
 */
export const SANDBOX_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  "sandbox_unschedulable",
  "sandbox_start_timeout",
  "sandbox_pending_timeout",
  // Not a wait, but the same answer to "what does a second try buy": the
  // platform refused the account, and it refuses it again a second later.
  "sandbox_workspace_forbidden",
  // Nor this one: the deployment does not let a sandbox run in that workspace,
  // and a second try names the same workspace.
  "sandbox_workspace_not_allowed",
  // Nor this: the platform refused the create request itself (an admission
  // webhook, a validation error), and a second try sends the same request.
  "sandbox_rejected",
  // Nor this: the caller's sandbox or GPU quota is used up until one of their
  // own sandboxes ends.
  "sandbox_quota_exceeded",
]);

/**
 * The platform refused the request to create the sandbox workload: a 4xx answer
 * to the create, such as an admission webhook's denial ("timeout 64800 exceeds
 * the qos limit of 10800 seconds for scope Sandbox"). Nothing was created, and
 * the same request is refused again, so the run is failed for it with the
 * platform's own words (see `sandboxRejectedText`).
 */
export const SANDBOX_REJECTED = "sandbox_rejected";

/**
 * The control plane refused the create because the caller's per-person quota
 * (concurrent sandboxes or GPUs) is used up (`429 grant_quota_exceeded`).
 */
export const SANDBOX_QUOTA_EXCEEDED = "sandbox_quota_exceeded";

/** What the user is told when their sandbox quota is used up, with the platform's words. */
export function sandboxQuotaText(platformText: string): string {
  return `Your sandbox quota is used up: ${platformText || "no detail given"}.`
    + " Stop one of your running sandboxes or ask an administrator to raise the quota, then try again.";
}

/**
 * Provisioning endings that do NOT fail a run that goes on without a sandbox:
 * an account or workspace the platform refuses (that is the account's standing,
 * and a turn that carries on without a sandbox there is the designed behaviour)
 * and a wait the run itself cancelled (the run ends as cancelled, not failed).
 * Every other provisioning ending, and a create that failed
 * (`sandbox_create_failed`), fails it: see TaskRunner.provisionFailure.
 */
const NOT_A_RUN_FAILURE: ReadonlySet<string> = new Set([
  "sandbox_workspace_forbidden",
  "sandbox_workspace_not_allowed",
  "sandbox_wait_interrupted",
]);

/** The longest platform text carried into a failure message. */
const PLATFORM_TEXT_LIMIT = 600;

/** One line of the platform's text: control characters and runs of space folded, cut at `limit`. */
export function oneLineText(raw: unknown, limit: number): string {
  const text = String(raw ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * What the platform said in a refused create's body: SaFE's `errorMessage` when
 * the body is its JSON error shape, else the body itself. One line, cut to a
 * bound.
 *
 * `mask` is applied to the text as the platform wrote it, BEFORE it is folded
 * onto one line and cut: a credential the platform echoed back only matches the
 * value that was sent while it is whole and keeps its own line breaks. Folded
 * first, a multi-line value (a PEM key) no longer matches and goes out in clear;
 * cut first, a value that straddles the cut leaves its prefix in clear. Nothing
 * downstream can catch either, since every later mask also matches whole values.
 */
export function platformErrorText(body: string, mask: (text: string) => string): string {
  let said: unknown = body;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      said = parsed.errorMessage ?? parsed.message ?? parsed.error ?? body;
    }
  } catch { /* not JSON: the body is the text */ }
  const text = typeof said === "string" ? said : JSON.stringify(said) ?? "";
  return oneLineText(mask(text), PLATFORM_TEXT_LIMIT);
}

/**
 * The timeout a run asked for and the one Claw sent, when the platform's refusal
 * is about it. Claw adds SHUTDOWN_BUFFER_SECONDS to a requested timeout (the
 * room to stop the run cleanly at its deadline), so a request under the
 * platform's ceiling can be refused once padded; without both numbers the
 * caller reads a refusal of a number it never sent.
 *
 * `ceiling` is the limit the platform named ("qos limit of N seconds"), when it
 * named one. Empty when the refusal is not about the timeout.
 */
export function timeoutRefusalNote(
  platformText: string,
  timeout: { requestedSec?: number; sentSec: number; bufferSec: number },
): string {
  if (!/\btimeout\b/i.test(platformText)) return "";
  const limit = /limit of (\d+) seconds/i.exec(platformText);
  const ceiling = limit ? Number(limit[1]) : null;
  const above = ceiling !== null && timeout.sentSec > ceiling ? `, above the platform's limit of ${ceiling}s` : "";
  if (timeout.requestedSec === undefined) {
    return `The run named no timeout; Claw sent timeout=${timeout.sentSec}s (the deployment's default)${above}.`;
  }
  const padded = timeout.requestedSec + timeout.bufferSec;
  const how = padded === timeout.sentSec
    ? `Claw adds ${timeout.bufferSec}s to stop the run cleanly and sent timeout=${timeout.sentSec}s`
    : `Claw sent timeout=${timeout.sentSec}s (${timeout.requestedSec}s + ${timeout.bufferSec}s, capped by the deployment)`;
  const within = ceiling !== null && timeout.requestedSec + timeout.bufferSec > ceiling && timeout.requestedSec <= ceiling
    ? ` A timeout of at most ${Math.max(0, ceiling - timeout.bufferSec)}s fits.`
    : "";
  return `The run asked for timeout=${timeout.requestedSec}s; ${how}${above}.${within}`;
}

/**
 * The failure message for a create the platform refused: the HTTP status, the
 * platform's own words, and, when the refusal is about the timeout, the numbers
 * asked for and sent (`timeoutRefusalNote`).
 */
export function sandboxRejectedText(
  status: number,
  platformText: string,
  timeout: { requestedSec?: number; sentSec: number; bufferSec: number },
): string {
  const note = timeoutRefusalNote(platformText, timeout);
  return `The platform refused to create the sandbox (HTTP ${status}): ${platformText || "no reason given"}`
    + (note ? ` ${note}` : "");
}

/**
 * Why a run that asked for a sandbox and never had one failed, from the error
 * its last open ended with: the provisioning code and its message, or null when
 * the ending is not a failure of the run (NOT_A_RUN_FAILURE) or says nothing
 * about the sandbox at all. `classify` maps an untyped error's text to a code
 * (the reaper's `classifySandboxFailure`), so a create that failed with a 5xx
 * reads as `sandbox_create_failed`.
 */
export function sandboxOpenFailureOf(
  err: unknown,
  classify: (message: string) => string | null,
): { reason: string; message: string } | null {
  const coded = sandboxFailureOf(err);
  if (coded) return { reason: coded.code, message: coded.message };
  const terminal = provisionTerminalOf(err);
  if (terminal) {
    if (NOT_A_RUN_FAILURE.has(terminal.reason)) return null;
    return { reason: terminal.reason, message: String(terminal.message ?? "") };
  }
  let current: unknown = err;
  for (let depth = 0; current && depth < 4; depth++) {
    const message = current instanceof Error ? current.message : String(current);
    const reason = classify(message);
    if (reason) return { reason, message };
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * The platform refused to create the sandbox workload because the caller's
 * account may not create workloads in that workspace (SaFE answers 403, in
 * practice "not allowed to create workload, workspace: [<ws>]" for a user who
 * is not a member of it).
 */
export const SANDBOX_WORKSPACE_FORBIDDEN = "sandbox_workspace_forbidden";

export { SANDBOX_WORKSPACE_NOT_ALLOWED };

/**
 * What the user is told when the platform will not let their account start a
 * sandbox in `workspace`.
 *
 * Written for the person, not the operator: SaFE's answer carries the account's
 * internal user id and a platform error code, neither of which tells anyone what
 * to do, and both of which end up verbatim in a chat or a Teams message when the
 * raw body is passed through. The body is logged where it is received instead.
 * `cpu` says the workspace is the deployment's CPU sandbox workspace, which is
 * the one an assistant or Teams turn lands in without naming any.
 */
export function sandboxWorkspaceForbiddenText(workspace: string, cpu: boolean): string {
  const which = cpu ? "CPU sandbox workspace" : "sandbox workspace";
  const target = workspace ? `the ${workspace} workspace` : "the workspace sandboxes start in";
  return `You do not have a ${which} yet: your account may not start sandboxes in ${target}.`
    + ` Ask a SaFE administrator to add your account to ${target}, then try again.`
    + " Anything that does not need a sandbox still works.";
}

/** The give-up behind `err` when it is one of SANDBOX_UNAVAILABLE_REASONS, else null. */
export function sandboxUnavailableOf(err: unknown): SandboxProvisionTerminalError | null {
  const terminal = provisionTerminalOf(err);
  return terminal && SANDBOX_UNAVAILABLE_REASONS.has(terminal.reason) ? terminal : null;
}

/**
 * classifyWorkloadTerminalReason maps a SaFE workload detail payload (already
 * observed in a terminal phase) to a stable reason.
 *
 * Source preference: the terminal condition (conditions[].type = AdminFailed |
 * AdminStopped) message, NOT the top-level Status.Message. SaFE's top-level
 * message is written by the scheduler with the queue reason and never cleared,
 * so a workload that queued, then ran, then failed can still carry a stale
 * "In queue - insufficient resources" message; reading it would mislabel an
 * unrelated failure. We fall back to the top-level message only when no
 * terminal condition is present.
 *
 * We intentionally do NOT classify a resource shortage here: a resource-starved
 * workload stays Pending (polled indefinitely, never terminal), so a terminal
 * phase is never a "resource_unavailable" outcome. The only distinction worth
 * surfacing is the TTL timeout of a workload that did run (Stopped, message
 * "the workload has timed out"); everything else is a generic terminal failure.
 */
export function classifyWorkloadTerminalReason(info: Record<string, unknown>): string {
  if (typeof info.endReason === "string" && info.endReason) return e2bEndReasonCode(info.endReason, info);
  const conds = Array.isArray(info.conditions)
    ? (info.conditions as Record<string, unknown>[])
    : [];
  const terminalCond = conds.find((c) => {
    const t = String(c?.type ?? "").toLowerCase();
    return t === "adminfailed" || t === "adminstopped";
  });
  const text = (terminalCond
    ? String(terminalCond.message ?? "")
    : String(info.message ?? "")
  ).toLowerCase();
  if (/timed out|timeout/.test(text)) {
    return "sandbox_timed_out";
  }
  if (/oomkilled|container .*terminated|pod phase is failed|exitcode=/.test(text)) {
    return "sandbox_container_failed";
  }
  if (/pod phase is succeeded|envd exited 0/.test(text)) {
    return "sandbox_envd_exited";
  }
  return "sandbox_workload_terminal";
}

/** End reason of a running sandbox whose Workload finished. */
export const E2B_WORKLOAD_FINISHED = "workload_finished";

/** End reason of a running sandbox that ran until its deadline. */
export const E2B_EXPIRED = "expired";

/** The message SaFE stops a Workload with at its timeout, in lower case. */
const WORKLOAD_TIMED_OUT = "the workload has timed out";

/**
 * The provisioning code the `endPod` of an ended sandbox detail gives: a
 * failed pod or a non-zero container exit is sandbox_container_failed, a
 * succeeded pod or a zero exit is sandbox_envd_exited, and a pod that reports
 * neither is sandbox_workload_terminal. Null when the detail carries no pod.
 */
function e2bEndPodCode(detail: Record<string, unknown>): string | null {
  const pod = detail.endPod;
  if (!pod || typeof pod !== "object") return null;
  const { phase, exitCode } = pod as Record<string, unknown>;
  const podPhase = String(phase ?? "").toLowerCase();
  const code = typeof exitCode === "number" ? exitCode : null;
  if (podPhase === "failed" || (code !== null && code !== 0)) return "sandbox_container_failed";
  if (podPhase === "succeeded" || code === 0) return "sandbox_envd_exited";
  return "sandbox_workload_terminal";
}

/**
 * The provisioning code of an ended async sandbox, from the end reason the
 * sandbox control plane wrote (`<reason>` or `<reason>: <detail>`) and the
 * `endPod` of the sandbox detail it came in:
 *
 *   - `pending_timeout`                       -> sandbox_pending_timeout
 *   - `sandbox_refused`                       -> sandbox_rejected
 *   - `killed`, `reclaimed`, `missing`        -> sandbox_gone
 *   - `expired` (a running sandbox that ran until its deadline) ->
 *     sandbox_timed_out
 *   - `sandbox_create_failed`, `create_failed` -> the code of the `endPod`
 *   - `workload_finished` (a running sandbox whose Workload finished) ->
 *     sandbox_timed_out when the detail carries SaFE's timeout message, as a
 *     control plane that does not write `expired` reports a deadline, else the
 *     code of the `endPod`
 *
 * Any other reason is read as a failed create. A detail without an `endPod`
 * is read from the text of the end reason instead, where any mention of a
 * timeout in a `workload_finished` reason is a deadline.
 */
export function e2bEndReasonCode(endReason: string, detail: Record<string, unknown> = {}): string {
  const reason = endReason.split(":", 1)[0]!.trim();
  switch (reason) {
    case "pending_timeout":
      return "sandbox_pending_timeout";
    case "sandbox_refused":
      return "sandbox_rejected";
    case "killed":
    case "reclaimed":
    case "missing":
      return "sandbox_gone";
    case E2B_EXPIRED:
      return "sandbox_timed_out";
  }
  const text = endReason.toLowerCase();
  const podCode = e2bEndPodCode(detail);
  const timedOut = podCode ? text.includes(WORKLOAD_TIMED_OUT) : /timed out|timeout/.test(text);
  if (reason === E2B_WORKLOAD_FINISHED && timedOut) return "sandbox_timed_out";
  if (podCode) return podCode;
  if (/oomkilled|container .*terminated|pod phase is failed|exitcode=/.test(text)) return "sandbox_container_failed";
  if (/pod phase is succeeded|envd exited 0/.test(text)) return "sandbox_envd_exited";
  return "sandbox_workload_terminal";
}

/**
 * What the platform said about a workload that reached a terminal phase: the
 * terminal condition's message (AdminFailed / AdminStopped), the source
 * {@link classifyWorkloadTerminalReason} reads, falling back to the top-level
 * message only when there is no terminal condition. One line, bounded; empty
 * when it said nothing.
 */
export function workloadTerminalText(info: Record<string, unknown>): string {
  const conds = Array.isArray(info.conditions) ? (info.conditions as Array<Record<string, unknown> | null>) : [];
  const terminal = conds.find((c) => {
    const t = String(c?.type ?? "").toLowerCase();
    return t === "adminfailed" || t === "adminstopped";
  });
  if (!terminal) return oneLineText(info.message, PLATFORM_TEXT_LIMIT);
  const parts = [terminal.type, terminal.reason, terminal.message].map((v) => String(v ?? "").trim()).filter(Boolean);
  return oneLineText(parts.join(": "), PLATFORM_TEXT_LIMIT);
}

/**
 * What SaFE writes when the platform, not the container, ended a pod: the
 * DisruptionTarget condition it records on the pod ("DisruptionTarget:
 * <reason> ...", or "pod <name> was taken away by a disruption, ..." for a pod
 * that then reported success), and the pod-level reasons Kubernetes gives a pod
 * it killed from above the container (NodeLost, Evicted, Preempted, NodeShutdown).
 * The CamelCase tokens are matched as written, so ordinary prose does not match.
 */
const WORKLOAD_DISRUPTION = new RegExp([
  String.raw`\bDisruptionTarget\b`,
  "taken away by a disruption",
  String.raw`\b(?:NodeLost|Evicted|Preempted|NodeShutdown|PreemptionByScheduler|DeletionByTaintManager|DeletionByPodGC|TerminationByKubelet|EvictionByEvictionAPI)\b`,
].join("|"));

/**
 * The kubelet's words for evicting a pod over what the pod itself used: past its
 * own ephemeral-storage limit (the pod's, a container's, an emptyDir's), or the
 * pod picked because one of its containers used more than it requested when the
 * node ran short (the kubelet then says "Container c was using X, request is Y,
 * has larger consumption of memory"). Those come as Evicted /
 * TerminationByKubelet / EvictionByEvictionAPI too, and are the application's
 * doing. A node-pressure eviction that names no such container ("The node was
 * low on resource: memory." alone) is the node's, and stays a disruption.
 */
const RESOURCE_EVICTION = /exceeds? (?:the |its )?(?:total )?limit|exceeded its .{0,80}limit|has larger consumption of/i;

/**
 * Whether a terminal SaFE workload detail says the platform took its pod away
 * (its node lost, a preemption, a drain) rather than its container failing or
 * the pod being evicted for what it used itself (`RESOURCE_EVICTION`).
 *
 * Reads the terminal condition's message only, the one
 * {@link classifyWorkloadTerminalReason} reads (it carries the failed pods'
 * details): never the top-level message, which the scheduler writes and never
 * clears, so an old "Preempted" there would make a later failure of the
 * container look like a disruption. A sandbox the control plane ended as
 * `workload_finished` is read from its end reason, which carries the same
 * text. Neither is false.
 */
export function workloadDisrupted(info: Record<string, unknown>): boolean {
  const conds = Array.isArray(info.conditions) ? (info.conditions as Array<Record<string, unknown> | null>) : [];
  const terminal = conds.find((c) => {
    const t = String(c?.type ?? "").toLowerCase();
    return t === "adminfailed" || t === "adminstopped";
  });
  const endReason = typeof info.endReason === "string" ? info.endReason : "";
  const text = terminal
    ? String(terminal.message ?? "")
    : endReason.startsWith(`${E2B_WORKLOAD_FINISHED}:`) ? endReason : "";
  return WORKLOAD_DISRUPTION.test(text) && !RESOURCE_EVICTION.test(text);
}

/**
 * The sandbox this call targeted does not exist any more.
 *
 * Distinct from a transport failure on purpose. Keepalive tolerates several
 * consecutive errors before declaring a sandbox lost, which is right for a
 * dropped packet and wrong for a definite answer: an absent workload does not
 * come back, and spending five ticks to confirm it costs about five minutes
 * during which the run reads healthy.
 */
export class SandboxGoneError extends Error {
  readonly sandboxGone = true;
  constructor(message: string) {
    super(message);
    this.name = "SandboxGoneError";
  }
}

/** The backing workload reached a terminal phase after it had been usable. */
export class SandboxRuntimeTerminalError extends SandboxGoneError {
  readonly sandboxTerminal = true;
  readonly reason: string;
  /**
   * The platform took the pod away (`SandboxStatus.disrupted`, i.e.
   * {@link workloadDisrupted} on the workload the status was read from). False
   * when the container failed on its own, and for a terminal verdict that is not
   * read from a workload (a replaced instance).
   */
  readonly disrupted: boolean;

  constructor(reason: string, message: string, disrupted = false) {
    super(message);
    this.name = "SandboxRuntimeTerminalError";
    this.reason = reason;
    this.disrupted = disrupted;
  }
}

/**
 * The workload still exists, but the Router could not execute inside it.
 *
 * Keepalive must not turn this data-plane failure into evidence that the
 * workload itself is dead. In particular, a wrong Router path can return 404
 * for every healthy sandbox at once.
 */
export class SandboxExecRouteUnavailableError extends Error {
  readonly sandboxConfirmedRunning = true;
  constructor(message: string) {
    super(message);
    this.name = "SandboxExecRouteUnavailableError";
  }
}

/**
 * A DAG handle row kept moving under a conditional write, so the write never
 * landed and the row still says what it said before.
 *
 * Raised only where the writer LOST A RACE and would have won it given another
 * read: `releaseHandlesForWorkload` re-reads the row, checks that the handle
 * still names the workload it is freeing, and writes back conditional on the
 * revision it just read. A concurrent registration into the same DAG's row --
 * a sibling node of the same DAG taking a second handle -- bumps that revision
 * and the conditional write is refused. Five of those in a row exhausts
 * `REGISTER_CAS_ATTEMPTS` and nothing was released.
 *
 * It exists as a class, and not as one more phrase for `isRetryable` to match
 * on, because the ONLY reader that can tell this apart from a permanent failure
 * is the code that raised it. By the time the error reaches the task runner, a
 * lost race and an unreadable row are the same shape -- a string out of the same
 * function saying a name was not freed -- and the previous version of the throw
 * genuinely conflated them: one message covered both "attempts exhausted" and
 * "its row could not be read". A caller cannot recover a distinction the raiser
 * threw away. So the raiser keeps it, the way `replaceDagHandle` already does
 * by raising `dag-handles row ... is not a JSON object` separately from its own
 * attempts-exhausted throw.
 *
 * What it is NOT: a blanket "the handle layer failed, try again". An unbound
 * bucket, a row that does not parse and a transport error out of the store all
 * still leave this module as ordinary errors and are still judged on their own
 * terms. (A scan that overran its ceiling was on that list until it was
 * measured; it now raises `DagHandleScanTimeoutError` and is retried. See
 * below.) The line between them is not
 * a guess about how long anything takes -- no claim is made here about how
 * quickly contention clears, and none has been measured. It is about what the
 * next read can possibly return. A row that is not a JSON object returns the
 * same bytes to every reader until something rewrites it, so re-reading it is
 * asking a question whose answer is already fixed. A row that MOVED returns
 * whatever the writer that moved it left, and that writer is another task
 * finishing its own registration -- so the next read is a genuinely different
 * question, and the only way to ask it is to be delivered again.
 *
 * The policy that acts on it -- nak the delivery rather than fail the task --
 * lives in `isRetryable` (brain/src/infra/retry.ts), next to every other
 * condition that earns a redelivery. This class carries the nature; that
 * function carries the decision.
 */
export class DagHandleContendedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DagHandleContendedError";
  }
}

/**
 * A release that never got to look at the table: enumerating `DAG_HANDLES`
 * overran `RELEASE_SCAN_TIMEOUT_MS`.
 *
 * Separate from `DagHandleContendedError` because it is a different statement
 * -- that one is "the row moved", this one is "the store did not answer in
 * time" -- but it earns the same redelivery, and for the reason that class's
 * docstring gives for drawing the line where it does: what can the next read
 * possibly return. A scan that timed out returns nothing at all, and says
 * nothing about whether the next one will; the store was slow for ten seconds,
 * which is a statement about a moment rather than about the data. Measured on
 * the real bucket: with a 10.5s enumeration delay injected the release failed
 * at ~10,005ms and the task was acked; with the delay lifted the SAME release
 * completed in 2.89ms.
 *
 * That measurement is also why this is not left to the ordinary `Error` it used
 * to be. The previous round reasoned that a timeout was "the store failing" and
 * grouped it with an unparseable row -- but an unparseable row hands every
 * reader the same bytes until something rewrites it, and a slow store does not.
 * The busy bucket that makes a scan overrun is the same busy bucket that makes
 * a CAS race likely, so the one condition that most needs a second delivery was
 * the one being denied it.
 */
export class DagHandleScanTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DagHandleScanTimeoutError";
  }
}

/**
 * Refuse to create a sandbox in a workspace the deployment does not isolate
 * (SANDBOX_ALLOWED_NAMESPACES, see @claw/protocol sandbox-workspaces.ts).
 *
 * The API refuses a request naming such a workspace with 400; this is the
 * line behind it, for whatever reached a provider without passing that check
 * (a session pinned before the list was set, a namespace only a template
 * rendered). Called by each provider before it asks the platform for anything.
 */
export function assertSandboxWorkspaceAllowed(
  workspace: string,
  env: Record<string, string | undefined> = process.env,
  deploymentDefaults: readonly string[] = brainDefaultSandboxWorkspaces(),
): void {
  const listed = allowedSandboxWorkspaces(env);
  // The workspaces this Brain itself falls back to are on the list whatever
  // the environment spells: SANDBOX_NAMESPACE defaults to "default" when unset, and a request that names nothing lands
  // there; refusing it would refuse every unpinned sandbox.
  const allowed = listed === null ? null : new Set([...listed, ...deploymentDefaults.map((d) => d.trim()).filter((d) => d !== "")]);
  if (sandboxWorkspaceAllowed(workspace, allowed)) return;
  throw new SandboxProvisionTerminalError(
    SANDBOX_WORKSPACE_NOT_ALLOWED,
    sandboxWorkspaceNotAllowedText(workspace.trim(), allowed!),
  );
}

/** Where this Brain puts a sandbox that names no workspace. */
function brainDefaultSandboxWorkspaces(): string[] {
  return [SANDBOX_NAMESPACE, SANDBOX_CPU_NAMESPACE];
}
