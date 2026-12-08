// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Multi-node provider over the sandbox E2B control plane: the cluster is one
 * sandbox created from a cluster template (see e2b-body.ts) with the requesting
 * user's key. The control plane charges its GPUs, generates the SSH key the
 * GPU pods trust, and reports each role's pods once every role is up.
 *
 * The message id is the create's idempotency key, so a redelivery replays the
 * same cluster instead of creating a second one. The cluster sandbox carries
 * the session and message ids as labels, which is how teardown lists it; deletes
 * go through the control plane so the quota is given back.
 */

import pino from "pino";
import type { ExecuteRequest } from "@claw/protocol";
import {
  E2B_CLUSTER_TEMPLATES,
  MULTI_NODE_DEFAULT_TIMEOUT_SECONDS,
  MULTI_NODE_START_TIMEOUT_MS,
  SANDBOX_PENDING_TIMEOUT_MS,
} from "../../config.js";
import { normalizeWorkloadTimeout, resolveSandboxImageFromRequest } from "../ensure-hands.js";
import {
  SANDBOX_QUOTA_EXCEEDED, SandboxFailure, SandboxProvisionTerminalError, assertSandboxWorkspaceAllowed, sandboxQuotaText,
} from "../errors.js";
import { COMPONENT_LABEL, placementNodeLabels } from "../create-sandbox.js";
import { gpuWorkspaceFor } from "../workspace-select.js";
import { waitForWorkloadReady, type WorkloadWaitDeps } from "../workload-wait.js";
import {
  E2B_METADATA, e2bBaseUrl, e2bDetailAsWorkload, e2bErrorText, e2bKill, e2bLabelOf, e2bListByLabels, e2bQuotaExceeded,
  e2bRequest, e2bSandboxUrl, e2bTimeoutCap, type E2bListedSandbox,
} from "../e2b-client.js";
import { assertMultiNodeModel, ephemeralGiPerNode, resolveTopology, type MultiNodePromptSpec } from "./prompt-flags.js";
import {
  BACKEND_LABEL, MESSAGE_ID_LABEL, PD_ENGINE_DECODE_PORT, PD_ENGINE_PREFILL_PORT, SANDBOX_SSH_KEY_PATH, SESSION_LABEL,
  mnStatus, multiNodeFailurePhase,
} from "./cluster-common.js";
import { buildClusterCreateBody, clusterTemplateKey } from "./e2b-body.js";
import type {
  MultiNodeContext,
  MultiNodeEnsureOptions,
  MultiNodeEventSink,
  MultiNodeProvider,
  SessionDestroyResult,
} from "./types.js";

const logger = pino({ name: "multi-node-e2b" });

/** Shutdown buffer added to an explicit timeout, as the SaFE path did. */
const SHUTDOWN_BUFFER_SECONDS = 3600;

/** Idempotency keys tried per message: the message id, then `<id>.1` ... once a key is spent. */
const MAX_IDEMPOTENCY_ATTEMPTS = 5;

/** One live pod of a cluster role, as the control plane reports it. */
export interface ClusterPod {
  name: string;
  ip: string;
  node?: string;
  index: number;
  sshPort?: number;
}

/** The `cluster` of a running cluster sandbox detail. */
export interface ClusterInfo {
  kind: string;
  serviceURL?: string;
  sshUser?: string;
  roles: Record<string, ClusterPod[]>;
}

/** A cluster sandbox the create returned. */
interface CreatedCluster {
  sandboxId: string;
  sshPrivateKey?: string;
}

