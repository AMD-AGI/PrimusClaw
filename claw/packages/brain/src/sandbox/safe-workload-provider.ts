// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * SafeWorkloadProvider — sandbox backend over the SaFE Workload API.
 * Encapsulates workload create + two-phase-pending hook + poll-until-Running +
 * data-plane exec + stop.
 *
 * Extracted from the original inline ensureHands logic; behavior is intended to
 * be equivalent to the pre-refactor safe path. Two-phase KV pending + rollback
 * stay in the caller (ensureHands) via the `onProvisioned` callback so this
 * provider never touches NATS KV (avoids a circular import with index.ts).
 */

import pino from "pino";
import { redactSecrets } from "@claw/utils";
import {
  SAFE_API_URL,
  SANDBOX_DEFAULT_TIMEOUT_SECONDS,
  AGENT_SANDBOX_MAX_SESSION_SECONDS,
  SANDBOX_NAMESPACE,
  SANDBOX_CPU_NAMESPACE,
  SANDBOX_WORKLOAD_PRIORITY,
  SANDBOX_PENDING_TIMEOUT_MS,
  SANDBOX_START_TIMEOUT_MS,
  SANDBOX_UNSCHEDULABLE_TIMEOUT_MS,
  SANDBOX_MIN_RUN_SECONDS,
  AUTH_INTERNAL_TOKEN,
  E2B_HANDS_ENV_NAMES,
  E2B_HANDS_TEMPLATE,
  E2B_REVIEW_TEMPLATE,
} from "../config.js";
import {
  E2B_METADATA,
  e2bDetailAsWorkload,
  e2bKill,
  e2bLabelMetadata,
  e2bNodeLabels,
  e2bPendingTimeout,
  e2bPriority,
  e2bQuotaExceeded,
  e2bRequest,
  e2bSandboxUrl,
  e2bTimeoutCap,
  isE2bSandboxId,
  type E2bResponse,
} from "./e2b-client.js";
import {
  classifyWorkloadTerminalReason,
  workloadDisrupted,
  SANDBOX_WORKSPACE_FORBIDDEN,
  SANDBOX_QUOTA_EXCEEDED,
  SANDBOX_REJECTED,
  platformErrorText,
  sandboxQuotaText,
  sandboxRejectedText,
  SandboxExecRouteUnavailableError,
  SandboxProvisionTerminalError,
  sandboxWorkspaceForbiddenText,
  SandboxGoneError,
  SandboxRuntimeTerminalError,
  SandboxStopUnavailable,
  assertSandboxWorkspaceAllowed,
  oneLineText,
} from "./errors.js";
import { resourcesMapToWorkloadArray } from "./params.js";
import { EXEC_TRANSPORT_SLACK_MS, parseExecTimeoutMs } from "./provider.js";
import { fetchThroughRouters, rememberRouterCredential, safeHandsBaseUrl, sandboxRouterBases } from "./sandbox-router.js";
import { waitForWorkloadReady, type WorkloadWaitDeps, type WorkloadWaitOptions } from "./workload-wait.js";
import { describeWaiting } from "./workload-stall.js";
import type {
  SandboxProvider,
  SandboxCreateParams,
  SandboxInstance,
  SandboxStatus,
  SandboxExecResult,
  SandboxExecOptions,
} from "./provider.js";

const logger = pino({ name: "safe-workload-provider" });
const HANDS_MCP_PORT = "9100";

/** The run deadline gets an hour of room to be stopped in; a ceiling does not. */
export const SHUTDOWN_BUFFER_SECONDS = 3600;

/**
 * How long SaFE lets this workload run, in seconds.
 *
 * SaFE measures `timeout` from `Status.StartTime` and explicitly does not count
 * queue time. So this is a cap on running, not on existing, and a workload that
 * sat in the queue for an hour gets that hour on top.
 *
 * A ceiling caps, it does not merely default. An explicit run deadline is still
 * honoured, and still gets the shutdown buffer -- that hour is the room the
 * platform needs to stop a run cleanly at its deadline -- but the result is
 * clamped: a caller asking for longer than the deployment allows gets the
 * deployment's answer, which is what a maximum means. Without the clamp the
 * setting was a default wearing a ceiling's name, and any caller naming a
 * timeout walked straight past it.
 *
 * SaFE's Workload has no idle timeout: `timeout` runs whether or not anyone is
 * using it, and `ttlSecondsAfterFinished` is cleanup after the workload ends.
 *
 * Takes the ceiling as an argument rather than reading the module constant, so
 * every branch is reachable in one process: the constant is resolved at import.
 */
