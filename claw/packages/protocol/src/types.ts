// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { RunTimeReport } from "./run-time.js";

import type { EnvironmentTopology } from "./topology.js";
import type { SessionRepo } from "./session-repo.js";
import type { CodeChangeTurn } from "./code-change.js";
import type { SandboxPlacement } from "./sandbox-placement.js";

/** The reasoning efforts every provider Brain speaks to accepts under the same name. */
export const REASONING_EFFORTS = ["low", "medium", "high"] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];

export function isReasoningEffort(v: unknown): v is ReasoningEffort {
  return typeof v === "string" && (REASONING_EFFORTS as readonly string[]).includes(v);
}

/** Conversation message for LLM API. */
export interface Message {
  role: "user" | "assistant" | "system";
  content: string | Array<Record<string, unknown>>;
}

/**
 * Task execution mode (see task-design.md §7).
 *
 *   - "llm"    classic agent loop driven by an LLM
 *   - "script" predefined tool sequence, no LLM invocations
 *   - "app"    a hosted application run under an AppManifest (see app-manifest.ts)
 *
 * Note: the virtual DAG root row uses `mode='dag'` at the DB layer but is never
 * dispatched to Brain, so we do not list it here.
 */
export type TaskMode = "llm" | "script" | "app";

/**
 * Sandbox specification rendered by Backend Dispatcher and shipped to Brain
 * verbatim (task-design.md §9.3). Brain never queries plugin tables to derive
 * image / resources / handle relationships -- everything lives in this struct.
 *
 *   - "none"        no sandbox; only backend-scope tools are callable
 *   - {handle, ...} create a fresh sandbox and register it under `handle`
 *                   in `DagHandleMap[dag_root_task_id]`
 *   - {use}         reuse an upstream sandbox previously registered as `use`
 */
export type SandboxSpec =
  | "none"
  | SandboxSpecCreate
  | SandboxSpecUse;

export interface SandboxSpecCreate {
  /** Logical name used to register the sandbox in DagHandleMap. */
  handle: string;
  /** Container image (already resolved to a concrete tag by Backend). */
  image: string;
  /** k8s-style resource requests: amd.com/gpu / cpu / memory / ephemeral-storage. */
  resources?: Record<string, string>;
  /** Optional sha256 allow-list; only honoured for platform-trust DAGs. */
  image_digest_allowlist?: string[];
  /** Sandbox idle TTL hint forwarded to SaFE. */
  ttl_sec?: number;
  /**
   * Max wall-clock RUNNING lifetime of the workload, in seconds, forwarded to
   * SaFE. This is the running budget ONLY: SaFE counts it from Status.StartTime,
   * which it writes the first time the workload is Running (not at dispatch). So
   * time spent Pending waiting for resources, or starting its pods, is never
   * charged against it. The Pending/queue wait is
   * bounded separately by SANDBOX_PENDING_TIMEOUT_SECONDS (Brain config), which
   * fails the message with reason `sandbox_pending_timeout` if it never starts.
   */
  timeout?: number;
  /**
   * Extra env vars baked into the sandbox at create time. Stored in the SaFE
   * workload, whose env SaFE returns to every caller allowed to read it: a
   * name or value that looks like a credential is withheld from the workload
   * and reaches the sandbox only at bootstrap (and an app only with its start
   * command), so it is not there for an image entrypoint. Put no secret here
   * under another name.
   */
  env?: Record<string, string>;
  /** Extra labels merged into the SaFE workload (Sweeper consistency keys). */
  labels?: Record<string, string>;
}

export interface SandboxSpecUse {
  /** Name of an existing sandbox handle in DagHandleMap (created by upstream). */
  use: string;
}

/**
 * A single step in `mode=script` execution (task-design.md §7.3).
 *
 * `arguments` may contain `${captures.X}` / `${prev.captures.X}` runtime
 * template references that Brain expands on the fly with the in-memory
 * `captures` map; all other `${...}` placeholders are expanded by Backend
 * at dispatch time and arrive as literals.
 */
export interface ScriptStep {
  /** Tool name registered in the `tools` table. */
  name: string;
  arguments?: Record<string, unknown>;
  /** Per-step soft timeout in seconds; defaults to 300 when omitted. */
  timeout_sec?: number;
  /**
   * Behaviour when this step throws or returns `{error: ...}`:
   *
   *   - "abort"          (default) terminate the task with `script_step_failed`
   *   - "continue"       record the error and proceed to next step
   *   - "wait_external"  pause the task in `waiting_external`; ExternalResolver
   *                      will resume the entire script from step 0 once the
   *                      external prerequisite reports back
   */
  on_fail?: "abort" | "continue" | "wait_external";
  /**
   * When set, the step's `stdout` (or full structured result when no stdout)
   * is written to `captures[<value>]` for downstream steps and the
   * `claw_tasks.captures` JSON column at agent_done time.
   */
  captures?: string;
  /**
   * Dispatch scope resolved by Backend admission at upsert / dispatch time.
   * Defaults to "hands" when omitted. Brain's script-runner uses this to
   * pick between the Hands MCP client and the Backend MCP HTTP RPC client
   * (task-design.md §8.2).
   */
  scope?: "hands" | "backend";
  /**
   * Run this step repeatedly until it reports done, or the bound runs out.
   *
   * A modifier on an ordinary step, deliberately, rather than a step kind of its
   * own that wraps a body. `name` stays a registered tool, so every check that
   * already reads it keeps working: DAG admission resolves the tool's scope
   * against `sandbox='none'` and refuses a backend-scope tool without
   * `trust_level='platform'`, and both of those walk the top-level array only. A
   * nested body would have slipped past both, which is a hole rather than a
   * feature to add carefully later.
   *
   * It also means the executor stays a flat loop over one array, and the runtime
   * template pass keeps rendering exactly `arguments` -- a nested body's
   * `${captures.x}` would never have been expanded, since nothing renders below
   * the top level.
   *
   * What it exists for: a run whose work outlives any single call. `wait` blocks
   * on a background shell for up to WAIT_MAX_SEC and then says the shell is still
   * running, expecting to be called again -- an agent loops, a script could not.
   * Hands work is measured in hours to days, and the per-call ceiling is there to
   * stop a half-dead sandbox holding a run open, not to bound the work.
   */
  repeat?: ScriptRepeat;
}