/** The `cluster` object of a sandbox detail, or undefined when it carries none. */
export function clusterInfoOf(detail: Record<string, unknown>): ClusterInfo | undefined {
  const raw = detail.cluster;
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  const roles: Record<string, ClusterPod[]> = {};
  if (c.roles && typeof c.roles === "object") {
    for (const [name, pods] of Object.entries(c.roles as Record<string, unknown>)) {
      roles[name] = Array.isArray(pods)
        ? pods.filter((p): p is ClusterPod => !!p && typeof p === "object" && typeof (p as ClusterPod).ip === "string")
        : [];
    }
  }
  return {
    kind: String(c.kind ?? ""),
    serviceURL: typeof c.serviceURL === "string" ? c.serviceURL : undefined,
    sshUser: typeof c.sshUser === "string" ? c.sshUser : undefined,
    roles,
  };
}

/**
 * Host serving the Ray control plane: KubeRay's `<rayCluster>-head-svc`, the
 * cluster name read off the head pod name (`<rayCluster>-head-<hash>`), else
 * the head pod IP.
 */
function rayHeadHost(info: ClusterInfo, namespace: string): string | undefined {
  const head = info.roles.head?.[0];
  if (!head) return undefined;
  const m = /^(.+)-head-[^-]+$/.exec(head.name);
  return m ? `${m[1]}-head-svc.${namespace}.svc.cluster.local` : head.ip;
}

/** The sandbox context of a running cluster. */
export function contextFromCluster(
  sandboxId: string,
  namespace: string,
  spec: MultiNodePromptSpec,
  info: ClusterInfo,
  sshPrivateKey: string | undefined,
): MultiNodeContext {
  const ips = (role: string): string[] => (info.roles[role] ?? []).map((p) => p.ip);
  const ports = (role: string): number[] => (info.roles[role] ?? []).map((p) => p.sshPort ?? 0);
  const base: MultiNodeContext = {
    backend: spec.backend,
    provider: "safe",
    name: sandboxId,
    namespace,
    nodeCount: spec.nodes,
    gpusPerNode: spec.gpusPerNode,
    serviceUrl: info.serviceURL ?? "",
  };
  if (spec.backend === "rayjob") return { ...base, headHost: rayHeadHost(info, namespace) };
  const gpuRole = spec.backend === "infera" && spec.pdMode !== "disaggregated" ? "worker" : "prefill";
  const ssh = sshPrivateKey
    ? { sshPrivateKey, sshKeyPath: SANDBOX_SSH_KEY_PATH, sshPortBase: info.roles[gpuRole]?.[0]?.sshPort }
    : {};
  const pdLaunch = {
    model: spec.model,
    kvTransferBackend: spec.kvTransferBackend,
    prefillTp: spec.pdPrefillTp,
    decodeTp: spec.pdDecodeTp,
    serverArgs: spec.serverArgs,
    prefillExtraArgs: spec.pdPrefillExtraArgs,
    decodeExtraArgs: spec.pdDecodeExtraArgs,
  };
  if (spec.backend === "atomesh" || spec.backend === "sglangrouter") {
    return {
      ...base,
      ...ssh,
      prefillUrl: `http://${sandboxId}-prefill.${namespace}.svc.cluster.local:${PD_ENGINE_PREFILL_PORT}`,
      decodeUrl: `http://${sandboxId}-decode.${namespace}.svc.cluster.local:${PD_ENGINE_DECODE_PORT}`,
      sshPorts: { router: ports("router"), prefill: ports("prefill"), decode: ports("decode") },
      routerIps: ips("router"),
      prefillIps: ips("prefill"),
      decodeIps: ips("decode"),
      pdLaunch,
    };
  }
  return {
    ...base,
    ...ssh,
    sshPorts: { router: ports("frontend"), prefill: ports("prefill"), decode: ports("decode"), worker: ports("worker") },
    routerIps: ips("frontend"),
    prefillIps: ips("prefill"),
    decodeIps: ips("decode"),
    workerIps: ips("worker"),
    pdLaunch: { ...pdLaunch, framework: spec.framework, mode: spec.pdMode },
  };
}

/** Delete answers that mean the sandbox is gone or going: 404 is already gone. */
const DELETED_STATUSES = [200, 202, 204, 404];

