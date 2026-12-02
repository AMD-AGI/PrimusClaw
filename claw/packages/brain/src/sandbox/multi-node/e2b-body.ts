// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `POST /sandboxes` bodies of a multi-node cluster on an E2B cluster template.
 *
 * The template holds the roles, their entry points and the Service; this
 * builder sizes the roles from the prompt and passes the prompt's launch
 * settings as role env (`MN_MODEL`, `MN_TP`, ...). Role names per template:
 *   - rayjob:            head, worker
 *   - infera:            frontend, prefill, decode
 *   - infera-aggregated: frontend, worker
 *   - atomesh, sglangrouter: router, prefill, decode
 * Kept import-free of config so it is a pure function of its inputs.
 */

import { E2B_METADATA, e2bLabelMetadata, e2bNodeLabels, e2bPriority } from "../e2b-client.js";
import { resolvePdClusterReplicas, type MultiNodePromptSpec } from "./prompt-flags.js";
import { BACKEND_ENV, MESSAGE_ENV, SESSION_ENV, shellWords } from "./cluster-common.js";

/** Priority every multi-node cluster is created with, as the SaFE path did. */
const CLUSTER_PRIORITY = 0;

/** One role request of `topology.roles`. */
export interface ClusterRoleRequest {
  replicas?: number;
  gpus?: number;
  cpu?: string;
  memory?: string;
  ephemeralStorage?: string;
  sharedMemory?: string;
  multinode?: boolean;
  env?: Record<string, string>;
}

/** Inputs of one cluster create. */
export interface ClusterCreateParams {
  spec: MultiNodePromptSpec;
  templateID: string;
  namespace: string;
  image: string;
  sessionId: string;
  messageId: string;
  idempotencyKey: string;
  /** Running lifetime in seconds, shutdown buffer included. */
  timeoutSec: number;
  /** Seconds the control plane waits for the cluster to run; absent keeps the template value. */
  pendingTimeoutSec?: number;
  nodeLabels?: Record<string, string>;
}

/** The E2B_MULTI_NODE_TEMPLATES key of a prompt: the backend, with aggregated Infera apart. */
export function clusterTemplateKey(spec: Pick<MultiNodePromptSpec, "backend" | "pdMode">): string {
  return spec.backend === "infera" && spec.pdMode !== "disaggregated" ? "infera-aggregated" : spec.backend;
}

/** Quote a value as one single-quoted shell word. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** The engine args of a role as shell words, each quoted, for `eval set -- $MN_SERVER_ARGS`. */
function quotedArgs(serverArgs: string, roleArgs: string): string {
  return [...shellWords(serverArgs), ...shellWords(roleArgs)].map(shellQuote).join(" ");
}

/** The `--extra-env` entries a create may send: no control-plane or correlation name. */
function clusterEnv(extraEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(extraEnv)) {
    if (name.startsWith("MN_") || name === "E2B_SANDBOX_ID") continue;
    if (name === SESSION_ENV || name === MESSAGE_ENV || name === BACKEND_ENV || name === "RAY_JOB_ENTRYPOINT") continue;
    out[name] = value;
  }
  return out;
}

/** The sizes of one GPU pod. */
function gpuRole(spec: MultiNodePromptSpec, ephemeralGi: number, replicas: number): ClusterRoleRequest {
  return {
    replicas,
    gpus: spec.gpusPerNode,
    cpu: String(spec.cpusPerNode),
    memory: `${spec.memPerNodeGiB}Gi`,
    ephemeralStorage: `${ephemeralGi}Gi`,
  };
}