/**
 * When to stop repeating a step.
 *
 * Both bounds are required and neither may be unbounded. An unbounded loop in a
 * script is precisely the hang the per-call ceiling exists to prevent, and a
 * script -- unlike an agent -- has no judgement to fall back on.
 */
export interface ScriptRepeat {
  /**
   * The structured field that says the work is finished, and the value that says
   * so. `wait` reports `{ finished: true }` when its shell has exited.
   *
   * One path and one equality, not an expression language: a condition a reader
   * has to evaluate in their head is one that fails in a way nobody predicted, at
   * hour nine of a run.
   */
  until: { path: string; equals: string | number | boolean };
  /** Hard stop on attempts. The step is executed at most this many times. */
  max_attempts: number;
  /**
   * Hard stop on elapsed wall time across all attempts, in seconds.
   *
   * Separate from `max_attempts` because they bound different failures: a step
   * that returns instantly burns the attempts and stops in seconds, and one that
   * blocks for its full timeout every time needs an hour ceiling rather than an
   * attempt count nobody can convert into one.
   */
  max_seconds: number;
  /** Pause between attempts, in seconds. Defaults to none: `wait` blocks already. */
  interval_sec?: number;
}

/** Lease renewal endpoint for a run that has a row of its own. */
export interface RunLease {
  /** Full URL, so Brain needs no knowledge of how the API is addressed. */
  url: string;
  /** Bearer token scoped to this run; the same per-run token the callbacks use. */
  token: string;
  /**
   * That the worker must hold this lease before it waits for an execution slot.
   *
   * Additive: a message published before the marker existed is recognised by
   * its shape instead — a non-doorbell request carrying `run_lease` and no
   * `callback_url` — so an in-flight legacy payload still pre-leases.
   */
  accept_before_execution?: true;
}

/** What one lease POST asks of the row. */
export interface RunLeaseRequest {
  brain_id: string;
  /**
   * Which sandbox this run is holding, so the row can name it in a platform
   * kill reason instead of reporting a bare failure. Optional because a run
   * with no sandbox attached, and a Brain predating the field, both send none
   * -- the endpoint refuses a malformed value rather than inferring one.
   */
  sandbox?: { provider: "e2b" | "agent-sandbox"; handle: string };
  lease_seconds?: number;
  phase?: RunPhase;
  wait_reason?: RunWaitReason;
  waited_ms?: number;
  waits?: number;
  /**
   * That this POST is the worker's acceptance of the delivery rather than a
   * renewal of a lease it already holds. Only an acceptance may open a
   * generation, and only a caller that sends it will quote one afterwards.
   */
  accept?: true;
  /**
   * The generation the acceptance issued this worker. Omitted, never invented,
   * when the acceptance was served by an API that returned none.
   */
  run_claim?: number;
  /**
   * Which attempt this renewal speaks for, and how many the row has seen.
   *
   * Beside `run_claim` rather than instead of it: the generation fences a
   * delivery against a stale acceptance, while these fence one attempt
   * against its own successor -- `brain_id` is a pod name and cannot tell the
   * two apart.
   *
   * On the fat path the two are carried by different fields of the same body.
   * A fat delivery takes no claim, so its attempt is minted with `claim_count`
   * zero and discriminated by the delivery pair; the generation the acceptance
   * issued travels in `run_claim`. A renewal is therefore fenced on
   * `run_claim` whenever it sends one, and on the attempt's own `claim_count`
   * only when it does not -- fencing a fat holder on its attempt's zero
   * refuses it its own heartbeat.
   */
  attempt_id?: string;
  claim_count?: number;
  delivery_seq?: number;
  delivery_count?: number;
  /** The interval this tick closed. Absent on the opening one, which closed none. */
  run_time?: RunTimeReport;
}

/** What the lease endpoint answers a caller it accepted. */
/** A message that the running turn reads, as the API holds it in the queue of the session. */
export interface SteerMessage {
  id: number;
  content: string;
}

/** What `GET /v1/internal/tasks/:taskId/steer` answers: every message that waits for the turn, those it has read already included. */
export interface SteerMessagesResponse {
  ok: true;
  messages: SteerMessage[];
}

/** The field of `exec_complete` with the messages that the turn has read (`SteerMessage[]`). */
export const STEERED_FIELD = "steered";

export interface RunLeaseResponse {
  ok: true;
  status: string;
  /**
   * The row's generation. Absent from an API that predates it, which is a
   * successful acceptance carrying no generation rather than a malformed one.
   */
  claim_count?: number;
}

/**
 * Which row and which generation a completion is reporting for.
 *
 * Both additive on `exec_complete`: a completion that names neither is one
 * from a worker whose acceptance issued neither, and is admissible only while
 * the row it names is unfenced.
 */
export interface ExecCompleteRunIdentity {
  task_id?: string;
  run_claim?: number;
}

/** What a run is doing right now, as reported with each lease renewal. */
export type RunPhase = "executing" | "waiting";

/** Why a run is not executing. Waits are the whole reason A2 exists. */
export type RunWaitReason = "approval" | "background_command";

