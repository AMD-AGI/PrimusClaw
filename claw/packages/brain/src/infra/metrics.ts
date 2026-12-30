// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// Prometheus metrics for Claw Brain. Mirrors the surface V1
// exposed via app/metrics.py (sandbox start/stop/recover outcomes) and
// adds Brain-specific task-handling counters.
//
// ⚠ Discipline: every prom-client object MUST be constructed with
// `registers: [registry]`. Missing this binding causes the metric to
// silently land in prom-client's global default registry, which is
// NOT exposed by the /metrics route below — the metric just disappears.
// CI lint guard `claw/scripts/lint-metrics-must-register.sh` enforces
// this; see checkpoint-architecture-redesign §12.1.1.

import { Registry, collectDefaultMetrics, Counter, Gauge, Histogram } from "prom-client";
import type { SessionDestroyResult } from "../sandbox/multi-node/types.js";
// Type-only, so this stays a leaf module: container-probe imports it at runtime.
import type { ContainerProbeReason, ContainerProbeVerdict } from "../sandbox/container-probe.js";
import type { HandsRecoveryAction } from "../agent/index.js";
import type { DecisionMetrics, IdentityMetrics } from "@claw/utils";

/**
 * Label domain of claw_brain_sandbox_recovery_decision_total: what the recovery
 * did, plus the two outcomes no action describes -- the attempt itself throwing,
 * and the budget refusing to make one. Derived from the action union so a new
 * action cannot quietly go uncounted.
 */
export type SandboxRecoveryDecision = HandsRecoveryAction | "failed" | "exhausted";

/**
 * Why a doorbell was acked without a claim. A malformed declared version and
 * one this binary is simply too old for are separate values: the first is a
 * corrupt or forged payload, the second a fleet below its floor.
 */
export type DoorbellDeclineReason = "kill_switch" | "semantics_malformed" | "semantics_unsupported";

export const registry = new Registry();
registry.setDefaultLabels({ service: "claw-brain" });
collectDefaultMetrics({ register: registry });

const sandboxStartTotal = new Counter({
  name: "claw_sandbox_start_total",
  help: "Hands sandbox creation attempts by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const sandboxStartDuration = new Histogram({
  name: "claw_sandbox_start_duration_seconds",
  help: "Wall-clock time to create a Hands sandbox and reach /health OK.",
  labelNames: ["outcome"] as const,
  buckets: [1, 5, 10, 30, 60, 120, 300, 600],
  registers: [registry],
});
const platformDefaultTotal = new Counter({
  name: "claw_platform_default_total",
  help: "Platform-default skill/MCP/config mounts by kind, outcome and reason.",
  labelNames: ["kind", "outcome", "reason"] as const,
  registers: [registry],
});
const skillStageTotal = new Counter({
  name: "claw_skill_stage_total",
  help: "Skills staged on Brain for a turn, by source and where the files came from (cache hit, a download shared with a concurrent turn, or a fresh download).",
  labelNames: ["source", "outcome"] as const,
  registers: [registry],
});
const citeCheckJudgeTotal = new Counter({
  name: "claw_cite_check_judge_total",
  help: "Judge calls of a research report's citation check, by outcome: answered, answered on its one retry, or no answer after it (the batch's statements are then not checked).",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const citeCheckStatementsTotal = new Counter({
  name: "claw_cite_check_statements_total",
  help: "Cited statements of the research reports checked before delivery, by verdict: supported, unverified, not checked, or too little to check.",
  labelNames: ["verdict"] as const,
  registers: [registry],
});
const platformDefaultChatsTotal = new Counter({
  name: "claw_platform_default_chats_total",
  help: "Chats that were offered at least one platform-default skill.",
  registers: [registry],
});
const platformSkillListChars = new Histogram({
  name: "claw_platform_skill_list_chars",
  help: "Characters of the progressive platform-skill list placed in the prompt.",
  buckets: [100, 500, 1000, 2000, 4000, 8000],
  registers: [registry],
});
const platformSkillReadTotal = new Counter({
  name: "claw_platform_skill_read_total",
  help: "Platform-default skills whose SKILL.md the agent actually read.",
  labelNames: ["skill"] as const,
  registers: [registry],
});
// A user's personal skills (`agent/user-skills.ts`). Names only in logs, never in labels: a label per user's skill
// name would be a series per user. `role` is `worker` here; the API counts the router's own list.
const userSkillListedChars = new Histogram({
  name: "claw_user_skill_listed_chars",
  help: "Characters of the personal-skill list placed in a turn's prompt.",
  labelNames: ["role"] as const,
  buckets: [100, 500, 1000, 2000, 3000, 5000, 8000],
  registers: [registry],
});
const userSkillListedTotal = new Counter({
  name: "claw_user_skill_listed_total",
  help: "Personal skills listed to the model by name and description.",
  labelNames: ["role"] as const,
  registers: [registry],
});
const userSkillTruncatedTotal = new Counter({
  name: "claw_user_skill_truncated_total",
  help: "Personal skills the list had no room for (still loadable by name).",
  labelNames: ["role"] as const,
  registers: [registry],
});
const userSkillReadTotal = new Counter({
  name: "claw_user_skill_read_total",
  help: "Reads of a personal skill's SKILL.md by the model, by outcome.",
  labelNames: ["role", "outcome"] as const,
  registers: [registry],
});
const userSkillStagedTotal = new Counter({
  name: "claw_user_skill_staged_total",
  help: "Personal skills fetched from the API onto Brain, or written into a sandbox, by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const platformSkillLazyWriteTotal = new Counter({
  name: "claw_platform_skill_lazy_write_total",
  help: "Lazy writes of platform-default skills into a sandbox, by outcome and whether the sandbox was started for it.",
  labelNames: ["outcome", "cold_sandbox"] as const,
  registers: [registry],
});
const platformSkillLazyWriteDuration = new Histogram({
  name: "claw_platform_skill_lazy_write_duration_seconds",
  help: "Wall-clock time of one lazy platform-skill write.",
  buckets: [0.05, 0.25, 1, 2, 5, 15, 60],
  registers: [registry],
});
const sandboxStopTotal = new Counter({
  name: "claw_sandbox_stop_total",
  help: "Hands sandbox teardown attempts by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const sandboxSweeperEvicted = new Counter({
  name: "claw_sandbox_sweeper_evicted_total",
  help: "Stale Hands KV entries evicted by the background sweeper.",
  registers: [registry],
});
/** Terminal states of a Brain task run; see `metrics.onTask`. */
export type TaskOutcome = "ok" | "retryable" | "failed" | "interrupted";

const taskTotal = new Counter({
  name: "claw_brain_task_total",
  help: "Brain task consumption by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const taskDuration = new Histogram({
  name: "claw_brain_task_duration_seconds",
  help: "Wall-clock time to complete a Brain task (incl. sandbox ensure).",
  labelNames: ["outcome"] as const,
  buckets: [1, 5, 15, 30, 60, 120, 300, 600, 1800],
  registers: [registry],
});

// Hands-binary HTTP fallback (sandbox bootstrap downloads).
/**
 * Foreground bash commands the sandbox stopped at their granted second.
 *
 * The one operator-readable signal a tightened foreground ceiling causally
 * emits. A clamped command comes back to the model as a tool result rather than
 * ending its run, so nothing about the run's own terminal state moves with the
 * ceiling and a killed-run count measures something else entirely. `clamped`
 * separates a command that met the ceiling it asked past -- the regression a
 * rollout is watching for -- from one that simply ran out of its own timeout.
 */
const bashForegroundTimeoutTotal = new Counter({
  name: "claw_bash_foreground_timeout_total",
  help: "Foreground bash commands killed at their granted timeout, by whether the request was clamped to the ceiling.",
  labelNames: ["clamped"] as const,
  registers: [registry],
});
// Both label combinations exist from startup, so a rollout reading the rate
// before any clamped timeout has happened reads zero rather than finding no
// series at all -- an absent series and a quiet window are the same text to a
// log scraper, and one of them is a stop condition with no reading.
bashForegroundTimeoutTotal.inc({ clamped: "true" }, 0);
bashForegroundTimeoutTotal.inc({ clamped: "false" }, 0);

/**
 * Park sites that could not park under a usable key.
 *
 * The ledger helper cannot report this: a missing entry is the legitimate
 * sub-agent case there. Only the call site knows it holds its own execution
 * slot and can name the key it passed, which is the difference between a
 * missing key and a wrong one -- and a wrong one held the slot for the whole
 * of every wait with nothing recorded anywhere.
 */
const parkKeyUnusableTotal = new Counter({
  name: "claw_brain_park_key_unusable_total",
  help: "Park attempts from a run holding its own execution slot whose park key was absent or unknown to the run-phase ledger.",
  labelNames: ["site", "reason"] as const,
  registers: [registry],
});

const handsBinaryDownloadTotal = new Counter({
  name: "claw_brain_hands_binary_download_total",
  help: "GET /internal/assets/hands-binary by outcome.",
  labelNames: ["outcome"] as const, // ok | unauthorized | forbidden | not_available
  registers: [registry],
});
const handsBinaryDownloadBytes = new Counter({
  name: "claw_brain_hands_binary_download_bytes_total",
  help: "Bytes streamed by /internal/assets/hands-binary on successful downloads.",
  registers: [registry],
});
const handsBinaryDownloadDuration = new Histogram({
  name: "claw_brain_hands_binary_download_duration_seconds",
  help: "Wall-clock time to stream the hands-binary on successful downloads.",
  buckets: [0.5, 1, 2, 5, 10, 30, 60],
  registers: [registry],
});

// INV-13 health (checkpoint-architecture-redesign §18.3.1): counts every
// time releaseSessionLock detected that the local pod is no longer the
// rightful holder of a NATS KV lock and therefore skipped the delete.
// Steady-state value MUST be 0; any non-zero rate signals competing
// brain pods or post-pause holder mismatch and warrants investigation.
const processFaultTotal = new Counter({
  name: "claw_brain_process_fault_total",
  help: "Errors that escaped every handler and reached the process: an unhandled rejection (logged and survived) or an uncaught exception (drained, then exited). Any increase is a bug to fix.",
  labelNames: ["kind"] as const, // "unhandled_rejection" | "uncaught_exception"
  registers: [registry],
});

const deadHolderLockTakeoverTotal = new Counter({
  name: "claw_brain_dead_holder_lock_takeover_total",
  help: "Task locks taken over from a holder that stopped renewing them (a brain lost with its node), for a run the API had already requeued to this pod.",
  registers: [registry],
});

const lockSelfFencedTotal = new Counter({
  name: "claw_brain_lock_self_fenced_total",
  help: "Runs that stopped because their task lock had gone unrenewed for long enough that another brain could soon take it over (the holder gives up first).",
  registers: [registry],
});

const lockReleaseSkippedTotal = new Counter({
  name: "claw_brain_lock_release_skipped_total",
  help: "Session-lock release calls that detected we are no longer the holder (INV-13 protection fired).",
  labelNames: ["reason"] as const, // "not_holder" | "cas_lost" | "legacy_format"
  registers: [registry],
});

// ═══════════════════════════════════════════════════════════════════════
// Plan Y v2 checkpoint metrics (checkpoint-architecture-redesign §12.1).
// Names + label values MUST match §12.1.2 (closed enum, no dynamic
// interpolation); see CI guard lint-metrics-must-register.sh.
// ═══════════════════════════════════════════════════════════════════════

// ─── Checkpoint writes / reads ────────────────────────────────────────
const checkpointWritesTotal = new Counter({
  name: "claw_brain_checkpoint_writes_total",
  help: "NATS KV checkpoint writes by source path and outcome.",
  labelNames: ["kind", "result"] as const,
  // kind: "turn" | "sigterm" | "post_sync"
  // result: "success" | "failure"
  registers: [registry],
});

const checkpointResumeTotal = new Counter({
  name: "claw_brain_checkpoint_resume_total",
  help: "Resume attempts categorized by KV checkpoint readback outcome.",
  labelNames: ["result"] as const,
  // result: "hit" | "miss_first_delivery" | "miss_redelivery"
  //       | "skip_expired" | "skip_invalid_version" | "miss_unexpected"
  registers: [registry],
});

const checkpointWriteDurationSeconds = new Histogram({
  name: "claw_brain_checkpoint_write_duration_seconds",
  help: "End-to-end duration of a NATS KV checkpoint write (excludes serialize).",
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 5],
  labelNames: ["kind"] as const, // "turn" | "sigterm" | "post_sync"
  registers: [registry],
});

const checkpointSerializeDurationSeconds = new Histogram({
  name: "claw_brain_checkpoint_serialize_duration_seconds",
  help: "Time to JSON.stringify a checkpoint payload before NATS KV put.",
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.2, 0.5, 1],
  registers: [registry],
});