/** Whether a listed sandbox is a cluster: only clusters carry the backend label. */
function isCluster(sb: E2bListedSandbox): boolean {
  return e2bLabelOf(sb.metadata, BACKEND_LABEL) !== undefined;
}

/** Kill one sandbox; returns whether the control plane took the removal on. */
async function deleteSandbox(sessionId: string, sandboxId: string, apiKey: string, logEvent: string): Promise<boolean> {
  const status = await e2bKill(sandboxId, apiKey).catch(() => 0);
  if (DELETED_STATUSES.includes(status)) {
    logger.info({ sessionId, sandboxId, status }, `${logEvent}.deleted`);
    return true;
  }
  logger.warn({ sessionId, sandboxId, status }, `${logEvent}.delete_failed`);
  return false;
}

/**
 * The running and pending clusters of a session, or of one of its messages
 * when `messageId` is set, listed by their labels.
 */
async function listClusters(sessionId: string, apiKey: string, messageId?: string): Promise<E2bListedSandbox[]> {
  const labels: Record<string, string> = { [SESSION_LABEL]: sessionId };
  if (messageId) labels[MESSAGE_ID_LABEL] = messageId;
  const { items } = await e2bListByLabels(apiKey, labels);
  return items.filter(isCluster);
}

/**
 * Reclaim GPU cluster(s) for a session whose sandbox has gone idle.
 *
 * When `messageId` is set, only the clusters labelled with this session and
 * this message are deleted, so a successor's cluster under the same session is
 * not swept with the prior sandbox. Without it every running or pending
 * cluster of the session is deleted. The Hands and app sandboxes are spared.
 *
 * @param sessionId Session whose clusters should be reclaimed.
 * @param apiKey Key of the session's owner.
 * @param messageId When set, delete only the clusters created for this message.
 * @returns How many clusters were deleted.
 */
export async function reclaimIdleSessionClusters(
  sessionId: string,
  apiKey: string,
  messageId?: string,
): Promise<number> {
  let deleted = 0;
  for (const sb of await listClusters(sessionId, apiKey, (messageId ?? "").trim() || undefined)) {
    if (await deleteSandbox(sessionId, sb.sandboxId, apiKey, "mn.e2b_idle_reclaim")) deleted += 1;
  }
  return deleted;
}

export class E2bMultiNodeProvider implements MultiNodeProvider {
  readonly kind = "safe" as const;