/**
 * One of the user's personal skills as a turn is told of it (`ExecuteRequest.user_skills`). The text is not here: the
 * API answers it for the turn (`POST /v1/internal/skills/read` with the session, the turn, `name` and `content_sha`).
 */
export interface UserSkillManifestEntry {
  name: string;
  version: number;
  description: string;
  /** `auto`: listed to the model. `manual`: used only when the user names it. */
  invocation: "auto" | "manual";
  /** SKILL.md and every supporting file; changes whenever any of them does. */
  content_sha: string;
  /** Where the skill came from (`chat`, `worker`, `api`, `import`, `auto`); null for one stored before it was kept. */
  origin: "chat" | "worker" | "api" | "import" | "auto" | null;
}

/** Brain task execution request (Backend Dispatcher → Brain HTTP). */
export interface ExecuteRequest {
  // ── Task identity ─────────────────────────────────────────────────────
  /** Required for task-system dispatch (Phase 4+); older API replicas without chat task-ID forwarding leave this undefined during a rolling deploy, and engines fall back to `session_id`/`message_id` for log correlation. */
  task_id?: string;
  session_id: string;
  /** Idempotency key for engine-level deduplication. */
  message_id?: string;

  // ── DAG context (absent for single-task / chat) ───────────────────────
  dag_id?: string;
  dag_node_id?: string;
  dag_root_task_id?: string;

  // ── Backend callback wiring (Phase 4+; absent for legacy chat) ────────
  /** `POST {callback_url}/agent_done` + `/event` accept Brain → Backend results. */
  callback_url?: string;
  /** Backend-side MCP JSON-RPC endpoint (scope=backend tools). */
  backend_mcp_url?: string;
  /** Bearer token Brain must send to `backend_mcp_url` and `callback_url`. */
  backend_internal_token?: string;

  /**
   * Where to renew this run's lease while it executes.
   *
   * A run's row is the authoritative record of whether it is still alive, and
   * a lease is how the row learns that: the worker renews it every few
   * seconds, and a lease that stops being renewed means the worker is gone —
   * knowable in seconds instead of waiting out a queue redelivery budget or an
   * hour-long timeout. Deliberately separate from `callback_url`, which drives
   * the run's status and triggers scheduling; renewing a lease says only that
   * a worker is still there.
   *
   * Absent for runs dispatched before this existed, and for anything without a
   * row of its own. Absent means no heartbeat, which is exactly the old
   * behaviour.
   */
  run_lease?: RunLease;

  /**
   * The workspace this run's files belong to.
   *
   * Distinct from `workspace_id`, which is the SaFE namespace the sandbox is
   * created in -- an unfortunate collision of names for two unrelated things.
   * This one identifies the files: what is restored into /workspace, synced
   * back out, and collected when nothing needs it any more.
   *
   * Absent for runs dispatched before workspaces had rows.
   */
  files_workspace_id?: string;

  /**
   * Whether the dispatcher promises that `files_workspace_id` is set.
   *
   * Exists to separate two situations a worker otherwise cannot tell apart,
   * which matters because it refuses to run in one of them and must not
   * refuse in the other:
   *
   *   - a message published by an API that predates workspace rows, so the
   *     field was never going to be there;
   *   - a message from an API that knows about workspaces and failed to bind
   *     one, which means the concurrency gate would silently fall back to a
   *     key that lets two runs write the same directory.
   *
   * Both look identical -- an absent id -- so without this flag a worker
   * either tolerates the second (silent corruption) or refuses the first
   * (every run fails until the rollout finishes). Set unconditionally by any
   * API that binds workspaces; absent means the old, tolerated case.
   */
  files_workspace_required?: boolean;

  /**
   * The code change this turn is an attempt of (`code-change.ts`), from the session's `config.code_change`. Brain puts the
   * bound repository at its commit and places its input files before the model is asked anything, and copies the patch,
   * result and verification files to the store when the loop ends. Absent for every other session.
   */
  code_change?: CodeChangeTurn;

  // ── Execution mode ────────────────────────────────────────────────────
  /** Defaults to "llm" when omitted (legacy chat path). */
  mode?: TaskMode;
  /**
   * An app run whose task was already closed (cancelled / failed) while its run row
   * was left in `finishing`: this dispatch only completes the finishing steps and
   * reports with `app_finish_done`. It never reports a terminal state of its own.
   */
  app_finish_only?: boolean;

  // ── Run budget ────────────────────────────────────────────────────────
  /**
   * ISO timestamp at which this run's active budget is exhausted, stamped by
   * the API when the task entered `preparing`.
   *
   * Brain stops itself on this and reports a terminal result, so a run that
   * outlasts its budget ends with a stated reason instead of being marked
   * failed in the database by a sweeper that cannot reach the process. Absent
   * on the legacy chat path and on rows dispatched before the column existed;
   * absent means no self-imposed limit, and the sweeper's older
   * `started_at + BRAIN_TASK_TIMEOUT_SEC` rule remains the only ceiling.
   */
  deadline_at?: string;