const checkpointReadResultTotal = new Counter({
  name: "claw_brain_checkpoint_read_result_total",
  help: "Checkpoint reads by outcome. Every not-found branch is labelled: a read "
    + "that returns nothing makes a run restart from turn zero, and without a "
    + "reason these are indistinguishable from 'there was no checkpoint'.",
  labelNames: ["reason"],
  registers: [registry],
});

const checkpointVersionTotal = new Counter({
  name: "claw_brain_checkpoint_version_total",
  help: "Checkpoint reads and writes by format version. Watch this to know when "
    + "every pod can read v4, which is the precondition for writing it.",
  labelNames: ["op", "version"],
  registers: [registry],
});

const checkpointSealDurationSeconds = new Histogram({
  name: "claw_brain_checkpoint_seal_duration_seconds",
  help: "Time spent compressing and sealing a checkpoint. onCheckpoint is awaited "
    + "on the turn path, so this is latency the run pays.",
  buckets: [0.001, 0.005, 0.02, 0.1, 0.5, 2],
  registers: [registry],
});

const checkpointWriteSeqRegressedTotal = new Counter({
  name: "claw_brain_checkpoint_write_seq_regressed_total",
  help: "Writes dropped because a newer checkpoint for the same key had already "
    + "been written by this process -- a post-sync rewrite that lost a race.",
  registers: [registry],
});

const checkpointPayloadBytes = new Histogram({
  name: "claw_brain_checkpoint_payload_bytes",
  help: "Size of serialized NATS KV checkpoint payload at write time.",
  buckets: [10_000, 50_000, 200_000, 1_000_000, 5_000_000, 16_000_000],
  registers: [registry],
});

// ─── SIGTERM grace-window timing ──────────────────────────────────────
const sigtermCheckpointDurationSeconds = new Histogram({
  name: "claw_brain_sigterm_checkpoint_duration_seconds",
  help: "Wall-clock spent in the SIGTERM checkpoint catch block.",
  buckets: [0.1, 0.5, 1, 5, 10, 30, 60, 120, 180, 300],
  labelNames: ["sync_result"] as const,
  // sync_result: "success" | "timeout" | "error" | "skipped"
  registers: [registry],
});

// ─── Workspace sync (configured shared filesystem) ────────────────────
const workspaceSyncBytes = new Histogram({
  name: "claw_brain_workspace_sync_bytes",
  help: "Size of .claw/workspaces/<sid>/current/ recorded after each sync.",
  buckets: [1e6, 1e7, 1e8, 1e9, 5e9, 1e10],
  registers: [registry],
});