export function workloadTimeoutSeconds(
  timeoutSec: number | undefined,
  ceilingSec: number | null,
): number {
  if (timeoutSec === undefined) return ceilingSec ?? SANDBOX_DEFAULT_TIMEOUT_SECONDS;
  const wanted = timeoutSec + SHUTDOWN_BUFFER_SECONDS;
  return ceilingSec === null ? wanted : Math.min(wanted, ceilingSec);
}

/**
 * How long the sandbox a run opens may wait for capacity, in ms: queued, a node
 * being added for it, or an autoscaler that says capacity can come (an account at
 * the scheduler's per-user limit, a node being given back). 0 means no ceiling.
 *
 * The deployment's ceiling (`pendingTimeoutMs`, SANDBOX_PENDING_TIMEOUT_SECONDS),
 * bounded by what the request's own timeout leaves the run: a request that names
 * `timeoutSec` waits at most that timeout less `minRunSec`
 * (SANDBOX_MIN_RUN_SECONDS), and a timeout shorter than twice `minRunSec` keeps
 * half of itself for the run. So a request for 25200s on the defaults (3h, 1h)
 * waits up to 3h, and one for 1800s up to 15 minutes. A request with no timeout
 * gets the deployment's ceiling.
 *
 * Why the request bounds it: SaFE starts a sandbox's lifetime when it admits the
 * workload, so a wait after admission is spent out of the run's own time, and the
 * caller that set the timeout stops waiting for the run once it has passed.
 * Never the unschedulable limit (5 minutes): that is for a pod that waiting does
 * not help.
 *
 * Arguments rather than the module constants, so every branch is reachable in one
 * process.
 */
export function capacityWaitTimeoutMs(
  timeoutSec: number | undefined,
  pendingTimeoutMs: number,
  minRunSec: number,
): number {
  if (timeoutSec === undefined || !Number.isFinite(timeoutSec) || timeoutSec <= 0) return pendingTimeoutMs;
  const kept = Math.min(Math.max(0, minRunSec), Math.floor(timeoutSec / 2));
  const fromRequestMs = Math.max(1, timeoutSec - kept) * 1000;
  return pendingTimeoutMs > 0 ? Math.min(pendingTimeoutMs, fromRequestMs) : fromRequestMs;
}

/**
 * Whether a non-2xx answer to a workload create is the platform refusing the
 * request (terminal: the same request is refused again) rather than a failure a
 * later try can get past. Every 4xx but those that mean "later" (408 timeout,
 * 425 too early, 429 rate limited) and 403, which has its own ending
 * (SANDBOX_WORKSPACE_FORBIDDEN). A 5xx is the platform failing, not refusing.
 */
export function createRefused(status: number): boolean {
  return status >= 400 && status < 500 && status !== 403 && status !== 408 && status !== 425 && status !== 429;
}

/**
 * The values a workload create sent that may be credentials, for masking what the
 * platform says back: the platform key and every env value. `redactSecrets` skips
 * the short ones, so a flag or a path does not blank out the platform's text.
 *
 * Each value in every spelling the platform's answer may carry it in, longest
 * first so a whole value is masked before any piece of it: as sent; escaped as a
 * JSON string carries it (a PEM key's line breaks become `\n`); folded onto one
 * line (`oneLineText`); and, for a multi-line value, each of its lines, since an
 * answer that quotes part of the value quotes it a line at a time. Every JSON
 * spelling also comes as Go's `json.Marshal` writes it (the platform is a Go
 * service): `&`, `<`, `>`, U+2028 and U+2029 as `\u` escapes, so a URL's `&sig=`
 * is matched in the body the platform actually sends.
 */