  // ── Sandbox provisioning (data-driven) ────────────────────────────────
  /** Rendered sandbox spec; Brain decides ensure/use/none from this field alone. Legacy chat path leaves this undefined and ships top-level `sandbox_image` / `resources` instead; Phase 4 collapses both into this single field. */
  sandbox_spec?: SandboxSpec;
  /** SaFE workspace id (== Kubernetes namespace) for SaFE workload create. */
  workspace_id?: string;
  /** SaFE platform API key for this user; Brain calls SaFE on behalf of user. */
  platform_key?: string;
  /**
   * This session acts as another user's GitHub account (`config.acting_as`), so its model reads text that strangers wrote. Brain keeps
   * using the keys of this request for its own calls (the LLM gateway, SaFE) and puts none of them in the environment of the sandbox it
   * creates: no `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `SAFE_API_KEY`. Whatever the model runs in the sandbox, it has no key to read
   * out. Nor is such a run given the deployment's platform defaults (`PLATFORM_DEFAULTS_FILE`: default MCP servers, which are called with
   * the requester's key, and default skills): it has the tools its own request names, and nothing that every session of the deployment
   * is given. It is not offered `save_memory` either (whatever `memory_enabled` says), and the API puts none of the requester's memory in
   * its prompt and saves none from it. Absent means a session like any other, as before the field existed.
   */
  withhold_sandbox_keys?: boolean;
  /**
   * `"review"`: a review one person asked another to make, run as the reviewer (the API's `review-profile.ts`). The run gets a fixed
   * profile whatever else the request carries: the review tools and the sandbox's file and shell tools only (Brain applies the same
   * allow-list again), no skills, memory, plugins, stored variables or extra MCP servers, and it is marked `withhold_sandbox_keys`. Its
   * sandbox is built in the deployment's CPU sandbox workspace (SANDBOX_CPU_NAMESPACE), never
   * a workspace the request names, a multi-node cluster's or a GPU workspace, and is created with `useWorkspaceStorage: false`, so SaFE
   * mounts neither the owner's directory nor the workspace's volumes. Absent: a session like any other.
   */
  sandbox_profile?: "review";
  /**
   * `true`: this run is not given the deployment's platform defaults (`PLATFORM_DEFAULTS_FILE`): no default MCP server is connected
   * and no default skill is listed or fetched. Everything else is as for any run: what the request itself carries (its MCP servers,
   * its plugin) is still there. The API sets it for an assistant's router and observer turns, which only route and answer and whose
   * prompt must not end with a skill list. Absent, or anything but `true`: a run like any other.
   */
  skip_platform_defaults?: boolean;
  /**
   * Once this run has called a tool that matches `sources` (a tool whose result is text other people wrote), only tools matching
   * `sources` or `allow_after` may be called for the rest of the run; any other is refused by Brain before it is run. Entries are
   * written like `tools_allowlist` (an exact name, or a prefix ending in `*`). The API sets it on an assistant's router turn that has
   * read-only tools: after it has read such a result, the turn no longer acts for the user (no review, setting or memory write).
   * `clean_failures`: the sources whose failures are said in Claw's own words only (fixed text, numbers, and the call's own
   * arguments; never a status text, body, error message, certificate field or redirect target a remote sent): a call of one of
   * these that failed read nothing and does not mark the run. A failure of any other source marks it. A call of one of these that
   * threw is told to the model as having failed, without the thrown message.
   * Under this rule the results earlier runs got from `sources` are not replayed from `history`: each is replaced with a fixed
   * placeholder, so what one turn read is not in context in the next, which can act.
   * Absent: no such rule.
   */
  read_taint?: { sources: string[]; allow_after: string[]; clean_failures?: string[] };
  /**
   * Citations (`citations.ts`). Brain keeps every source this run's lookups returned: a `web_search` result's pages, a page
   * `web_fetch` read whole, and what a server named in `source_servers` lists under `_meta["claw/sources"]` of a result (only a
   * server the API adds itself counts: `isCiteSourceServer`). A call of a tool named in `tools` (exact names) has its `sources`
   * argument (addresses, the i-th standing for `[i+1]` in its text) looked up there; the entries found go to that tool in the MCP
   * request's `_meta["claw/sources"]`, what was dropped in `_meta["claw/sources_dropped"]`. The arguments are sent as the model wrote
   * them. The API sets it on an assistant's router turn (`CLAW_ASSISTANT_CITATIONS`), for its `say`. Absent: nothing is kept or sent.
   * A page `web_fetch` read is kept only when a search or a trusted server of the run returned its address first, or it is one of
   * `user_urls`, the addresses the user wrote in the message the turn answers: reading a page confirms a source, it never adds one.
   * `link_servers` names servers whose results are JSON objects that carry their own page as `html_url` (Gitea's, for the agent
   * board), each with the address prefix its pages have: an `html_url` of a top-level object of such a result that starts with that
   * prefix is kept, as a source of kind `board`. Nothing else of the result is read for addresses.
   */
  cite?: { tools: string[]; source_servers?: string[]; user_urls?: string[]; link_servers?: Record<string, string> };
  /**
   * The tools whose `text` is a report checked against its own sources before the call goes on (a worker's `deliver_text`, by exact
   * name): every source its numbered citations name is opened with the run's `web_fetch`, a statement no opened source supports is
   * marked unverified, and only the checked text is delivered (Brain, `tools/cite-check.ts`). A text with no numbered citations
   * and list of sources is passed on unchanged.
   *
   * `revise`: when more than `unverified_ratio` of the report's cited statements are unverified, the call is refused with the
   * statements marked, nothing delivered, so the writer corrects them and delivers again; at most `rounds` times a run (Brain caps
   * it at 2), after which the delivery is made whatever the check finds (`tools/cite-revise.ts`). Absent: delivered at once.
   */
  cite_check?: { tools: string[]; revise?: { rounds: number; unverified_ratio: number } };
  /**
   * The lookups of this run whose results are log text, by exact tool name (`mcp__<server>__<tool>`), each with the argument
   * that says how many lines or entries it returns (`tail_lines`, `limit`; empty for a read that counts nothing but may carry log
   * text, such as a container's termination message). For such a call Brain lowers that argument to `lines` (and sets it when
   * the call names none), masks credential-shaped text in the answer (`redactLogSecrets` of @claw/utils) before
   * the model, an event or a log line sees it, and keeps only the last `chars` characters of an answer that is plain text
   * (`brain/src/tools/log-reads.ts`). The API sets it on an assistant's router turn that has such reads. Absent, or unreadable:
   * results are as the tools answered.
   */
  log_reads?: { tools: Record<string, string>; lines: number; chars: number };
  /**
   * Images the person sent with the message this run answers, shown to the model with the prompt, in this order. Each is a path
   * relative to the session's own files (`.uploads/<path>`, as `POST /v1/sessions/:id/upload` stored it): Brain reads it from the
   * session's object-store prefix and nowhere else, and shows it only when its bytes are a whole PNG, JPEG, GIF or WebP of at most
   * IMAGE_MAX_BYTES (images.ts); one it cannot show is named in a line instead. The API sets it on an assistant's router turn, which
   * has no sandbox to `read` an image in. Absent: the prompt is text, as before.
   */
  prompt_images?: string[];