const workspaceSyncDurationSeconds = new Histogram({
  name: "claw_brain_workspace_sync_duration_seconds",
  help: "End-to-end duration of one syncWorkspace() RPC measured brain-side.",
  buckets: [0.1, 0.5, 1, 5, 10, 30, 60, 120],
  labelNames: ["kind"] as const, // "normal" | "sigterm"
  registers: [registry],
});

const workspaceSyncFailuresTotal = new Counter({
  name: "claw_brain_workspace_sync_failures_total",
  help: "syncWorkspace failures by path and reason.",
  labelNames: ["kind", "reason"] as const,
  // kind: "normal" | "sigterm"
  // reason: "timeout" | "rsync_error" | "meta_write_error" | "hands_unreachable"
  registers: [registry],
});

const pendingSyncInflight = new Gauge({
  name: "claw_brain_pending_sync_inflight",
  help: "Active workspace syncs running in this brain pod across sessions.",
  labelNames: ["kind"] as const, // "normal" | "sigterm"
  registers: [registry],
});

const pendingSyncQueued = new Gauge({
  name: "claw_brain_pending_sync_queued",
  help: "Workspace syncs parked on the global semaphore.",
  labelNames: ["kind"] as const, // "normal" | "sigterm"
  registers: [registry],
});

// ─── Resume notice dedup (NP1-2) ──────────────────────────────────────
// agent-loop.filterResumeNotices drops accumulated "[system-notice]:"
// messages older than the most recent RESUME_NOTICE_KEEP_RECENT (=3)
// so a session that survives many rolling deploys does not pollute
// every subsequent LLM call with stale resume hints. This counter
// ticks once per filter pass that actually dropped at least one
// notice; the rate(...)[1h] over it is the chaos-test signal in
// checkpoint-architecture-redesign §13.3 NP1-2 row.
const resumeNoticeFilteredTotal = new Counter({
  name: "claw_brain_resume_notice_filtered_total",
  help: "filterResumeNotices passes that dropped at least one [system-notice]: message.",
  registers: [registry],
});