export function requestSecrets(apiKey: string, env: Record<string, unknown> | undefined): string[] {
  const values = apiKey ? [apiKey] : [];
  for (const value of Object.values(env ?? {})) {
    if (typeof value === "string" && value) values.push(value);
  }
  const forms = new Set<string>();
  const addJson = (text: string) => {
    const json = JSON.stringify(text).slice(1, -1);
    forms.add(json);
    forms.add(goJsonEscaped(json));
  };
  for (const value of values) {
    forms.add(value);
    addJson(value);
    forms.add(oneLineText(value, Number.MAX_SAFE_INTEGER));
    if (/[\r\n]/.test(value)) {
      for (const line of value.split(/\r?\n|\r/)) {
        const piece = line.trim();
        forms.add(piece);
        addJson(piece);
      }
    }
  }
  return [...forms].filter((form) => form.length > 0).sort((a, b) => b.length - a.length);
}

/** A JSON string's body as Go's `json.Marshal` writes it: HTML-safe, and with U+2028/U+2029 escaped. */
function goJsonEscaped(json: string): string {
  return json.replace(/[&<>\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The longest answer to a refused create that is read; it is masked whole, then cut for display. */
const CREATE_ERROR_BODY_LIMIT = 1 << 20;

/**
 * The `POST /sandboxes` body of a Hands sandbox: the template, the request's
 * image and resources as overrides, the env names the template accepts, and
 * metadata for async create, workspace, priority, labels, placement and the
 * pending timeout.
 */
export function e2bCreateBody(
  params: SandboxCreateParams,
  namespace: string,
  templateID: string,
  timeoutSec: number,
  capacityWaitMs: number,
): Record<string, unknown> {
  const entry = (params.resourcesArray ?? resourcesMapToWorkloadArray(params.resources))[0] ?? {};
  const resources: Record<string, string> = {};
  for (const key of ["cpu", "memory", "gpu", "ephemeralStorage", "ephemeralStorageLimit"] as const) {
    const value = entry[key];
    if (value !== undefined && String(value).trim()) resources[key] = String(value).trim();
  }
  const envVars: Record<string, string> = {};
  for (const [name, value] of Object.entries(params.env ?? {})) {
    if (E2B_HANDS_ENV_NAMES.has(name)) envVars[name] = value;
  }
  const metadata: Record<string, string> = {
    ...e2bLabelMetadata(params.labels),
    [E2B_METADATA.async]: "true",
    [E2B_METADATA.workspace]: namespace,
    [E2B_METADATA.priority]: e2bPriority(SANDBOX_WORKLOAD_PRIORITY),
    [E2B_METADATA.pendingTimeout]: e2bPendingTimeout(
      capacityWaitMs > 0 && SANDBOX_START_TIMEOUT_MS > 0 ? capacityWaitMs + SANDBOX_START_TIMEOUT_MS : 0,
    ),
  };
  const nodeLabels = e2bNodeLabels(params.nodeLabels);
  if (nodeLabels) metadata[E2B_METADATA.nodeLabels] = nodeLabels;
  return {
    templateID,
    timeout: timeoutSec,
    image: params.image.trim(),
    ...(Object.keys(resources).length ? { resources } : {}),
    envVars,
    metadata,
  };
}

export class SafeWorkloadProvider implements SandboxProvider {
  readonly kind = "safe-workload" as const;

  async create(params: SandboxCreateParams): Promise<SandboxInstance> {
    const ns = params.namespace || SANDBOX_NAMESPACE;
    // Before the platform is asked for anything: a workspace the deployment does
    // not isolate is refused by name (SANDBOX_ALLOWED_NAMESPACES).
    assertSandboxWorkspaceAllowed(ns);
    const apiKey = params.platformKey ?? "";

    let timeout = workloadTimeoutSeconds(params.timeoutSec, AGENT_SANDBOX_MAX_SESSION_SECONDS);
    const capacityWaitMs = capacityWaitTimeoutMs(params.timeoutSec, SANDBOX_PENDING_TIMEOUT_MS, SANDBOX_MIN_RUN_SECONDS);

    // A sandbox without workspace storage (a requested review) runs from its own template.
    const templateID = params.useWorkspaceStorage === false ? E2B_REVIEW_TEMPLATE : E2B_HANDS_TEMPLATE;
    if (!templateID) {
      throw new SandboxProvisionTerminalError(
        SANDBOX_REJECTED,
        "sandbox not created: E2B_REVIEW_TEMPLATE is not set, so a sandbox without workspace storage cannot be created",
      );
    }
    const workloadBody = e2bCreateBody(params, ns, templateID, timeout, capacityWaitMs);

    if (params.timeoutSec !== undefined && timeout !== params.timeoutSec + SHUTDOWN_BUFFER_SECONDS) {
      // The deployment's ceiling cut the padded deadline: say so where it happens,
      // since nothing the caller reads shows the number that was sent.
      logger.warn(
        { requestedSec: params.timeoutSec, sentSec: timeout, ceilingSec: AGENT_SANDBOX_MAX_SESSION_SECONDS },
        "safe-workload.timeout_capped",
      );
    }

    const send = (): Promise<E2bResponse> => e2bRequest("/sandboxes", { method: "POST", apiKey, body: workloadBody }).catch((err: unknown) => {
      // Named for the classifier (`classifySandboxFailure`): a create that never
      // reached the platform is a create that failed, and is retried as one.
      throw new Error(`Create Hands failed: platform unreachable: ${String((err as Error)?.message ?? err).slice(0, 200)}`, { cause: err });
    });
    let resp = await send();
    const cap = e2bTimeoutCap(resp);
    if (cap !== undefined && cap < timeout) {
      // The caller's lifetime cap is below the timeout: the sandbox runs at the cap.
      logger.warn({ requestedSec: params.timeoutSec, sentSec: timeout, capSec: cap }, "safe-workload.timeout_clamped_to_quota");
      timeout = cap;
      workloadBody.timeout = cap;
      resp = await send();
    }
    if (resp.status !== 201 && resp.status !== 202) {
      // Masked before it goes anywhere: the body is echoed into the run's failure,
      // which the caller, the session's events and a notification all carry.
      const rawBody = resp.text.slice(0, CREATE_ERROR_BODY_LIMIT);
      // Everything this request carried that may be a credential: the platform key
      // and every value the sandbox's env was given (a caller's own credential sits
      // there under any name). A platform that echoes the request back -- into this
      // body, and so into the logs below and the run's failure -- has them masked.
      // Masked whole and before the text is folded or cut, never after: a cut
      // through a credential leaves a prefix no later mask matches, and a
      // multi-line one folded onto a line no longer matches the value sent.
      const sent = requestSecrets(apiKey, params.env);
      const mask = (text: string): string => redactSecrets(text, sent).text;
      const errBody = oneLineText(mask(rawBody), 300);
      if (resp.status === 403 && (resp.body.reason === "user_not_in_workspace" || resp.body.code === "user_not_in_workspace")) {
        // The account may not create workloads here. Retrying cannot change
        // that, and the body names the user id and an internal error code,
        // so the body stays in this log and the user is told what to do.
        logger.warn({ status: resp.status, workspace: ns, body: errBody }, "safe-workload.create_forbidden");
        throw new SandboxProvisionTerminalError(
          SANDBOX_WORKSPACE_FORBIDDEN,
          sandboxWorkspaceForbiddenText(ns, !!SANDBOX_CPU_NAMESPACE && ns === SANDBOX_CPU_NAMESPACE.trim()),
        );
      }
      if (e2bQuotaExceeded(resp)) {
        // The caller's quota is used up until one of their sandboxes ends: a
        // redelivery is refused the same way.
        const message = sandboxQuotaText(platformErrorText(rawBody, mask));
        logger.warn({ status: resp.status, workspace: ns, body: errBody }, "safe-workload.quota_exceeded");
        await params.onEvent?.({
          type: "sandboxStatus", event: "phase", phase: "Rejected", status: "failed", reason: SANDBOX_QUOTA_EXCEEDED, message,
        }).catch(() => {});
        throw new SandboxProvisionTerminalError(SANDBOX_QUOTA_EXCEEDED, message);
      }
      if (createRefused(resp.status) || resp.status === 403) {
        // The platform refused this request -- an admission webhook (SaFE's QoS
        // ceiling on `timeout`), a validation error. Nothing was created and the
        // same request is refused again, so this is terminal for the run and is
        // reported with the platform's own words.
        const platformText = platformErrorText(rawBody, mask);
        const message = sandboxRejectedText(resp.status, platformText, {
          requestedSec: params.timeoutSec, sentSec: timeout, bufferSec: SHUTDOWN_BUFFER_SECONDS,
        });
        logger.warn({ status: resp.status, workspace: ns, body: errBody, timeout }, "safe-workload.create_rejected");
        await params.onEvent?.({
          type: "sandboxStatus", event: "phase", phase: "Rejected", status: "failed", reason: SANDBOX_REJECTED, message,
        }).catch(() => {});
        throw new SandboxProvisionTerminalError(SANDBOX_REJECTED, message);
      }
      throw new Error(`Create Hands failed: HTTP ${resp.status} ${errBody}`);
    }
    const workloadId = typeof resp.body.sandboxID === "string" ? resp.body.sandboxID : "";
    if (!workloadId) throw new Error(`Create Hands failed: no sandboxID returned: ${resp.text.slice(0, 300)}`);
    logger.info({ workloadId, templateID, capacityWaitSec: Math.round(capacityWaitMs / 1000) }, "safe-workload.created");

    // Two-phase pending hook: caller records a pending KV entry (+ rollback on
    // failure) before we start polling. If it throws, the workload create is
    // rolled back by the caller and we propagate.
    if (params.onProvisioned) await params.onProvisioned(workloadId);

    // Wait for the workload to become Running. A readable Pending (HTTP 2xx
    // carrying a phase) is a healthy queued state, waited on indefinitely and
    // bounded only by the queue ceiling. The ways the wait ends terminally are
    // documented on waitForWorkloadReady, beside the code that enforces them,
    // rather than listed again here.
    await pollWorkloadUntilRunning(workloadId, apiKey, params.onEvent, undefined, "hands", {
      signal: params.signal,
      reclaimOnAbort: params.reclaimOnAbort,
      // The sandbox a run opens gives up early on an admitted workload that no
      // node will run; see SANDBOX_UNSCHEDULABLE_TIMEOUT_MS.
      unschedulableTimeoutMs: SANDBOX_UNSCHEDULABLE_TIMEOUT_MS,
      // A node being added for it, or capacity the autoscaler says can come, is a
      // wait for capacity: the queue's ceiling, not the start one (see
      // scaleUpTimeoutMs), and both are bounded by what the request's own timeout
      // leaves the run (see capacityWaitTimeoutMs). The control plane ends the
      // sandbox at the queue and start ceilings combined.
      scaleUpTimeoutMs: capacityWaitMs,
      pendingTimeoutMs: capacityWaitMs,
      detailUrl: e2bSandboxUrl(workloadId),
      readDetail: e2bDetailAsWorkload,
      // For a cancelled run, which the failure path does not reap, and for an
      // unschedulable one, which has nothing to wait for or learn from: no pod
      // ever ran, so the platform has no account of it that the failure path
      // would be reading, and a lazily opened sandbox (the default for a chat
      // turn) never reaches a failure path that would reap it at all. Every
      // other ending keeps its existing handling: the failure path reaps the
      // PENDING workload after it has read the platform's account of it
      // (sandbox_start_timeout included), and the reaper covers the rest.
      onGiveUp: async ({ reason }) => {
        if (reason !== "sandbox_wait_interrupted" && reason !== "sandbox_unschedulable") return;
        await this.stop({
          provider: "safe-workload", id: workloadId, sandboxName: workloadId,
          namespace: ns, handsBaseUrl: "", platformKey: apiKey,
        });
      },
    });

    const handsBaseUrl = safeHandsBaseUrl(ns, workloadId, HANDS_MCP_PORT);
    rememberRouterCredential(handsBaseUrl, apiKey);
    return {
      provider: "safe-workload",
      id: workloadId,
      sandboxName: workloadId,
      namespace: ns,
      handsBaseUrl,
      platformKey: apiKey,
    };
  }

  async get(inst: SandboxInstance, signal?: AbortSignal): Promise<SandboxStatus> {
    try {
      const r = await fetch(`${SAFE_API_URL}/api/v1/workloads/${inst.id}`, {
        headers: { Authorization: `Bearer ${inst.platformKey ?? ""}` },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
      });
      if (r.status === 404 || r.status === 410) {
        return { running: false, healthy: false, state: "absent" };
      }
      if (!r.ok) return { running: false, healthy: false, state: "unknown" };
      const info = (await r.json()) as Record<string, unknown>;
      const phase = String(info.phase ?? "").toLowerCase();
      if (phase === "running") return { running: true, healthy: true, state: "running" };
      if (["failed", "stopped", "succeeded", "completed", "cancelled", "terminated"].includes(phase)) {
        return {
          running: false,
          healthy: false,
          state: "terminal",
          reason: classifyWorkloadTerminalReason(info),
          ...(workloadDisrupted(info) ? { disrupted: true } : {}),
        };
      }
      return { running: false, healthy: false, state: "unknown" };
    } catch {
      return { running: false, healthy: false, state: "unknown" };
    }
  }

  async exec(
    inst: SandboxInstance,
    command: string,
    timeout: string,
    signal?: AbortSignal,
    opts?: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    const ns = inst.namespace?.trim() || SANDBOX_NAMESPACE;
    const routers = sandboxRouterBases();
    const path = `/v1/namespaces/${ns}/code-interpreters/${inst.id}/invocations/api/execute`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-session-id": inst.id,
      Authorization: `Bearer ${inst.platformKey ?? ""}`,
    };
    const internalToken = AUTH_INTERNAL_TOKEN.trim();
    if (internalToken) headers["X-Internal-Token"] = internalToken;

    const init: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify({
        command: ["sh", "-c", command],
        timeout,
        ...(opts?.untracked ? { untracked: true } : {}),
        ...(opts?.hands ? { hands: true } : {}),
        ...(opts?.env && Object.keys(opts.env).length ? { env: opts.env } : {}),
      }),
      // `timeout` is only the command's deadline inside the container; it says
      // nothing about a Router that accepts the connection and then goes quiet.
      // Without a cap here that fetch inherits undici's 5-minute header
      // timeout, and every caller awaiting an exec waits it out -- including
      // the container probe, which runs on the tool-batch path precisely when
      // the control plane is least likely to answer.
      signal: signal
        ? AbortSignal.any([
          signal,
          AbortSignal.timeout(parseExecTimeoutMs(timeout) + EXEC_TRANSPORT_SLACK_MS),
        ])
        : AbortSignal.timeout(parseExecTimeoutMs(timeout) + EXEC_TRANSPORT_SLACK_MS),
    };
    // With no Router configured this is the SaFE public ingress, one address,
    // exactly as before.
    const resp = routers.length > 0
      ? await fetchThroughRouters(routers, path, init, fetch)
      : await fetch(`${SAFE_API_URL}/sandbox${path}`, init);
    if (!resp.ok) {
      const errBody = await resp.text();
      const msg = `sandboxExec failed: HTTP ${resp.status} ${errBody.slice(0, 300)}`;
      if (resp.status === 404 || resp.status === 410) {
        const status = await this.get(inst, signal);
        if (status.state === "terminal") {
          throw new SandboxRuntimeTerminalError(
            status.reason ?? "sandbox_workload_terminal",
            `sandbox workload entered terminal phase: ${msg}`,
          );
        }
        if (status.state === "absent") {
          throw new SandboxGoneError(msg);
        }
        if (status.state === "running") {
          throw new SandboxExecRouteUnavailableError(msg);
        }
      }
      throw new Error(msg);
    }
    const result = (await resp.json()) as Record<string, unknown>;
    return {
      exitCode: (result.exit_code as number) ?? (result.exitCode as number) ?? -1,
      stdout: String(result.stdout || ""),
      stderr: String(result.stderr || ""),
    };
  }

  async stop(inst: SandboxInstance): Promise<void> {
    if (!inst.id || !inst.platformKey || !SAFE_API_URL) {
      if (inst.id) logger.warn({ workloadId: inst.id }, "safe-workload.stop_skipped_no_key");
      // Unavailable, not failed: nothing here becomes true on a retry. See
      // SandboxStopUnavailable for why teardown must not refuse forever on it.
      throw new SandboxStopUnavailable(
        "safe-workload stop requires workload id, platform key, and API URL",
      );
    }
    if (isE2bSandboxId(inst.id)) {
      // Kill through the control plane, which also gives back the sandbox's quota.
      const status = await e2bKill(inst.id, inst.platformKey).catch((e: unknown) => {
        logger.warn({ err: String(e), workloadId: inst.id }, "safe-workload.stop_failed");
        throw e;
      });
      if ([200, 202, 204, 404].includes(status)) {
        logger.info({ workloadId: inst.id, status }, "safe-workload.stopped");
        return;
      }
      logger.warn({ workloadId: inst.id, status }, "safe-workload.stop_unexpected");
      throw new Error(`safe-workload stop failed: HTTP ${status}`);
    }
    try {
      const resp = await fetch(`${SAFE_API_URL}/api/v1/workloads/${inst.id}/stop`, {
        method: "POST",
        headers: { Authorization: `Bearer ${inst.platformKey}` },
        signal: AbortSignal.timeout(30_000),
      });
      if ([200, 202, 204, 404].includes(resp.status)) {
        logger.info({ workloadId: inst.id, status: resp.status }, "safe-workload.stopped");
      } else {
        const body = await resp.text().catch(() => "");
        logger.warn({ workloadId: inst.id, status: resp.status, body: body.slice(0, 300) }, "safe-workload.stop_unexpected");
        throw new Error(`safe-workload stop failed: HTTP ${resp.status}`);
      }
    } catch (e) {
      logger.warn({ err: String(e), workloadId: inst.id }, "safe-workload.stop_failed");
      throw e;
    }
  }

}

/** Injectable dependencies for pollWorkloadUntilRunning, defaulted to the real
 *  runtime. Exposed so the poll loop's reset rules and deadline are unit-tested
 *  with a scripted fetch sequence and a controllable clock (no real waiting). */
export type PollDeps = WorkloadWaitDeps;

/** Wait for a sandbox workload to reach Running.
 *
 *  The rules live in waitForWorkloadReady, shared with the multi-node provider so
 *  the two cannot drift again; this only says what ready means for a sandbox
 *  (the phase, and nothing beyond it) and translates the loop's states into the
 *  event shape this path's consumers already parse.
 *
 *  Unless the caller passes `onGiveUp`, nothing is done to the workload when the
 *  wait is given up: a sandbox that never came up is left to the reaper, which is
 *  where its lifecycle already lived. `signal` is the run's cancel: aborting it
 *  ends the wait with `sandbox_wait_interrupted`. */
export async function pollWorkloadUntilRunning(
  workloadId: string,
  apiKey: string,
  onEvent?: (evt: Record<string, unknown>) => Promise<void>,
  deps?: PollDeps,
  /** Event-name prefix of the wait's logs (`<prefix>.poll_error`); `hands` unless another owner says so. */
  logPrefix = "hands",
  /** The run's cancel signal, and what to do with the workload when the wait is given up. */
  wait?: Pick<WorkloadWaitOptions, "signal" | "onGiveUp" | "reclaimOnAbort" | "unschedulableTimeoutMs" | "scaleUpTimeoutMs" | "pendingTimeoutMs" | "detailUrl" | "readDetail">,
): Promise<void> {
  await onEvent?.({ type: "sandboxStatus", event: "phase", phase: "Creating", status: "creating", log: "" });

  await waitForWorkloadReady({
    workloadId,
    apiKey,
    logPrefix,
    isReady: (detail) => String(detail.phase ?? "").toLowerCase() === "running",
    onReady: async ({ queuePosition }) => {
      await onEvent?.({ type: "sandboxStatus", event: "phase", phase: "Running", status: "running", queuePosition });
    },
    onTerminal: async ({ phase, status, reason, message }) => {
      await onEvent?.({
        type: "sandboxStatus", event: "phase", phase, status, reason,
        ...(message ? { message } : {}),
      });
    },
    onProgress: async ({ phase, queuePosition, waiting }) => {
      await onEvent?.({
        type: "sandboxStatus",
        event: "phase",
        phase: phase || "Pending",
        status: "pending",
        queuePosition,
        // The platform's own account of why, when it gave one, so what the user
        // reads says what the sandbox is waiting for and not only that it waits.
        // `waiting` and `waitReason` are additive: a consumer that reads only
        // `log` gets the sentence, one that reads fields gets the parts.
        log: waiting ? describeWaiting(waiting, queuePosition) : `Waiting in queue (position ${queuePosition})`,
        ...(waiting ? { waiting: waiting.kind, waitReason: waiting.reason } : {}),
      });
    },
    signal: wait?.signal,
    reclaimOnAbort: wait?.reclaimOnAbort,
    onGiveUp: wait?.onGiveUp,
    unschedulableTimeoutMs: wait?.unschedulableTimeoutMs,
    scaleUpTimeoutMs: wait?.scaleUpTimeoutMs,
    pendingTimeoutMs: wait?.pendingTimeoutMs,
    detailUrl: wait?.detailUrl,
    readDetail: wait?.readDetail,
    deps,
  });
}

export const __test__ = { pollWorkloadUntilRunning };