  async ensure(
    sessionId: string,
    request: ExecuteRequest,
    onEvent: MultiNodeEventSink,
    opts?: MultiNodeEnsureOptions,
  ): Promise<MultiNodeContext> {
    const spec = resolveTopology(request);
    if (!spec) throw new Error("E2bMultiNodeProvider.ensure called for a single-node request");
    assertMultiNodeModel(spec);
    const messageId = request.message_id?.trim();
    if (!messageId) throw new Error("multi-node request requires message_id");
    const namespace = gpuWorkspaceFor(request.workspace_id);
    if (!namespace) throw new Error("multi-node request requires workspace_id");
    assertSandboxWorkspaceAllowed(namespace);
    const nodeLabels = placementNodeLabels(request);
    const apiKey = (opts?.platformKey ?? request.platform_key ?? "").trim();
    if (!apiKey) throw new Error("multi-node request requires a platform key");
    if (!e2bBaseUrl()) throw new Error("E2B_API_URL or SAFE_API_URL is not configured");
    const image = spec.image || resolveSandboxImageFromRequest(request);
    if (!image) throw new Error("multi-node request requires image");
    const templateKey = clusterTemplateKey(spec);
    const templateID = E2B_CLUSTER_TEMPLATES[templateKey];
    if (!templateID) {
      throw new SandboxFailure("mn_config_invalid", `no cluster template is configured for ${templateKey} (E2B_CLUSTER_TEMPLATES)`);
    }

    let sandboxId: string | undefined;
    // Once a create has been sent the message id names the cluster (it is the
    // idempotency key and the `PRIMUS_CLAW_MESSAGE_ID` env), even before an id comes back.
    let createSent = false;
    try {
      await onEvent({
        type: "sandboxStatus",
        status: mnStatus(spec.backend, "creating"),
        ray_job_name: messageId,
        workload_name: messageId,
        namespace,
        mn_backend: spec.backend,
        nodes: spec.nodes,
      }).catch(() => {});
      const requested = normalizeWorkloadTimeout(request.timeout);
      createSent = true;
      const created = await this.createCluster(sessionId, messageId, apiKey, (idempotencyKey) => buildClusterCreateBody({
        spec,
        templateID,
        namespace,
        image,
        sessionId,
        messageId,
        idempotencyKey,
        timeoutSec: requested !== undefined ? requested + SHUTDOWN_BUFFER_SECONDS : MULTI_NODE_DEFAULT_TIMEOUT_SECONDS,
        pendingTimeoutSec: clusterWaitMs() / 1000,
        ...(nodeLabels ? { nodeLabels } : {}),
      }, ephemeralGiPerNode()));
      sandboxId = created.sandboxId;

      const detail = await this.waitForCluster(sessionId, sandboxId, apiKey, namespace, spec, onEvent, undefined, opts?.signal, opts?.reclaimOnAbort);
      const info = clusterInfoOf(detail);
      if (!info) throw new Error(`multi-node sandbox ${sandboxId} is running but reports no cluster`);
      logger.info({ sessionId, sandboxId, backend: spec.backend }, "mn.e2b_ready");
      await onEvent({
        type: "sandboxStatus",
        status: mnStatus(spec.backend, "ready"),
        ray_job_name: sandboxId,
        workload_name: sandboxId,
        namespace,
        mn_backend: spec.backend,
      }).catch(() => {});
      return contextFromCluster(sandboxId, namespace, spec, info, created.sshPrivateKey);
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      await onEvent({
        type: "sandboxStatus",
        status: mnStatus(spec.backend, "failed"),
        ray_job_name: sandboxId ?? (createSent ? messageId : ""),
        workload_name: sandboxId ?? (createSent ? messageId : ""),
        namespace,
        mn_backend: spec.backend,
        phase: multiNodeFailurePhase(err),
        message: String((err as Error)?.message ?? err).slice(0, 500),
        delivery_count: opts?.deliveryCount,
      }).catch(() => {});
      throw err;
    }
  }

  /**
   * Release this message's cluster: the session's clusters labelled with the
   * message id are killed. A lookup that fails leaves the cluster to its own
   * timeout.
   */
  async releaseForMessage(
    sessionId: string,
    _namespace: string,
    messageId: string,
    opts?: MultiNodeEnsureOptions,
  ): Promise<void> {
    const key = (opts?.platformKey ?? "").trim();
    if (!key) {
      logger.warn({ sessionId, messageId }, "mn.e2b_release_skipped_no_key");
      return;
    }
    try {
      for (const sb of await listClusters(sessionId, key, messageId)) {
        await deleteSandbox(sessionId, sb.sandboxId, key, "mn.e2b_release");
      }
    } catch (e) {
      logger.warn({ err: String(e), sessionId, messageId }, "mn.e2b_release_lookup_failed");
    }
  }