  // ── Legacy chat fields (Phase 4 removes; do not use in new task code) ─
  /** @deprecated Use `sandbox_spec.image`. Kept for legacy chat NATS path. */
  sandbox_image?: string;
  /** @deprecated Use `sandbox_spec.resources`. Kept for legacy chat NATS path. */
  resources?: Record<string, unknown>;
  /**
   * @deprecated Use `sandbox_spec.timeout`. Kept for legacy chat NATS path.
   * Same semantics: the sandbox's max RUNNING lifetime (seconds), excluding the
   * Pending/queue wait (that is bounded by SANDBOX_PENDING_TIMEOUT_SECONDS).
   */
  timeout?: number;

  // ── mode=llm payload ──────────────────────────────────────────────────
  prompt?: string;
  history?: Message[];
  /**
   * Whether long-term memory is active for this user (deployment flag AND the
   * user's own preference). `false` means Brain must not offer save_memory.
   * Absent means an API that predates the field: the tool stays offered.
   */
  memory_enabled?: boolean;
  /**
   * Whether the platform writes skills on its own (CLAW_SKILL_AUTO_EVOLUTION_ENABLED). Brain reads it only from an
   * API that predates `user_skills_enabled`, which used this field for what that one says now.
   */
  skill_evolution_enabled?: boolean;
  /**
   * Whether the API keeps the skills this turn saves (CLAW_USER_SKILLS_ENABLED, and only in the user's own
   * conversation). Anything but `true` means Brain neither offers nor runs save_skill and the *_skill_file tools:
   * the API would drop what they write. Absent means an API that predates the field: `skill_evolution_enabled`
   * decides instead.
   */
  user_skills_enabled?: boolean;
  system_append?: string;
  rules_text?: string;
  model?: string;
  /**
   * How hard the model is asked to think on every LLM turn of this run, its sub-agents included (Anthropic: `output_config.effort`;
   * OpenAI: `reasoning_effort`). Absent means the model's own default, which is what every run had before the field. The API sets it
   * from the session's `effort`, which its creator chose (`POST /v1/sessions`, `PATCH /v1/sessions/:id`).
   */
  effort?: ReasoningEffort;
  /**
   * Tools (by full name) whose `text` argument is published while the model writes it: a `toolTextDelta` event (`tool`,
   * `actionId`, `text` so far) at most every few hundred milliseconds per call, top-level loop only. An assistant router's `say`,
   * so a channel can show the words before the turn's step ends. The call runs as before; a delta is a preview, not the message.
   * Absent: none.
   */
  stream_tool_text?: string[];
  /**
   * A tool (by full name) under which the top-level loop's own text, outside any tool call, is published while the model writes it: a
   * `toolTextDelta` event of that tool with `source: "text"`, throttled as `stream_tool_text` is, until the run first calls that tool.
   * When a tool call follows the text in the same model turn, a `toolTextVoid` (`reason: "tool_call"`, `source: "text"`) takes it back
   * and no more of the run's text is published. An assistant router's turn that ends in plain text, which the API says for it: a channel
   * can show its words as they come, as it does for a say. Absent: none.
   */
  stream_text_as?: string;
  /**
   * True: when the top-level loop uses its last allowed turn without ending (`max_turns`), the model is asked once more for a reply in
   * text only, with what it found so far, as a sub-agent always is at its cap. An assistant router's turn, whose plain text reaches the
   * person (the API delivers it as the turn's answer) where a run that ran out of turns would otherwise leave them with nothing.
   * Absent: the top-level loop ends at its cap as it always did.
   */
  report_at_turn_cap?: boolean;
  /**
   * "5m": the rolling prompt-cache markers of this run's turns (sub-agents included) are written for five minutes, the anchor keeps
   * Brain's `LLM_CACHE_TTL`. For a run nobody waits on between turns; absent, every marker is written at `LLM_CACHE_TTL`. The API sets it
   * for a session that reviews a pull request on someone's behalf.
   */
  rolling_cache_ttl?: "5m";
  /**
   * The most turns a sub-agent of this run (the `task` tool) may take, a positive integer; Brain's `SUB_AGENT_MAX_TURNS` still applies
   * when it is lower. Absent, a sub-agent is bounded as before the field. The API sets it for a session that reviews on someone's behalf.
   */
  sub_agent_max_turns?: number;
  max_turns?: number;
  llm_api_key?: string;
  /** Per-user environment variables snapshot at message creation time; Brain merges this into the sandbox podSpec.env after CLAW / SaFE / system env layers, validated against `isUserEnvKeyAllowed` on both ends (API write + Brain merge). */
  user_env?: Record<string, string>;
  /**
   * The repository this session is bound to (`config.repo` at create time).
   * Brain makes `/workspace/<name>` a working tree of it when it opens the
   * sandbox, before the conversation starts. Absent means no binding, and the run
   * is exactly what it was before the field existed.
   */
  repo?: SessionRepo;
  /**
   * Where this session's sandboxes may be scheduled (`placement` at session create). Brain sends
   * `nodeLabels` to SaFE as the workload's `customerLabels` on every sandbox it creates for the run,
   * so a sandbox rebuilt later in the session keeps the constraint. Absent means no constraint, and
   * the workload request is exactly what it was before the field existed.
   */
  placement?: SandboxPlacement;
  /** Per-session (request-level) environment variables from the POST body; highest precedence in the sandbox env merge chain, validated against `isUserEnvKeyAllowed`. */
  session_env?: Record<string, string>;
  /** Local + marketplace skills available to this task; `files` holds optional sub-files (relative path -> content) under references/, templates/, scripts/, assets/, materialized onto the sandbox fs alongside SKILL.md. */
  skills?: Record<string, {
    content: string;
    enabled: boolean;
    version?: number;
    description?: string;
    files?: Array<{ path: string; content: string; is_binary?: boolean }>;
  }>;
  /**
   * The user's personal skills this turn may use: name, version, description (at most 300 characters), invocation,
   * fingerprint and origin of each, most recently used first, and none of their text. Brain lists the `auto` ones to
   * the model and reads a skill only when it is used, from the API (`POST /v1/internal/skills/read`, keyed by
   * `content_sha`); a `manual` one is used only when the user names it. Sent only on a turn of the user's own
   * conversation (CLAW_USER_SKILLS_ENABLED; never on a review, an observer's or router's turn, a session that acts
   * as a user, or a group chat). Absent: none. Separate from `skills`, which is what a caller passes explicitly.
   */
  user_skills?: UserSkillManifestEntry[];
  /** AgentHooks attached to this task (see brain/src/agent/hooks.ts). */
  hooks?: {
    pre?: Array<{ type: "tool"; name: string; args: Record<string, unknown> }>;
    post?: Array<{ type: "tool"; name: string; args: Record<string, unknown> }>;
  };