// ─── Prompt cache ─────────────────────────────────────────────────────
// Brain had no token or cache metric at all, which is why a 0% cache hit
// rate ran for two years and was found by reading a bill. The only place
// these numbers landed was the terminal ResultMessage, and a babysitter
// session that runs for twelve hours never reaches one.
//
// The counter that matters is the pair: markers going out and reads coming
// back. `breakpoints_sent > 0 && rate(cache_read) == 0` is the fingerprint
// of this incident and of any future prefix invalidation, and neither half
// says it alone.
//
// `provider` is on these three because what a wire protocol can OBSERVE
// differs, so summing across protocols blends measurements with blind spots.
//
// Note what this reason is NOT: the two shapes no longer disagree about
// whether `input_tokens` contains the cached portion -- the OpenAI path
// normalizes that away at the read site, in the same change that added this
// label. The coverage gap is what survives:
//
//   - cache_create exists only where the backend reports a write, and the
//     self-hosted OpenAI-shaped backend reports none. Summing puts "wrote
//     nothing" and "cannot see writes" into one number, and quietly drops a
//     denominator term from the hit ratio on that path alone.
//   - the TTL split is Anthropic-shaped. An OpenAI-shaped stream commonly
//     sends no breakdown, which lands in ttl="unreported" rather than in 5m
//     or 1h, so a mixed sum reads like a fleet that lost half its lifetimes.
//   - `state` is derived from what the response reported, so the
//     miss/unreported/off mix is a property of the wire before it is a
//     property of the cache.
//
// A fleet that speaks one protocol today and the other tomorrow -- or both at
// once during a rollout -- cannot be read without this label, and the reader
// cannot tell that it is unreadable. The behavioural detectors below stay
// unlabelled: they count events, not what a provider chose to report.
const llmTokensTotal = new Counter({
  name: "claw_brain_llm_tokens_total",
  help: "Prompt tokens by how they were billed, and the wire protocol that reported them. Absent kinds mean the provider cannot report them, not zero.",
  labelNames: ["kind", "provider"],
  registers: [registry],
});
const llmCacheTurnsTotal = new Counter({
  name: "claw_brain_llm_cache_turns_total",
  help: "LLM turns by prompt-cache outcome and the wire protocol that reported it.",
  labelNames: ["state", "provider"],
  registers: [registry],
});
const llmCacheBreakpointsSent = new Histogram({
  name: "claw_brain_llm_cache_breakpoints_sent",
  help: "cache_control markers counted off the request body actually sent.",
  buckets: [0, 1, 2, 3, 4],
  registers: [registry],
});
// Which lifetime the write actually got.
//
// A gateway that quietly answers a 1h marker with a 5m entry is a 200 OK
// failure: the request succeeds, the cache works, and the entry expires under
// the sleep it was chosen to outlast -- the same shape as the incident this
// whole change exists to prevent, and invisible in every other number here.
// `ttl="unreported"` means the gateway sent no breakdown, which is not the
// same as a zero and must not be read as one.
const llmCacheWriteTokensTotal = new Counter({
  name: "claw_brain_llm_cache_write_tokens_total",
  help: "Cache-write tokens by the lifetime the gateway actually granted, and the wire protocol that reported it.",
  labelNames: ["ttl", "provider"],
  registers: [registry],
});
const llmCacheDisabledTotal = new Counter({
  name: "claw_brain_llm_cache_disabled_total",
  help: "Sessions that stopped sending cache markers after the gateway rejected them.",
  registers: [registry],
});
// Replayed tool calls whose input was not a JSON object. The model endpoint
// refuses the whole request for one, so a non-zero rate means some writer is
// still storing or streaming a bad input, and `stage` says which side caught it.
const llmToolInputRepairedTotal = new Counter({
  name: "claw_brain_llm_tool_input_repaired_total",
  help: "Replayed tool-call inputs that were not a JSON object and were rewritten before reaching the model, by stage (wire: request build; retry: after the endpoint refused).",
  labelNames: ["stage"] as const,
  registers: [registry],
});
// The endpoint refused a replayed tool call's arguments anyway. `retried`
// means the history held something to repair and the turn was sent again;
// `nothing_to_repair` means the refusal came from something this pass cannot fix.
const llmToolArgsRejectedTotal = new Counter({
  name: "claw_brain_llm_tool_args_rejected_total",
  help: "Model-endpoint 400s about tool-call arguments not being a JSON object, by what the sanitizing retry did.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
// Turns whose prompt size nobody could measure.
//
// Compaction is the only context-size guard here and it needs a number to
// compare. A provider that reports no usage leaves the run with that guard
// silently absent, which is indistinguishable from a healthy run until the
// context window rejects a request. Rising here means some route is flying
// blind.
const promptSizeUnknownTotal = new Counter({
  name: "claw_brain_prompt_size_unknown_total",
  help: "Turns where no provider reported a prompt size, leaving compaction with nothing to compare.",
  registers: [registry],
});
// Cache entries that did not survive the gap between two turns.
//
// The complement to the TTL label, and the more trustworthy half: that label
// reports what the gateway says it wrote, and on the OpenAI-shaped streaming
// response it says nothing at all. This counts the behaviour instead -- we
// wrote, we came back with the same prefix, nothing was read -- so it works on
// any transport regardless of what the usage object chooses to report.
//
// gap="over_ttl" is consistent with an entry shorter-lived than the TTL this
// deployment configured; "under_ttl" points at the prefix rather than the
// lifetime. The threshold follows LLM_CACHE_TTL rather than a fixed five
// minutes, because on a 5m deployment every ordinary expiry would otherwise be
// filed as a defect. A gap of exactly the TTL counts as over_ttl.
//
// "an earlier write" is no longer bounded by the process: the timestamp the
// gap is measured from rides in the checkpoint, so a run resumed on another
// pod after a redelivery still knows an entry existed and still counts the
// loss. Those are the expensive ones -- a long conversation paying full price
// for a prefix it had already written.
const cacheEntryLostTotal = new Counter({
  name: "claw_brain_llm_cache_entry_lost_total",
  help: "Turns that sent markers and read nothing back despite an earlier write, across resumes.",
  labelNames: ["gap"],
  registers: [registry],
});
const compactionTotal = new Counter({
  name: "claw_brain_compaction_total",
  help: "Auto-compaction attempts by result.",
  labelNames: ["result"],
  registers: [registry],
});

// ─── Resume path classification ───────────────────────────────────────
const sandboxProbeTotal = new Counter({
  name: "claw_brain_sandbox_probe_total",
  help: "Sandbox liveness probe results during resume.",
  labelNames: ["result"] as const,
  // result: "alive" | "alive_no_kv" | "dead" | "no_hands"
  registers: [registry],
});

// ─── In-flight sandbox recovery: the destroy decision ─────────────────
// Recovery takes one of a few actions per attempt, and until these existed
// none of them were visible: a fleet where every attempt only renews the
// transport because the container is alive, and one where every attempt is
// stalling on an unreachable control plane, both showed up only as sessions
// that stopped making progress. The probe counter says what the data plane
// answered; the decision counter says what was done about it.
const sandboxContainerProbeTotal = new Counter({
  name: "claw_brain_sandbox_container_probe_total",
  help: "Data-plane exec probes of a sandbox container, by verdict and evidence.",
  // The reason is on the counter because "unknown" alone does not say what to
  // fix: an unreadable KV bucket, a Router throwing and a probe that timed out
  // are three different outages behind one verdict. Both label domains are
  // closed unions in sandbox/container-probe.ts, so this is ~30 series at most.
  labelNames: ["verdict", "reason"] as const,
  registers: [registry],
});

const sandboxContainerProbeDuration = new Histogram({
  name: "claw_brain_sandbox_container_probe_duration_seconds",
  help: "Wall-clock of one container probe, including the control-plane call.",
  // Bucketed around the probe's own 8s ceiling: the interesting question is how
  // much of a tool batch the probe is eating, and the tail is capped by design.
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8],
  labelNames: ["verdict"] as const,
  registers: [registry],
});

const sandboxRecoveryDecisionTotal = new Counter({
  name: "claw_brain_sandbox_recovery_decision_total",
  help: "What in-flight sandbox recovery did once the probe answered.",
  labelNames: ["decision"] as const,
  registers: [registry],
});

const resumeWorkspaceModeTotal = new Counter({
  name: "claw_brain_resume_workspace_mode_total",
  help: "Resume path distribution; SLO-1a/b are derived from this counter.",
  labelNames: ["mode"] as const,
  // mode: "sandbox_reuse" | "workspace_restore" | "no_data_turn0" | "skip_no_ckpt"
  registers: [registry],
});

const workspaceRestoreTotal = new Counter({
  name: "claw_brain_workspace_restore_total",
  help: "Restores of a new sandbox's /workspace from the session's S3 prefix, by result. A failed one holds every later prune of that sandbox.",
  labelNames: ["result"] as const, // "ok" | "failed"
  registers: [registry],
});

const taskRedeliveryTotal = new Counter({
  name: "claw_brain_task_redelivery_total",
  help: "NATS task redeliveries observed by this brain pod.",
  labelNames: ["has_checkpoint"] as const, // "true" | "false"
  registers: [registry],
});

// ─── Event-loop / pod-health (NP0-3) ──────────────────────────────────
// Updated by brain/src/infra/watchdog.ts via its own setInterval(1s) tick;
// fully decoupled from any session keepalive so a single healthy session
// cannot mask a stuck pod (the v2.8 design flaw this metric was renamed
// to fix). Healthy steady state oscillates 0–2. > 10 = event-loop lag;
// > 60 = pod hung, INV-13 NATS lock at imminent risk of expiry.
const watchdogLastTickAgeSeconds = new Gauge({
  name: "claw_brain_watchdog_last_tick_age_seconds",
  help: "Seconds since the pod-level watchdog setInterval(1s) tick fired. "
      + "Healthy: 0–2. >10: event loop lag. >60: pod hang (INV-13 broken).",
  registers: [registry],
});

// ─── agent_done delivery health ───────────────────────────────────────
// A result that cannot be delivered holds its task's JetStream message (and on
// a claimed doorbell, its row) until it lands or is given up on, so these three
// say whether results are flowing: every failed attempt by HTTP status (or
// "network"), how many attempts in a row have failed on this pod with no
// success between them, and how long the oldest undelivered result has been
// waiting. A result the API refused outright is quarantined and counted.
const agentDoneFailuresTotal = new Counter({
  name: "claw_brain_agent_done_failures_total",
  help: "agent_done callback attempts that did not succeed, by HTTP status or \"network\".",
  labelNames: ["status"] as const,
  registers: [registry],
});
let agentDoneConsecutive = 0;
new Gauge({
  name: "claw_brain_agent_done_consecutive_failures",
  help: "agent_done callback attempts that have failed in a row on this pod since the last one that succeeded.",
  registers: [registry],
  collect() { this.set(agentDoneConsecutive); },
});
const agentDoneQuarantinedTotal = new Counter({
  name: "claw_brain_agent_done_quarantined_total",
  help: "Task results the API refused to store, set aside with a durable record instead of being redelivered, by reason.",
  labelNames: ["reason"] as const,
  registers: [registry],
});
/**
 * Results this pod is trying to deliver, by task, since when.
 *
 * `seenMs` lets an entry be forgotten once nothing has tried it for a while: a
 * nak hands the message to whichever replica pulls it next, so the pod that
 * last failed it may never hear how it ended.
 */
const agentDonePending = new Map<string, { sinceMs: number; seenMs: number }>();
export const AGENT_DONE_PENDING_FORGET_MS = 10 * 60_000;
new Gauge({
  name: "claw_brain_agent_done_oldest_pending_seconds",
  help: "Age of the oldest task result this pod has tried and not yet delivered or quarantined; 0 when none.",
  registers: [registry],
  collect() { this.set(oldestAgentDonePendingSeconds()); },
});

export function oldestAgentDonePendingSeconds(now = Date.now()): number {
  let oldest = now;
  for (const [taskId, entry] of agentDonePending) {
    if (now - entry.seenMs > AGENT_DONE_PENDING_FORGET_MS) {
      agentDonePending.delete(taskId);
      continue;
    }
    oldest = Math.min(oldest, entry.sinceMs);
  }
  return Math.max(0, (now - oldest) / 1000);
}

export function agentDoneConsecutiveFailures(): number {
  return agentDoneConsecutive;
}

// The brain's own poison guard firing, one delivery before NATS would have
// dropped the task. Split by reason because the two demand opposite responses:
// "max_retries_exceeded" is a task that keeps failing and wants a root cause,
// while "lock_contention_exhausted" is a healthy task killed by a queue --
// its siblings are holding locks longer than the redelivery budget can
// outlast, and the fix is capacity or lock granularity, not the task.
const taskPoisonDiscardedTotal = new Counter({
  name: "claw_brain_task_poison_discarded_total",
  help: "Tasks resolved and discarded by the brain's poison guard, by reason.",
  labelNames: ["reason"] as const, // TerminalRefusalReason
  registers: [registry],
});

// The guard declining to resolve a task it cannot prove is poisoned. Counted
// because the causes are otherwise invisible and mean different things:
// "unknown_holder" is a pre-seq lock during a rolling upgrade and must fall to
// zero once the old pods are gone, "probe_failed" is the lock read itself
// failing and points at NATS rather than at any task, and
// "already_running_final" is a message deliberately left unsettled on its last
// delivery -- correct, since the running handler owns the ack, but the one
// case where a handler dying takes the task with it and nothing else notices.
const taskPoisonDeferredTotal = new Counter({
  name: "claw_brain_task_poison_deferred_total",
  help: "Deliveries the poison guard declined to resolve, by cause.",
  labelNames: ["cause"] as const,
  registers: [registry],
});

// The guard reached its last delivery and still could not hand the task off,
// so the message was terminated with the session left marked running. This is
// the residual silent drop -- the guard cannot resolve a task when the
// resolution path is what is broken -- and the only signal that it happened.
// Any increment is a stuck session needing manual closure, and points at the
// emitter or the task callback rather than at the task.
const taskPoisonUnresolvedTotal = new Counter({
  name: "claw_brain_task_poison_unresolved_total",
  help: "Tasks the poison guard abandoned because the terminal handoff kept failing.",
  labelNames: ["reason"] as const, // TerminalRefusalReason
  registers: [registry],
});

const deliveryRefusedTotal = new Counter({
  name: "claw_brain_delivery_refused_total",
  help: "Deliveries this pod handed back without running, by reason.",
  labelNames: ["reason"] as const, // "surplus" | "drain"
  registers: [registry],
});

const doorbellDeclinedTotal = new Counter({
  name: "claw_brain_doorbell_declined_total",
  help: "Doorbells this pod acked without claiming, by reason.",
  labelNames: ["reason"] as const, // DoorbellDeclineReason
  registers: [registry],
});

const doorbellClaimOutcomeTotal = new Counter({
  name: "claw_brain_doorbell_claim_outcome_total",
  help: "Wire-side doorbell claim attempts by outcome.",
  labelNames: ["outcome"] as const, // "miss" | "terminated"
  registers: [registry],
});

const gateInflight = new Gauge({
  name: "claw_brain_gate_inflight",
  help: "Tasks holding an execution slot on this pod.",
  registers: [registry],
});

const gateQueued = new Gauge({
  name: "claw_brain_gate_queued",
  help: "Deliveries on this pod waiting for an execution slot.",
  registers: [registry],
});

const gateParked = new Gauge({
  name: "claw_brain_gate_parked",
  help: "Runs on this pod waiting on something external, holding a sandbox and no slot.",
  registers: [registry],
});

const deliveriesHeld = new Gauge({
  name: "claw_brain_deliveries_held",
  help: "Deliveries this pod has taken responsibility for and not yet settled.",
  registers: [registry],
});

/**
 * Why a task was resolved without ever running it.
 *
 * Shared with task-runner so the metric label and the failure recorded on the
 * row cannot describe different things. `workspace_unbound` differs from the
 * other two in kind: they mean the task was tried and kept failing, this one
 * means it was never eligible to be tried.
 */
export type TerminalRefusalReason =
  | "max_retries_exceeded"
  | "lock_contention_exhausted"
  | "workspace_unbound";

/**
 * Label domain of claw_brain_session_cleanup_incomplete_total.
 *
 * The teardown's own reasons, plus the two only the caller can produce: `threw`
 * for an exception on the way through, `unknown` for an incomplete result that
 * named none. Derived from the destroy union rather than restated, so a reason
 * added there reaches this metric instead of quietly going unlabelled, and a
 * typo cannot invent a series nobody is scraping. NonNullable because `reason`
 * is optional there, and `undefined` would widen to an empty label here.
 */
export type SessionCleanupIncompleteReason =
  | NonNullable<SessionDestroyResult["reason"]>
  | "threw"
  | "unknown";

// A session teardown that could not confirm it removed everything, and so
// handed the session to the idle-reclaim path instead. Not a leak on its own --
// the sweeper reclaims the clusters on its next pass and the control-plane's
// idle GC takes the pod -- but it means a delete did not do its job directly.
// Steady state is 0; a sustained rate points at SaFE trouble.
const sessionCleanupIncompleteTotal = new Counter({
  name: "claw_brain_session_cleanup_incomplete_total",
  help: "Session teardowns left to the idle-reclaim path, by reason.",
  labelNames: ["reason"] as const,
  registers: [registry],
});

// The approval summary's own model (HITL_SUMMARY_MODEL) was refused by the gateway for the run's key.
// The card goes out without a summary; this is how an operator learns that some users' keys cannot call
// the model that was configured. Steady state is 0.
const approvalSummaryModelRefusedTotal = new Counter({
  name: "claw_brain_approval_summary_model_refused_total",
  help: "Runs whose approval-summary model the gateway refused for the run's key, by HTTP status.",
  labelNames: ["status"] as const,
  registers: [registry],
});

// An explore/readonly sub-agent's default model (SUB_AGENT_EXPLORE_MODEL), which the call did not ask
// for, was refused by the gateway for the run's key; the sub-agent ran on the run's own model instead.
// Steady state is 0: anything else means some keys cannot reach the configured default.
const subagentDefaultModelRefusedTotal = new Counter({
  name: "claw_brain_subagent_default_model_refused_total",
  help: "Sub-agents whose default model the gateway refused for the run's key, rerun on the run's model, by HTTP status.",
  labelNames: ["status"] as const,
  registers: [registry],
});

// A turn the run's own model refused before writing anything was asked again on MODEL_REFUSAL_FALLBACK_MODEL.
// "answered": the run went on, on that model. After the others it ended as it does without the setting:
// "refused", that model refused too; "empty", it wrote nothing; "failed", it could not be called (unknown to the
// gateway, not allowed for the run's key, rate limited, or cut off or overloaded in every attempt a turn gets). A
// steady "failed" means the setting names a model that some keys cannot reach.
const modelRefusalFallbackTotal = new Counter({
  name: "claw_brain_model_refusal_fallback_total",
  help: "Turns the run's model refused that were asked again on the fallback model, by refusal category and outcome.",
  labelNames: ["category", "outcome"] as const,
  registers: [registry],
});

// A call that `requires_approval` held and the same server's `auto_approve` released, so it ran
// without a decision. No labels, on purpose: neither the tool name (a model can invent any) nor the
// allowlist entry or server name (a request can carry its own spec) is bounded, and either would
// mint a series per turn. The entry that released the call is in the `hitl.policy_allow` log line.
const hitlPolicyAllowTotal = new Counter({
  name: "claw_hitl_policy_allow_total",
  help: "Held tool calls released by an auto_approve allowlist.",
  registers: [registry],
});

// ─── Keepalive idle reclaim: destroys and the holds that refused them ─
// A destroy from the jobs probe used to need one reading; now it needs several
// agreeing ones and a quiet window after any failure. The pair says how often
// each kind of evidence destroyed a sandbox and how often an unconfirmed
// reading was held back -- a fleet of holds after a node-agent restart is the
// event this exists for.
const keepaliveReclaimTotal = new Counter({
  name: "claw_brain_keepalive_reclaim_total",
  help: "Sandboxes destroyed by keepalive idle reclaim, by the evidence that authorised it.",
  // reason: "idle_empty" | "instance_replaced" | "terminal" | "absent"
  labelNames: ["reason"] as const,
  registers: [registry],
});
const keepaliveReclaimHeldTotal = new Counter({
  name: "claw_brain_keepalive_reclaim_held_total",
  help: "Destructive jobs-probe readings keepalive held back, by reading and hold.",
  // hold: "awaiting_confirmation" | "recent_probe_failure" | "recent_positive_count"
  labelNames: ["reason", "hold"] as const,
  registers: [registry],
});

// ─── Identity client ───────────────────────────────────────────────────
// What the shared identity client reports about itself (@claw/utils, identity/).
// `op` and `result` are closed unions in the client, so none of these can grow a
// series per credential or per user. Absent while the client is off: the
// counters only move once something asks it a question.
const identityCacheTotal = new Counter({
  name: "claw_identity_cache_total",
  help: "Identity client lookups by operation and how the cache answered them: hit, hit_negative, miss, coalesced.",
  labelNames: ["op", "result"] as const,
  registers: [registry],
});
// The one to alert on: an answer served from an expired entry because the
// identity provider could not be asked. A sustained rate is an outage.
const identityStaleServedTotal = new Counter({
  name: "claw_identity_stale_served_total",
  help: "Identity answers served stale because the provider could not be asked (stale_if_error).",
  labelNames: ["op"] as const,
  registers: [registry],
});
const identityUpstreamTotal = new Counter({
  name: "claw_identity_upstream_total",
  help: "Calls made to the identity provider, by operation and outcome.",
  labelNames: ["op", "outcome"] as const,
  registers: [registry],
});
const identityUpstreamSeconds = new Histogram({
  name: "claw_identity_upstream_duration_seconds",
  help: "Wall-clock time of calls to the identity provider, by operation.",
  labelNames: ["op"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});
const identityClientEnabled = new Gauge({
  name: "claw_identity_client_enabled",
  help: "1 when the identity client is configured on in this process, set once at startup.",
  registers: [registry],
});

// ─── Decision models (@claw/utils, decision/) ─────────────────────────
// What the shared decision runtime reports. `path` tells a call to the decision model from the existing path it is
// compared with, so one query gives calls, time and tokens side by side. `scenario`, `path`, `outcome` and `kind` are
// closed unions; `model` is a name from configuration (the decision model, the existing path's model), never a request's.
// Nothing is recorded while DECISION_MODEL is blank.
const decisionCallsTotal = new Counter({
  name: "claw_decision_calls_total",
  help: "Decision model calls and the existing path's judgements, by scenario, model, path and outcome (ok or the failure reason).",
  labelNames: ["scenario", "model", "path", "outcome"] as const,
  registers: [registry],
});
const decisionDurationSeconds = new Histogram({
  name: "claw_decision_duration_seconds",
  help: "Wall-clock time of a decision model call or of the existing path's judgement, by scenario, model and path.",
  labelNames: ["scenario", "model", "path"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 240],
  registers: [registry],
});
const decisionTokensTotal = new Counter({
  name: "claw_decision_tokens_total",
  help: "Tokens a decision model call or the existing path's judgement used, by scenario, model, path and kind (input, output).",
  labelNames: ["scenario", "model", "path", "kind"] as const,
  registers: [registry],
});
const decisionShadowTotal = new Counter({
  name: "claw_decision_shadow_total",
  help: "Shadow comparisons of the decision model with the existing path, by scenario, model and agreement (agree, disagree).",
  labelNames: ["scenario", "model", "agreement"] as const,
  registers: [registry],
});

export const metrics = {
  /** Handed to the identity client at construction; see @claw/utils identity/. */
  identity: {
    onCache(op, result): void {
      identityCacheTotal.inc({ op, result });
    },
    onStaleServed(op): void {
      identityStaleServedTotal.inc({ op });
    },
    onUpstream(op, outcome, seconds): void {
      identityUpstreamTotal.inc({ op, outcome });
      identityUpstreamSeconds.observe({ op }, seconds);
    },
  } satisfies IdentityMetrics,
  /** Handed to the decision runtime at construction; see @claw/utils decision/. */
  decision: {
    onCall({ scenario, model, path, outcome, seconds, inputTokens, outputTokens }): void {
      decisionCallsTotal.inc({ scenario, model, path, outcome });
      decisionDurationSeconds.observe({ scenario, model, path }, seconds);
      decisionTokensTotal.inc({ scenario, model, path, kind: "input" }, inputTokens);
      decisionTokensTotal.inc({ scenario, model, path, kind: "output" }, outputTokens);
    },
    onShadowCompared(scenario, model, agreed): void {
      decisionShadowTotal.inc({ scenario, model, agreement: agreed ? "agree" : "disagree" });
    },
  } satisfies DecisionMetrics,
  setIdentityClientEnabled(enabled: boolean): void {
    identityClientEnabled.set(enabled ? 1 : 0);
  },
  /** One platform-default item resolved, skipped or failed. */
  onPlatformDefault(kind: "skill" | "mcp" | "config", outcome: "ok" | "failed" | "skipped", reason: string): void {
    platformDefaultTotal.inc({ kind, outcome, reason });
  },
  /** One judge call of a citation check (`tools/cite-check.ts`): answered, answered on its retry, or no answer after it. */
  onCiteCheckJudge(outcome: "answered" | "answered_on_retry" | "no_answer"): void {
    citeCheckJudgeTotal.inc({ outcome });
  },
  /** The verdicts of one checked report's statements. */
  onCiteCheckStatements(supported: number, unverified: number, unchecked: number, thin = 0): void {
    if (supported) citeCheckStatementsTotal.inc({ verdict: "supported" }, supported);
    if (unverified) citeCheckStatementsTotal.inc({ verdict: "unverified" }, unverified);
    if (unchecked) citeCheckStatementsTotal.inc({ verdict: "not_checked" }, unchecked);
    if (thin) citeCheckStatementsTotal.inc({ verdict: "too_little" }, thin);
  },
  /** One skill staged for a turn: `outcome` says whether its files were downloaded. */
  onSkillStage(source: "plugin" | "tool", outcome: "hit" | "joined" | "downloaded"): void {
    skillStageTotal.inc({ source, outcome });
  },
  /** A chat whose prompt carries a progressive platform-skill list. */
  onPlatformDefaultChat(listChars: number): void {
    platformDefaultChatsTotal.inc();
    platformSkillListChars.observe(listChars);
  },
  /** The agent read a platform-default skill's SKILL.md. */
  onPlatformSkillRead(skill: string): void {
    platformSkillReadTotal.inc({ skill });
  },
  /** A turn whose prompt lists personal skills: how long the list is, how many it holds and how many it left out. */
  onUserSkillList(role: "worker", listChars: number, listed: number, truncated: number): void {
    userSkillListedChars.observe({ role }, listChars);
    userSkillListedTotal.inc({ role }, listed);
    if (truncated > 0) userSkillTruncatedTotal.inc({ role }, truncated);
  },
  /** The model read a personal skill's SKILL.md (`ok`), or asked for one that is gone or changed (`not_found`) or could not be had (`failed`). */
  onUserSkillRead(role: "worker", outcome: "ok" | "not_found" | "failed"): void {
    userSkillReadTotal.inc({ role, outcome });
  },
  /** One personal skill fetched from the API (`fetched`, `changed`, `not_found`, `failed`) or written into a sandbox (`written`, `write_failed`). */
  onUserSkillStaged(outcome: "fetched" | "changed" | "not_found" | "failed" | "written" | "write_failed"): void {
    userSkillStagedTotal.inc({ outcome });
  },
  /** One lazy write of platform-default skills into a sandbox. */
  onPlatformSkillLazyWrite(outcome: "ok" | "failed", elapsedSec: number, coldSandbox: boolean): void {
    platformSkillLazyWriteTotal.inc({ outcome, cold_sandbox: coldSandbox ? "true" : "false" });
    platformSkillLazyWriteDuration.observe(elapsedSec);
  },
  /** One sandbox destroyed by keepalive idle reclaim. */
  onKeepaliveReclaim(reason: "idle_empty" | "instance_replaced" | "terminal" | "absent"): void {
    keepaliveReclaimTotal.inc({ reason });
  },
  /** One destructive jobs-probe reading held back pending confirmation. */
  onKeepaliveReclaimHeld(reason: "idle_empty" | "instance_replaced", hold: string): void {
    keepaliveReclaimHeldTotal.inc({ reason, hold });
  },
  /** One park site that could not park under a key the ledger knows. */
  onParkKeyUnusable(site: string, reason: "absent" | "untracked"): void {
    parkKeyUnusableTotal.inc({ site, reason });
  },

  /** One foreground bash command stopped at its granted second. */
  onBashForegroundTimeout(clamped: boolean): void {
    bashForegroundTimeoutTotal.inc({ clamped: clamped ? "true" : "false" });
  },

  /**
   * One LLM turn's cache accounting.
   *
   * `reported` says which numbers this provider can actually speak to. A kind
   * it cannot report emits NO series rather than a zero one: an absent series
   * reads as "we cannot see this", while a series pinned at 0 is a lie a
   * dashboard averages. The OpenAI path never assigns cache_create, and that
   * structural zero presented as an observation is precisely the shape of the
   * failure this whole metric exists to catch.
   */
  onLlmTurnCache(input: {
    /** Wire protocol that produced these numbers. Not decoration: the two
     *  shapes differ in what they report at all -- cache writes, and the TTL
     *  split -- so these counters mean different things on each. */
    provider: "anthropic" | "openai";
    inputTokens: number;
    outputTokens: number;
    cacheRead: number;
    cacheCreate: number;
    breakpointsSent: number;
    enabled: boolean;
    reported: ReadonlyArray<"cache_read" | "cache_create">;
    createdEphemeral5m?: number;
    createdEphemeral1h?: number;
  }): void {
    const provider = input.provider;
    llmTokensTotal.inc({ kind: "input", provider }, input.inputTokens);
    llmTokensTotal.inc({ kind: "output", provider }, input.outputTokens);
    if (input.reported.includes("cache_read")) {
      llmTokensTotal.inc({ kind: "cache_read", provider }, input.cacheRead);
    }
    if (input.reported.includes("cache_create")) {
      llmTokensTotal.inc({ kind: "cache_create", provider }, input.cacheCreate);
    }
    // Split the write by lifetime when the gateway said; otherwise record it
    // as unreported rather than inventing a bucket for it.
    if (input.createdEphemeral5m !== undefined || input.createdEphemeral1h !== undefined) {
      if (input.createdEphemeral5m) llmCacheWriteTokensTotal.inc({ ttl: "5m", provider }, input.createdEphemeral5m);
      if (input.createdEphemeral1h) llmCacheWriteTokensTotal.inc({ ttl: "1h", provider }, input.createdEphemeral1h);
    } else if (input.cacheCreate > 0 && input.reported.includes("cache_create")) {
      llmCacheWriteTokensTotal.inc({ ttl: "unreported", provider }, input.cacheCreate);
    }
    llmCacheBreakpointsSent.observe(input.breakpointsSent);
    // Observed behaviour first, our configuration second. A backend that
    // caches on its own -- genuine OpenAI does -- serves a hit on a turn where
    // we sent no markers, and calling that "off" while the same turn
    // increments cache_read said two contradictory things about one request.
    // "off" now means only "we sent nothing and nothing came back".
    // A miss has to be something the response SAID. Both cache numbers default
    // to zero, so a turn whose usage never arrived produced exactly the digits
    // of a genuine miss -- counted as one, it moves a hit-rate denominator on
    // the strength of a measurement that was never taken.
    //
    // And a backend that caches on its own reports a zero read on the turns it
    // does not hit. Calling those "off" while its hits count as "hit" leaves a
    // ratio whose denominator excludes every miss, i.e. a hit rate that can
    // only ever read 100%.
    const spoke = input.reported.includes("cache_read") || input.reported.includes("cache_create");
    const state = input.cacheRead > 0
      ? "hit"
      : input.cacheCreate > 0
        ? "write"
        : spoke
          ? "miss"
          : input.enabled
            ? "unreported"
            : "off";
    llmCacheTurnsTotal.inc({ state, provider });
  },
  /**
   * The gap is always a real measurement now: the timestamp it is taken
   * from survives a redelivery inside the checkpoint, so a resume no longer
   * needs a bucket meaning "we could not measure this".
   * A run redelivered onto another pod builds a fresh AgentLoop, so the
   * in-process "when did we last use the cache" clock is unset and the
   * detector's guard drops the turn -- which is how the single most expensive
   * class of loss stayed invisible: on a long conversation the whole prompt is
   * rewritten on the first turn back, which is the largest single bill any one
   * turn can produce. Counting it under a time bucket would be a lie about
   * what was measured; counting it not at all was worse.
   */
  onCacheEntryLost(gap: "over_ttl" | "under_ttl"): void {
    cacheEntryLostTotal.inc({ gap });
  },
  onPromptSizeUnknown(): void {
    promptSizeUnknownTotal.inc();
  },
  onLlmCacheDisabled(): void {
    llmCacheDisabledTotal.inc();
  },
  /** Replayed tool-call inputs rewritten into objects before reaching the model. */
  onToolInputRepaired(stage: "wire" | "retry", count: number): void {
    if (count > 0) llmToolInputRepairedTotal.inc({ stage }, count);
  },
  /** The endpoint refused a tool call's arguments; what the sanitizing retry did. */
  onToolArgsRejected(outcome: "retried" | "nothing_to_repair"): void {
    llmToolArgsRejectedTotal.inc({ outcome });
  },
  /** Whether compaction still fires. Moving its trigger without this is a
   *  behaviour change nobody can see. */
  onCompaction(result: "compacted" | "noop" | "failed"): void {
    compactionTotal.inc({ result });
  },
  onSandboxStart(outcome: "ok" | "error", elapsedSec: number): void {
    sandboxStartTotal.inc({ outcome });
    sandboxStartDuration.observe({ outcome }, elapsedSec);
  },
  onSandboxStop(outcome: "ok" | "error"): void {
    sandboxStopTotal.inc({ outcome });
  },
  onSandboxSweeperEvict(n: number): void {
    if (n > 0) sandboxSweeperEvicted.inc(n);
  },
  /**
   * A task reached a terminal state in `run()`.
   *
   * `interrupted` is separate from `failed` because run() has a branch for it
   * that means neither: the user stopped a run that was working. Folding it
   * into `failed` would make every cancellation look like a defect, and the
   * failure rate this counter exists to report would track how often people
   * change their mind. `retryable` covers everything that will be redelivered
   * -- a retryable error, a SIGTERM checkpoint, a lost lease -- because from
   * this counter's point of view they are the same event: the task did not
   * finish here and will be picked up again.
   */
  onTask(outcome: TaskOutcome, elapsedSec: number): void {
    taskTotal.inc({ outcome });
    taskDuration.observe({ outcome }, elapsedSec);
  },
  onHandsBinaryDownload(
    outcome: "ok" | "unauthorized" | "forbidden" | "not_available",
    bytes = 0,
    elapsedSec = 0,
  ): void {
    handsBinaryDownloadTotal.inc({ outcome });
    if (outcome === "ok") {
      handsBinaryDownloadBytes.inc(bytes);
      handsBinaryDownloadDuration.observe(elapsedSec);
    }
  },
  onProcessFault(kind: "unhandled_rejection" | "uncaught_exception"): void {
    processFaultTotal.inc({ kind });
  },
  onDeadHolderLockTakenOver(): void {
    deadHolderLockTakeoverTotal.inc();
  },
  onLockSelfFenced(): void {
    lockSelfFencedTotal.inc();
  },
  onLockReleaseSkipped(reason: "not_holder" | "cas_lost" | "legacy_format"): void {
    lockReleaseSkippedTotal.inc({ reason });
  },
  /**
   * A session delete could not confirm everything was removed, so the session
   * was handed to the idle-reclaim path. `reason` carries what stopped it.
   */
  onSessionCleanupIncomplete(reason: SessionCleanupIncompleteReason): void {
    sessionCleanupIncompleteTotal.inc({ reason });
  },

  onApprovalSummaryModelRefused(status: number): void {
    approvalSummaryModelRefusedTotal.inc({ status: String(status) });
  },

  onSubagentDefaultModelRefused(status: number): void {
    subagentDefaultModelRefusedTotal.inc({ status: String(status) });
  },

  onModelRefusalFallback(category: string, outcome: "answered" | "refused" | "empty" | "failed"): void {
    modelRefusalFallbackTotal.inc({ category, outcome });
  },

  /** A held call released by `auto_approve`. Unlabelled: see the counter. */
  onHitlPolicyAllow(): void {
    hitlPolicyAllowTotal.inc();
  },

  // ─── Plan Y v2 checkpoint helpers ────────────────────────────────
  onCheckpointRead(reason: "ok" | import("../tasks/checkpoint-codec.js").DecodeFailure): void {
    checkpointReadResultTotal.inc({ reason });
  },

  onCheckpointVersion(op: "read" | "write", version: number): void {
    checkpointVersionTotal.inc({ op, version: String(version) });
  },

  onCheckpointSeal(durationSec: number): void {
    checkpointSealDurationSeconds.observe(durationSec);
  },

  onCheckpointSeqRegressed(): void {
    checkpointWriteSeqRegressedTotal.inc();
  },

  onCheckpointWrite(
    kind: "turn" | "sigterm" | "post_sync",
    result: "success" | "failure",
    durationSec: number,
    payloadBytes?: number,
    serializeSec?: number,
  ): void {
    checkpointWritesTotal.inc({ kind, result });
    checkpointWriteDurationSeconds.observe({ kind }, durationSec);
    if (typeof payloadBytes === "number" && payloadBytes >= 0) {
      checkpointPayloadBytes.observe(payloadBytes);
    }
    if (typeof serializeSec === "number" && serializeSec >= 0) {
      checkpointSerializeDurationSeconds.observe(serializeSec);
    }
  },
  onCheckpointResume(
    result: "hit" | "miss_first_delivery" | "miss_redelivery"
          | "skip_expired" | "skip_invalid_version" | "miss_unexpected",
  ): void {
    checkpointResumeTotal.inc({ result });
  },
  onSigtermCheckpoint(
    durationSec: number,
    sync_result: "success" | "timeout" | "error" | "skipped",
  ): void {
    sigtermCheckpointDurationSeconds.observe({ sync_result }, durationSec);
  },
  onWorkspaceSync(
    kind: "normal" | "sigterm",
    sizeBytes: number,
    durationSec: number,
  ): void {
    workspaceSyncBytes.observe(sizeBytes);
    workspaceSyncDurationSeconds.observe({ kind }, durationSec);
  },
  onWorkspaceSyncFailure(
    kind: "normal" | "sigterm",
    reason: "timeout" | "rsync_error" | "meta_write_error" | "hands_unreachable"
      | "config_error" | "empty_workspace",
  ): void {
    workspaceSyncFailuresTotal.inc({ kind, reason });
  },
  setPendingSyncGauges(
    kind: "normal" | "sigterm",
    inflight: number,
    queued: number,
  ): void {
    pendingSyncInflight.set({ kind }, inflight);
    pendingSyncQueued.set({ kind }, queued);
  },
  onSandboxProbe(result: "alive" | "alive_no_kv" | "dead" | "no_hands"): void {
    sandboxProbeTotal.inc({ result });
  },
  onSandboxContainerProbe(
    verdict: ContainerProbeVerdict,
    reason: ContainerProbeReason,
    durationSec: number,
  ): void {
    sandboxContainerProbeTotal.inc({ verdict, reason });
    // Duration by verdict only: what this answers is how much of a tool batch
    // the probe is eating, and splitting it by reason as well would leave every
    // bucket too sparse to read.
    sandboxContainerProbeDuration.observe({ verdict }, durationSec);
  },
  onSandboxRecoveryDecision(decision: SandboxRecoveryDecision): void {
    sandboxRecoveryDecisionTotal.inc({ decision });
  },
  onResumeWorkspaceMode(
    mode: "sandbox_reuse" | "workspace_restore" | "no_data_turn0" | "skip_no_ckpt",
  ): void {
    resumeWorkspaceModeTotal.inc({ mode });
  },
  onWorkspaceRestore(result: "ok" | "failed"): void {
    workspaceRestoreTotal.inc({ result });
  },
  onTaskRedelivery(has_checkpoint: "true" | "false"): void {
    taskRedeliveryTotal.inc({ has_checkpoint });
  },
  onResumeNoticeFiltered(): void {
    resumeNoticeFilteredTotal.inc();
  },
  /** An attempt at delivering `taskId`'s result is starting; `sinceMs` is when the result was first stored. */
  onAgentDonePending(taskId: string | undefined, sinceMs?: number, now = Date.now()): void {
    if (!taskId) return;
    const prior = agentDonePending.get(taskId);
    const since = Math.min(prior?.sinceMs ?? now, sinceMs ?? now);
    agentDonePending.set(taskId, { sinceMs: since, seenMs: now });
  },
  onAgentDoneFailedAttempt(status: string): void {
    agentDoneFailuresTotal.inc({ status });
    agentDoneConsecutive++;
  },
  onAgentDoneDelivered(taskId: string | undefined): void {
    agentDoneConsecutive = 0;
    if (taskId) agentDonePending.delete(taskId);
  },
  /** Given up on without a delivery (refused, then quarantined): no longer pending, and not a success. */
  onAgentDoneSettled(taskId: string | undefined): void {
    if (taskId) agentDonePending.delete(taskId);
  },
  onAgentDoneQuarantined(reason: "refused"): void {
    agentDoneQuarantinedTotal.inc({ reason });
  },
  onTaskPoisonDiscarded(reason: TerminalRefusalReason): void {
    taskPoisonDiscardedTotal.inc({ reason });
  },
  onTaskPoisonUnresolved(reason: TerminalRefusalReason): void {
    taskPoisonUnresolvedTotal.inc({ reason });
  },
  onTaskPoisonDeferred(
    cause: "already_running" | "already_running_final" | "unknown_holder" | "probe_failed",
  ): void {
    taskPoisonDeferredTotal.inc({ cause });
  },
  onDeliveryRefused(reason: "surplus" | "drain"): void {
    deliveryRefusedTotal.inc({ reason });
  },
  onDoorbellDeclined(reason: DoorbellDeclineReason): void {
    doorbellDeclinedTotal.inc({ reason });
  },
  onDoorbellClaimOutcome(outcome: "miss" | "terminated"): void {
    doorbellClaimOutcomeTotal.inc({ outcome });
  },
  setDeliveryGauges(state: {
    inflight: number;
    queued: number;
    parked: number;
    held: number;
  }): void {
    gateInflight.set(state.inflight);
    gateQueued.set(state.queued);
    gateParked.set(state.parked);
    deliveriesHeld.set(state.held);
  },
};

// ─── Intentionally NOT implemented (design Gap-1, NP1-1) ─────────────
//
// Plan Y v2 §12.1/§13.1's `claw_brain_session_state_dropped_total` counter
// and `trackSessionStateSize` helper assumed a long-lived per-session state
// cache to evict; brain is actually stateless (no such cache), so both are
// intentionally omitted here — add them back if a future refactor
// introduces one.

// Direct gauge handle for the watchdog timer (brain/src/infra/watchdog.ts).
// Exported separately so the watchdog module does not need to go through
// the helper object and can update the gauge from inside a setInterval
// callback without an extra layer of indirection.
export { watchdogLastTickAgeSeconds };
