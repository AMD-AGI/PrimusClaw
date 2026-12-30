// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

export * from "./types.js";
export * from "./subjects.js";
export * from "./user-env.js";
export * from "./task-consumer.js";
export * from "./run-lease.js";
export * from "./run-identity.js";
export * from "./run-time.js";
export * from "./topology.js";
export * from "./topology-handoff.js";
export * from "./app-run.js";
export * from "./run-doorbell.js";
export * from "./remote-agents.js";
export * from "./claw-api/index.js";
export * from "./sandbox/base32.js";
export * from "./sandbox/hands-key.js";
export * from "./sandbox/shell-record.js";
export * from "./sandbox/shell-classify.js";
export * from "./sandbox/hands-route.js";
export * from "./sandbox/terminal-hold.js";
export * from "./workspace-excludes.js";
export * from "./mcp-tool-catalog.js";
export * from "./mcp-tool-catalog-load.js";
// The one definition of what a published background-work verdict is and when
// it may still be believed. Exported from the package because the writer lives
// in Brain and one of the readers lives in the API, and a second copy of these
// rules is a defect waiting for the two to drift.
export {
  BG_VERDICT_TTL_MS,
  DEFAULT_SANDBOX_IDLE_REUSE_SECONDS,
  SHARED_VERDICT_FIELDS,
  measuredUnderThisIdlePeriod,
  reuseWindowStart,
  sameIdlePeriod,
  usableSharedVerdict,
  type BackgroundWork,
  type IdlePeriodFields,
  type SharedVerdictFields,
} from "./sandbox/bg-verdict.js";
export {
  parkHandsHandle,
  parkHandsAfterRun,
  applyRunEndedIdleFields,
  type ParkOutcome,
  type ParkResult,
  type RunEndedParkOutcome,
  type RunEndedParkResult,
  type RevisionedKv,
} from "./sandbox/park-hands.js";
// Shared because both sides read the same SaFE payload: Brain reads it when a
// sandbox dies under a live run, the API backfills it for a run whose worker
// died with it. Two copies of this reading would be two answers to "was it
// preempted".
export { platformFactsFromSandboxDetail, platformFactsFromWorkloadDetail } from "./sandbox/platform-facts.js";
export type { PlatformFacts } from "./sandbox/platform-facts.js";
export { DagHandleMap, HANDLE_MAP_PREFIX } from "./sandbox/handle-map.js";
export type { HandleInfo } from "./sandbox/handle-map.js";
export { getHandleEntry, setHandleEntry } from "./sandbox/handle-map.js";
export * from "./app-manifest.js";
export * from "./app-resources.js";
export * from "./sandbox-grant.js";
export * from "./app-sandbox-templates.js";
export * from "./app-template-mounts.js";
export * from "./session-repo.js";
export * from "./sandbox-placement.js";
export * from "./deliveries.js";
export * from "./citations.js";
export * from "./user-skill-names.js";
export * from "./images.js";
export * from "./sandbox-workspaces.js";
export * from "./workspace-save.js";
export * from "./run-failure.js";
export * from "./code-change.js";
export * from "./task-artifacts.js";