  /**
   * This run's workspace is throwaway: do not upload it when the run ends.
   *
   * Off by default, and deliberately per-task rather than per-mode. With
   * `WORKSPACE_PERSIST_BASE` unset -- the default in code and in the shipped Helm
   * values alike -- S3 is the only durable copy of a workspace, so opting out
   * means the next sandbox in this session rehydrates without these files and the
   * file browser shows nothing for the run. That is right for a task that has
   * already delivered its output somewhere else and wrong for almost everything
   * else, which is why it is a declaration rather than a default.
   *
   * The immediate case: a long-running job uploads its own report to a presigned
   * URL of its own, so syncing the whole tree afterwards copies gigabytes a second
   * time to a prefix nobody reads.
   *
   * Note it also skips the prune, so files this run deleted stay in S3 and come
   * back on the next rehydrate. For a throwaway workspace that is nothing; for
   * anything else it is the second reason not to set this.
   */
  workspace_throwaway?: boolean;

  // ── mode=script payload ───────────────────────────────────────────────
  script?: ScriptStep[];

  // ── Tool / plugin enrichment ──────────────────────────────────────────
  /** Marketplace plugin row id this task originated from. */
  plugin_id?: number;
  /** Same `tools` array as GET /v1/plugins/:pluginId (`formatPluginRow` with enrichRefs); null when plugin missing or access denied. */
  plugin_tools?: unknown[] | null;
  /** Tool name allow-list applied on top of plugin_tools (script-mode hardening). */
  tools_allowlist?: string[];
  /**
   * Tools this run never has, each an exact tool name (`mcp__<server>__<tool>`) with what a call of it is answered: the model is not
   * offered the tool, and a call of it (a stale transcript, a sub-agent) is refused with that text and nothing runs. Held with
   * `tools_allowlist` where both are given (a tool must be allowed by the list and not denied). The API sets it on every assistant
   * turn, the router's and the workers it starts, for the tools such a session must not run whoever asks (`assistant/denied-tools.ts`).
   * Absent or empty: nothing is denied.
   */
  tools_denied?: Record<string, string>;
  /**
   * `true`: this run will almost certainly use its sandbox, so Brain starts opening it when the run starts, beside the first model
   * call, instead of when the first tool asks for it. A run that then never asks gives it back the way any run does at its end (parked
   * for the session's next message, or reclaimed if it was still being created). Brain ignores it where it opens the sandbox up front
   * anyway, where `tools_allowlist` leaves no sandbox tool, and when its own `BRAIN_SANDBOX_PRESTART` is off. The API sets it on an
   * assistant's worker turns. Absent, or anything but `true`: the sandbox opens on the first tool call, as before the field.
   */
  sandbox_prestart?: boolean;
  /**
   * How long, in milliseconds, this run waits for a person's decision on a held tool call or for the answer to an
   * `ask_user_question`, in place of Brain's `HITL_DECISION_TIMEOUT_MS` and `ASK_USER_QUESTION_TIMEOUT_MS`; the
   * `timeout_ms` of the request it announces says the same. The API sets it on the turns of an assistant's work item,
   * whose person is told on a channel and may not be looking. 0: nobody is asked in this run. A held call is refused
   * at once and no question is put; the API sets it on a read-only turn, whose credential makes no write even when a
   * person approves it. Absent, or any other value that is not a whole number from 1000 to 86400000: Brain's own
   * settings, as before the field existed.
   */
  decision_wait_ms?: number;
  /**
   * Set on a turn that a `steer` message started: Brain asks the API for the waiting `steer` messages between two steps of the turn and
   * gives them to the model (`SteerMessagesResponse`). The value says whose messages these are, by the credential they run on: those of a
   * person, or those of a service whose turns only read. Absent: the turn reads none.
   */
  steerable?: "person" | "read_only";
  /** Pass-through MCP server configs (resolved at admission time). */
  mcp_servers?: Record<string, Record<string, unknown>>;