/** The role requests of a prompt's cluster. */
export function clusterRoles(spec: MultiNodePromptSpec, ephemeralGi: number): Record<string, ClusterRoleRequest> {
  if (spec.backend === "rayjob") {
    return {
      head: gpuRole(spec, ephemeralGi, 1),
      worker: gpuRole(spec, ephemeralGi, Math.max(1, spec.nodes - 1)),
    };
  }
  if (spec.backend === "infera") {
    const frontend: ClusterRoleRequest = { env: { MN_MODEL: spec.model.trim() } };
    if (spec.pdMode !== "disaggregated") {
      return {
        frontend,
        worker: { ...gpuRole(spec, ephemeralGi, spec.nodes), multinode: spec.nodes > 1 },
      };
    }
    return {
      frontend,
      prefill: {
        ...gpuRole(spec, ephemeralGi, Math.max(1, spec.pdPrefillNodes)),
        multinode: spec.pdPrefillTp > spec.gpusPerNode,
      },
      decode: {
        ...gpuRole(spec, ephemeralGi, Math.max(1, spec.pdDecodeNodes)),
        multinode: spec.pdDecodeTp > spec.gpusPerNode,
      },
    };
  }
  const { prefill, decode } = resolvePdClusterReplicas({
    nodes: spec.nodes,
    pdPrefillNodes: spec.pdPrefillNodes,
    pdDecodeNodes: spec.pdDecodeNodes,
    backend: spec.backend,
  });
  const sharedMemory = `${Math.max(1, Math.floor(spec.memPerNodeGiB / 2))}Gi`;
  const engine = (replicas: number, tp: number, roleArgs: string): ClusterRoleRequest => ({
    ...gpuRole(spec, ephemeralGi, replicas),
    sharedMemory,
    env: {
      MN_MODEL: spec.model.trim(),
      MN_TP: String(tp > 0 ? tp : spec.gpusPerNode),
      MN_KV_BACKEND: spec.kvTransferBackend,
      MN_IB_DEVICE: spec.pdIbDevice.trim(),
      MN_SERVER_ARGS: quotedArgs(spec.serverArgs, roleArgs),
    },
  });
  return {
    router: spec.backend === "atomesh" ? { env: { MN_FRAMEWORK: spec.framework } } : {},
    prefill: engine(prefill, spec.pdPrefillTp, spec.pdPrefillExtraArgs),
    decode: engine(decode, spec.pdDecodeTp, spec.pdDecodeExtraArgs),
  };
}

/** The `POST /sandboxes` body of a cluster. */
export function buildClusterCreateBody(p: ClusterCreateParams, ephemeralGi: number): Record<string, unknown> {
  const { spec } = p;
  const topology: Record<string, unknown> = { roles: clusterRoles(spec, ephemeralGi) };
  if (spec.backend === "infera") {
    topology.options = { backendFramework: spec.framework, kvTransferBackend: spec.kvTransferBackend };
  }
  const env = clusterEnv(spec.extraEnv);
  if (Object.keys(env).length) topology.env = env;
  const metadata: Record<string, string> = {
    ...e2bLabelMetadata({
      "primus-claw/session-id": p.sessionId,
      "primus-claw/message-id": p.messageId,
      "primus-claw/mn-backend": spec.backend,
    }),
    [E2B_METADATA.async]: "true",
    [E2B_METADATA.idempotencyKey]: p.idempotencyKey,
    [E2B_METADATA.workspace]: p.namespace,
    [E2B_METADATA.priority]: e2bPriority(CLUSTER_PRIORITY),
  };
  if (p.pendingTimeoutSec && p.pendingTimeoutSec > 0) {
    metadata[E2B_METADATA.pendingTimeout] = String(Math.min(86_400, Math.ceil(p.pendingTimeoutSec)));
  }
  const nodeLabels = e2bNodeLabels(p.nodeLabels);
  if (nodeLabels) metadata[E2B_METADATA.nodeLabels] = nodeLabels;
  return {
    templateID: p.templateID,
    timeout: p.timeoutSec,
    image: p.image,
    topology,
    envVars: {
      [SESSION_ENV]: p.sessionId,
      [MESSAGE_ENV]: p.messageId,
      [BACKEND_ENV]: spec.backend,
    },
    metadata,
  };
}