  /**
   * Tear down everything of the session that compute runs on: its GPU
   * clusters and its Hands sandbox, found by the session label. Session-scoped
   * rather than message-scoped, so it also reclaims a sandbox that
   * destroyHands failed to stop and any cluster whose task died before it
   * could release itself. App sandboxes belong to their AppRunner and are
   * spared.
   */
  async destroyForSession(
    sessionId: string,
    opts?: MultiNodeEnsureOptions,
  ): Promise<SessionDestroyResult> {
    const key = (opts?.platformKey ?? "").trim();
    if (!key) {
      // Without a key the session's sandboxes cannot be listed: unknown, not none.
      logger.warn({ sessionId }, "mn.e2b_session_destroy_skipped_no_key");
      return { complete: false, reason: "no_platform_key", found: 0, deleted: 0 };
    }
    let listed: { items: E2bListedSandbox[]; complete: boolean };
    try {
      listed = await e2bListByLabels(key, { [SESSION_LABEL]: sessionId });
    } catch (e) {
      logger.warn({ err: String(e), sessionId }, "mn.e2b_session_lookup_failed");
      return { complete: false, reason: "lookup_failed", found: 0, deleted: 0 };
    }
    const targets = listed.items.filter((sb) => isCluster(sb) || e2bLabelOf(sb.metadata, COMPONENT_LABEL) === "hands");
    let deleted = 0;
    for (const sb of targets) {
      if (await deleteSandbox(sessionId, sb.sandboxId, key, "mn.e2b_session_destroy")) deleted += 1;
    }
    const found = targets.length;
    const complete = deleted === found && listed.complete;
    logger.info({ sessionId, found, deleted, complete, truncated: !listed.complete }, "mn.e2b_session_destroy.done");
    if (complete) return { complete, found, deleted };
    // A refused delete is the more actionable of the two, so it wins the label.
    return { complete, reason: deleted < found ? "delete_failed" : "list_truncated", found, deleted };
  }

  /**
   * Create the cluster, replaying the message's idempotency key, so each
   * redelivery reaches the same live cluster. A key whose cluster has ended
   * (410) moves to the next key. A key held by a different request (409) still
   * has its cluster: the message's clusters are killed before the next key.
   */
  private async createCluster(
    sessionId: string,
    messageId: string,
    apiKey: string,
    bodyFor: (idempotencyKey: string) => Record<string, unknown>,
  ): Promise<CreatedCluster> {
    let timeoutCap: number | undefined;
    for (let attempt = 0; attempt < MAX_IDEMPOTENCY_ATTEMPTS; attempt++) {
      const idempotencyKey = attempt === 0 ? messageId : `${messageId}.${attempt}`;
      const body = bodyFor(idempotencyKey);
      if (timeoutCap !== undefined) body.timeout = timeoutCap;
      let resp = await e2bRequest("/sandboxes", { method: "POST", apiKey, body });
      const cap = e2bTimeoutCap(resp);
      if (cap !== undefined && cap < Number(body.timeout)) {
        // The caller's lifetime cap is below the timeout: the cluster runs at the cap.
        logger.warn({ sessionId, messageId, sentSec: body.timeout, capSec: cap }, "mn.e2b_timeout_clamped_to_quota");
        timeoutCap = cap;
        body.timeout = cap;
        resp = await e2bRequest("/sandboxes", { method: "POST", apiKey, body });
      }
      if (resp.status === 201 || resp.status === 202) {
        const sandboxId = typeof resp.body.sandboxID === "string" ? resp.body.sandboxID : "";
        if (!sandboxId) throw new Error(`multi-node workload create failed: no sandboxID returned (HTTP ${resp.status})`);
        const sshPrivateKey = typeof resp.body.sshPrivateKey === "string" ? resp.body.sshPrivateKey : undefined;
        logger.info({ sessionId, messageId, sandboxId, idempotencyKey, status: resp.status }, "mn.e2b_created");
        return { sandboxId, ...(sshPrivateKey ? { sshPrivateKey } : {}) };
      }
      if (resp.status === 410) {
        logger.info({ sessionId, messageId, idempotencyKey, status: resp.status }, "mn.e2b_idempotency_key_spent");
        continue;
      }
      if (resp.status === 409) {
        await this.killMessageClusters(sessionId, messageId, apiKey, idempotencyKey);
        continue;
      }
      if (e2bQuotaExceeded(resp)) {
        throw new SandboxProvisionTerminalError(SANDBOX_QUOTA_EXCEEDED, sandboxQuotaText(e2bErrorText(resp)));
      }
      throw new Error(`multi-node workload create failed: HTTP ${resp.status} ${e2bErrorText(resp)}`);
    }
    throw new Error(`multi-node workload create failed: ${MAX_IDEMPOTENCY_ATTEMPTS} idempotency keys of message ${messageId} are spent`);
  }