  // ── Environment topology ──────────────────────────────────────────────
  /**
   * What this run needs beyond a sandbox: node count, per-node shape, backend.
   *
   * The declaration Brain prefers over the dispatcher flags in the prompt (see
   * protocol/topology.ts). Absent means "read the prompt", which is what every
   * caller did before this field existed.
   */
  topology?: EnvironmentTopology;

  // ── Identity / auth ───────────────────────────────────────────────────
  user_id?: string;
  /** Selected tool ids forwarded to engines (mode=llm). */
  tool_ids?: number[];
  /** Hands sidecar URL when sandbox already exists out-of-band (legacy chat). */
  hands_mcp_url?: string;
  /** Parent session ID for agent team topology. */
  parent_session_id?: string;
  /** Role name within the agent team (e.g. "researcher", "coder"). */
  team_role?: string;
}

/** Token usage accumulated across agent loop turns. */
export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_create: number;
  turns: number;
}

/** Pending skill entry from save_skill tool (Brain → API via exec_complete). */
export interface PendingSkill {
  skill_name: string;
  content: string;
  description?: string;
  /** Optional sub-files passed in one call (rare — usually added separately). */
  files?: Array<{ path: string; content: string; is_binary?: boolean }>;
  /**
   * The user's own words asking for this to be saved as a skill, copied exactly; absent when the model saves it on its own. The API saves
   * at once only when they are the user's (from a message the user sent) and do ask for a skill; anything else is kept as a draft the
   * user confirms first (`events/consumer.ts`).
   */
  request_quote?: string;
  /** `manual`: used only when the user names it, never listed to the model. Absent keeps what the skill had (`auto` for a new one). */
  invocation?: "auto" | "manual";
}

/** Sub-file mutation from add_skill_file / update_skill_file / remove_skill_file tools. */
export interface PendingSkillFileMutation {
  action: "add" | "update" | "remove";
  skill_name: string;
  file_path: string;
  /** Required for add / update; ignored for remove. */
  content?: string;
  is_binary?: boolean;
}

/** Tool call statistics from agent loop. */
export interface ToolStats {
  total_calls: number;
  error_calls: number;
  by_tool: Record<string, number>;
  /**
   * Calls of each tool that came back without an error.
   *
   * `by_tool` counts attempts and is incremented before the tool runs, so a
   * blocked, refused or failed call is indistinguishable in it from one that
   * did the work. Absent on results produced before this existed.
   */
  by_tool_ok?: Record<string, number>;
  /**
   * Of each tool that came back without an error, when its first and its last such call returned, in ms from the start of the
   * run's loop (calls of this process only: a run resumed from a checkpoint reports those since). Absent on older results.
   */
  first_ok_ms?: Record<string, number>;
  last_ok_ms?: Record<string, number>;
}

/** Artifact emitted by an executed Task (uploaded blob reference). */
export interface Artifact {
  /** Relative path inside the sandbox workspace (or logical name). */
  path: string;
  /** Resolved URL (e.g. s3:// or signed http) where the blob lives. */
  url?: string;
  content_type?: string;
  size_bytes?: number;
  sha256?: string;
}

/**
 * Reason a Brain execution stopped, reported to Backend via `agent_done`.
 *
 *   - completed              normal termination (mode=llm Stop / mode=script done)
 *   - max_turns              mode=llm hit turn budget
 *   - cancelled              Backend issued cancel during execution
 *   - error                  unrecoverable exception
 *   - wait_external          mode=script step requested wait_external resolution
 *   - script_pre_hook_blocked AgentHook PreToolUse blocked a script step
 *   - script_step_failed     mode=script step threw and on_fail=abort
 */
export type AbortReason =
  | "completed"
  | "max_turns"
  | "cancelled"
  | "error"
  | "wait_external"
  | "script_pre_hook_blocked"
  | "script_step_failed";

/**
 * What the platform said about a run's sandbox ending, read from SaFE at the
 * moment the sandbox was found dead.
 *
 * Carried on the result rather than resolved later because it is perishable:
 * SaFE serves a pod's account of its own ending from the pod, and a reclaimed
 * node's pods are collected within minutes.
 */
export interface ExecutePlatformFacts {
  /** Verbatim `pods[].failedMessage` -- `pod.status.reason + ", " + message`. */
  message: string;
  node: string;
  exitCode: number | null;
  /** `state.terminated.reason`; the only place an OOM is stated. */
  containerReason: string;
}

export interface ExecuteResult {
  finalText: string;
  /**
   * `finalText` without the one-line notes the model wrote ahead of its tool calls in another language than the answer; absent when
   * nothing was left out.
   * Sent as `answer_text` on `exec_complete`, for a reader that shows the text to a person as the answer.
   */
  answerText?: string;
  /** Absent when nothing counted it: a run stopped before any turn anywhere
   *  finished has no usage to report, and a zero there is indistinguishable
   *  from a turn that really spent nothing. `applyAgentDone` stores this in
   *  `claw_tasks.token_usage`, where the difference is a NULL against a row
   *  that claims the run used no tokens. */
  tokenUsage?: TokenUsage;
  turns: number;
  /**
   * Absent unless the platform ended this run's sandbox and said why. An absence
   * means nothing was read, never "the platform had no reason" -- the callback
   * only writes these fields when they are present, so an absence leaves a row
   * that an earlier attempt filled alone.
   */
  platformFacts?: ExecutePlatformFacts;
  pendingSkills: PendingSkill[];
  /** Sub-file mutations queued by add/update/remove_skill_file tool calls. */
  pendingSkillFileMutations?: PendingSkillFileMutation[];
  skillsUsed: Record<string, number>;
  errorCount: number;
  /** Absent for the same reason as `tokenUsage`, and stored the same way in
   *  `claw_tasks.tool_stats`. */
  toolStats?: ToolStats;
  elapsedMs: number;
  /** mode=script captures collected across the run, written to `claw_tasks.captures`. */
  captures?: Record<string, string>;
  /** mode=script declared outputs uploaded out-of-band (artifact references). */
  artifacts?: Artifact[];
  /** Set when the engine ended in a non-`completed` state. */
  abortReason?: AbortReason;
  /** Free-form error explanation when `abortReason` is `error` / `wait_external` / ... */
  failureReason?: string;
  /**
   * What happened, for a person, when `failureReason` is a code: for a run whose
   * sandbox the platform could not provide, the reason it gave. Stored as the run's
   * `error_message`.
   */
  failureMessage?: string;
  /** Carried through for wait_external resume: which step name caused the wait. */
  waitExternalId?: string;
}

/** Tool schema for LLM API (Claude format). */
export interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface UserInfo {
  userId: string;
  userName: string;
  roles: string[];
  platformKey: string;
  virtualKey: string;
}

export type EventCallback = (payload: Record<string, unknown>) => void | Promise<void>;

/**
 * The MCP servers the API adds to a turn itself, and the API paths they are served on: the model's trigger tools and
 * the owner's GitHub tools. Their `requires_approval` holds those servers' own tools for the user and nothing else:
 * Brain does not count it as an operator's approval policy, which would let HITL_ENABLED ask about every other call
 * of the turn, turns nobody is watching included. Brain knows them by both name and path, so an operator's own
 * server that happens to share a name still counts as a policy.
 */
export const TRIGGER_MCP_SERVER = "schedules";
export const TRIGGER_MCP_PATH = "/v1/internal/trigger-mcp";
export const GITHUB_MCP_SERVER = "github";
export const GITHUB_MCP_PATH = "/v1/internal/github/mcp";
/**
 * The assistant's own MCP server (`api/src/assistant/mcp.ts`), which the API adds to every assistant turn. It is no platform server
 * in the sense above (a policy on it is an operator's), but a router turn that reads a knowledge skill takes its documentation pages
 * from the results of its `knowledge_read` as sources (`isCiteSourceServer`).
 */
export const ASSISTANT_MCP_SERVER = "assistant";
export const ASSISTANT_MCP_PATH = "/v1/internal/assistant-mcp";
/**
 * The reads of the GitHub tools whose answer is a list (`api/src/github-mcp/tools.ts`), and how many characters such an answer
 * may take. The tools fit a list into that many, and say how many matches there are and how many they show; Brain keeps an
 * answer of one of them whole up to it (`truncateToolResult`), where any other result is cut to its head and its tail at a few
 * thousand characters. A list cut in its middle loses items with nothing to say which: "my open pull requests" answered 15 of 22.
 */
export const GITHUB_LIST_TOOLS: readonly string[] = ["issue_search", "pr_list", "issue_list", "repo_list", "code_search"];
export const GITHUB_LIST_MAX_CHARS = 20_000;
/** The Agent Sandbox MCP server (`sandbox/pkg/router/mcp.go`): its name in the tool catalog and the path it is served on. */
export const SANDBOX_MCP_SERVER = "agent-sandbox";
export const SANDBOX_MCP_PATH = "/sandbox/mcp";
const PLATFORM_MCP_PATHS: Readonly<Record<string, string>> = {
  [TRIGGER_MCP_SERVER]: TRIGGER_MCP_PATH,
  [GITHUB_MCP_SERVER]: GITHUB_MCP_PATH,
};

function serverAt(path: string | undefined, spec: Record<string, unknown> | undefined): boolean {
  if (!path || typeof spec?.url !== "string") return false;
  try {
    return new URL(spec.url).pathname === path;
  } catch {
    return false;
  }
}

/** Whether an MCP server entry points at the Agent Sandbox MCP server, whatever the entry is called and whatever prefix its URL has. */
export function isSandboxMcpServer(spec: Record<string, unknown> | undefined): boolean {
  if (typeof spec?.url !== "string") return false;
  try {
    return decodeURIComponent(new URL(spec.url).pathname).endsWith(SANDBOX_MCP_PATH);
  } catch {
    return false;
  }
}

/** Whether an MCP server entry is the Agent Sandbox's, by its configured name or by its URL path. */
export function isAgentSandboxServer(name: string, spec: Record<string, unknown> | undefined): boolean {
  return name === SANDBOX_MCP_SERVER || isSandboxMcpServer(spec);
}

/** Whether an MCP server entry is one the API adds itself (the trigger tools, the GitHub tools). */
export function isPlatformMcpServer(name: string, spec: Record<string, unknown> | undefined): boolean {
  return serverAt(Object.hasOwn(PLATFORM_MCP_PATHS, name) ? PLATFORM_MCP_PATHS[name] : undefined, spec);
}

/**
 * Whether the sources a server's results list (`_meta["claw/sources"]`) are believed: a server the API adds itself
 * (`isPlatformMcpServer`) or the assistant's own server, by name and by the path the API serves it on. An operator's server of the
 * same name at another address is neither.
 */
export function isCiteSourceServer(name: string, spec: Record<string, unknown> | undefined): boolean {
  return isPlatformMcpServer(name, spec) || (name === ASSISTANT_MCP_SERVER && serverAt(ASSISTANT_MCP_PATH, spec));
}