  /**
   * Kill the clusters created under a mismatched idempotency key; throws unless
   * every one of that key was listed and taken down. Clusters of later keys of
   * the same message are left alone: a 409 key stays 409 forever, so a later
   * redelivery must not tear down the healthy cluster under the next key.
   */
  private async killMessageClusters(sessionId: string, messageId: string, apiKey: string, idempotencyKey: string): Promise<void> {
    const mismatch = `multi-node workload create failed: idempotency key ${idempotencyKey} is held by a different request`;
    let clusters: E2bListedSandbox[];
    try {
      clusters = await listClusters(sessionId, apiKey, messageId);
    } catch (e) {
      throw new Error(`${mismatch}, and the message's clusters could not be listed: ${String(e)}`);
    }
    const targets = clusters.filter((sb) => sb.metadata[E2B_METADATA.idempotencyKey] === idempotencyKey);
    let deleted = 0;
    for (const sb of targets) {
      if (await deleteSandbox(sessionId, sb.sandboxId, apiKey, "mn.e2b_idempotency_mismatch")) deleted += 1;
    }
    logger.info(
      { sessionId, messageId, idempotencyKey, listed: clusters.length, found: targets.length, deleted },
      "mn.e2b_idempotency_mismatch",
    );
    if (deleted < targets.length) throw new Error(`${mismatch}, and ${targets.length - deleted} of its clusters could not be killed`);
  }

  /**
   * Wait until the cluster sandbox runs, which the control plane reports once
   * every role has its pods. A cluster given up on is killed so it stops
   * holding GPUs.
   */
  async waitForCluster(
    sessionId: string,
    sandboxId: string,
    apiKey: string,
    namespace: string,
    spec: MultiNodePromptSpec,
    onEvent: MultiNodeEventSink,
    deps?: WorkloadWaitDeps,
    signal?: AbortSignal,
    reclaimOnAbort?: () => boolean,
  ): Promise<Record<string, unknown>> {
    return await waitForWorkloadReady({
      workloadId: sandboxId,
      apiKey,
      signal,
      reclaimOnAbort,
      logPrefix: "mn.e2b",
      detailUrl: e2bSandboxUrl(sandboxId),
      readDetail: e2bDetailAsWorkload,
      isReady: (detail) => String(detail.phase ?? "").toLowerCase() === "running" && clusterInfoOf(detail) !== undefined,
      onGiveUp: async ({ reason }) => {
        await e2bKill(sandboxId, apiKey)
          .catch((e) => logger.warn({ err: String(e), sessionId, sandboxId, reason }, "mn.e2b_give_up_kill_failed"));
      },
      onProgress: async () => {
        await onEvent({
          type: "sandboxStatus",
          status: mnStatus(spec.backend, "provisioning"),
          message: `waiting for multi-node sandbox ${sandboxId}`,
          ray_job_name: sandboxId,
          workload_name: sandboxId,
          namespace,
          mn_backend: spec.backend,
        }).catch(() => {});
      },
      // This path's own start ceiling, not the sandbox's: see MULTI_NODE_START_TIMEOUT_MS.
      deps: { ...deps, startTimeoutMs: deps?.startTimeoutMs ?? MULTI_NODE_START_TIMEOUT_MS },
    });
  }
}

/**
 * The control plane's pending timeout for a cluster: the queue ceiling plus the
 * start ceiling. 0 when either is unbounded.
 */
function clusterWaitMs(): number {
  if (SANDBOX_PENDING_TIMEOUT_MS <= 0 || MULTI_NODE_START_TIMEOUT_MS <= 0) return 0;
  return SANDBOX_PENDING_TIMEOUT_MS + MULTI_NODE_START_TIMEOUT_MS;
}
