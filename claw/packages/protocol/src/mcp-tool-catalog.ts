// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Every tool of the MCP servers the assistant's plugin and the platform defaults name, as each server's `tools/list` answered,
 * and the reviewed decisions about them: the one closed set both sides read. The API derives from it what a router turn may call
 * and audits approval specs against it (`api/src/assistant/tool-classes.ts`); Brain holds every write it lists for a decision
 * whatever a spec says (`brain/src/agent/approval-policy.ts`). Nothing is listed by hand anywhere else.
 *
 * Per tool, `tools` keeps the two annotations that decide its class, as the server gave them:
 *   R   readOnlyHint: true                          a read
 *   W   readOnlyHint: false                         a write
 *   WD  readOnlyHint: false, destructiveHint: true  a write that destroys
 *   U   neither                                     decided in `reviewed`, by a person, from what the tool does
 * Annotations decide where they say something (a tool that claims both is a write); a review only fills what they leave open.
 * A server that changes an annotation, adds a tool or drops one fails the nightly comparison with its live `tools/list`
 * (`api/test/e2e/tool-classes-live.ts`) until this file says the same; a tool in neither `tools` nor `reviewed` is unclassified,
 * and the tests fail on it. A deployment may replace this table from `MCP_TOOL_CATALOG_FILE` (`mcp-tool-catalog-load.ts`)
 * with a full catalog JSON (not a partial overlay); a file that weakens a built-in write is refused.
 */

export type ToolClass = "read" | "write";

/** The two annotations of a tool that decide its class. */
export interface ToolHints { readOnlyHint?: boolean; destructiveHint?: boolean }

export interface ServerCatalog {
  /** The day the server's `tools/list` was last read for this entry. */
  listedAt: string;
  /** Every tool the server lists, with the annotations it gave. */
  tools: Readonly<Record<string, ToolHints>>;
  /** The class of each tool whose annotations do not decide it. */
  reviewed: Readonly<Record<string, ToolClass>>;
  /** Reads a router turn is not offered, each with why. */
  notForRouter?: Readonly<Record<string, string>>;
  /** Reads the derived approval policy does not release (`auto_approve`), each with why. A site's own list may. */
  askFirst?: Readonly<Record<string, string>>;
  /** Writes an approval policy may release (`auto_approve`) without a decision, each with why. */
  releasable?: Readonly<Record<string, string>>;
}

export type ToolCatalog = Readonly<Record<string, ServerCatalog>>;

const R: ToolHints = { readOnlyHint: true };
const W: ToolHints = { readOnlyHint: false };
const WD: ToolHints = { readOnlyHint: false, destructiveHint: true };
const U: ToolHints = {};

export const TOOL_CATALOG: ToolCatalog = {
  // SaFE: annotates its reads only, so every write is decided below.
  safe: {
    listedAt: "2026-12-24",
    tools: {
      addon_create: U, addon_delete: U, addon_get: R, addon_list: R, addon_update: U, apikey_create: U, apikey_current: R,
      apikey_delete: U, apikey_list: R, cluster_create: U, cluster_delete: U, cluster_get: R, cluster_gpu_stats: R, cluster_list: R,
      cluster_logs: R, cluster_manage_nodes: U, cluster_storage_nodes: R, cluster_update: U, fault_delete: U, fault_list: R,
      fault_stop: U, flavor_avail: R, flavor_get: R, flavor_list: R, node_batch_delete: U, node_create: U, node_delete: U,
      node_export: R, node_get: R, node_list: R, node_pod_logs: R, node_reboot: U, node_reboot_logs: R, node_retry: U,
      node_status: R, node_update: U, opsjob_create: U, opsjob_delete: U, opsjob_get: R, opsjob_list: R, opsjob_stop: U,
      secret_create: U, secret_delete: U, secret_get: R, secret_list: R, secret_update: U, service_logs: R, user_get: R,
      user_list: R, user_self: R, user_settings_get: R, user_settings_update: U, user_update: U, user_workspaces: R,
      workload_arc_logs: R, workload_batch_delete: U, workload_batch_stop: U, workload_create: U, workload_delete: U,
      workload_events: R, workload_get: R, workload_list: R, workload_log_context: R, workload_logs: R, workload_logs_download: U,
      workload_pending_reason: R, workload_pod_containers: R, workload_pod_logs: R, workload_resume: U, workload_service: R,
      workload_stop: U, workload_update: U, workspace_batch_member_policies: U, workspace_catalog: R, workspace_create: U,
      workspace_delete: U, workspace_effective_policy: R, workspace_get: R, workspace_list: R, workspace_manage_nodes: U,
      workspace_member_policies: R, workspace_members: R, workspace_scale: U, workspace_set_important_user: U,
      workspace_set_member_policy: U, workspace_set_tiers: U, workspace_update: U, workspace_update_teams: U,
    },
    reviewed: {
      addon_create: "write", addon_delete: "write", addon_update: "write",
      apikey_create: "write", apikey_delete: "write",
      cluster_create: "write", cluster_delete: "write", cluster_manage_nodes: "write", cluster_update: "write",
      node_create: "write", node_delete: "write", node_reboot: "write", node_update: "write",
      opsjob_create: "write", opsjob_delete: "write", opsjob_stop: "write",
      // Closing a fault removes the taint it put on its node; deleting it drops the record too.
      fault_delete: "write", fault_stop: "write",
      node_batch_delete: "write", node_retry: "write",
      secret_create: "write", secret_delete: "write", secret_update: "write",
      user_settings_update: "write", user_update: "write",
      workload_batch_delete: "write", workload_batch_stop: "write", workload_create: "write", workload_delete: "write",
      // Dispatches a stopped workload again: it starts work on the cluster as its owner.
      workload_resume: "write",
      workload_stop: "write", workload_update: "write",
      // Starts a job on the cluster that dumps the logs to object storage, and answers a presigned URL to them.
      workload_logs_download: "write",
      workspace_create: "write", workspace_delete: "write", workspace_manage_nodes: "write", workspace_scale: "write",
      workspace_update: "write",
      workspace_batch_member_policies: "write", workspace_set_important_user: "write", workspace_set_member_policy: "write",
      workspace_set_tiers: "write", workspace_update_teams: "write",
    },
    notForRouter: {
      apikey_current: "the user's own API keys: a router has no use for them",
      apikey_list: "the user's own API keys: a router has no use for them",
      secret_list: "the user's secrets, by name: nothing a chat answer needs",
      node_export: "an export of the node list in bulk: node_list answers the questions a chat asks",
      addon_get: "a system administrator is answered the Helm values, which may hold credentials: addon_list gives phase and health",
      cluster_gpu_stats: "an hourly series of up to 10000 records a call: a worker reads and sums it up",
      secret_get: "one of the user's secrets, with the names of its entries: nothing a chat answer needs",
      service_logs: "the logs of the platform's own services, which carry other people's requests",
      user_get: "another person's record (email, roles, workspaces): user_self answers for the user",
      user_list: "a list of people with their email addresses and roles",
      workspace_member_policies: "a list of a workspace's members with their limits: workspace_effective_policy answers for the user",
      workspace_members: "a list of a workspace's members with their email addresses",
    },
    askFirst: {
      addon_get: "a system administrator is answered the Helm values, which may hold credentials",
    },
  },
  // Autopilot's admin MCP: get_* read; preview_* answer what an apply would do; apply_* change the fleet.
  // Its v0.12.0 renames the host and submit account exclusions to node and submit user ones; no server has both. Both are listed until
  // that version stays: a tool that is not listed is held for approval, even one that only reads.
  autopilot: {
    listedAt: "2026-12-22",
    tools: {
      apply_allocation_resolve: WD, apply_allocation_stop: WD, apply_gpupool_create: W, apply_gpupool_delete: WD, apply_gpupool_layout: W,
      apply_gpupool_spec: W, apply_host_exclusion_add: WD, apply_host_exclusion_remove: W, apply_pool_limits: W,
      apply_node_exclusion_add: WD, apply_node_exclusion_remove: W, apply_submit_user_exclusion_add: WD, apply_submit_user_exclusion_remove: W,
      apply_submit_account_exclusion_add: WD, apply_submit_account_exclusion_remove: W, get_allocation_marker: R, get_audit: R,
      get_events: R, get_gpupools: R, get_host_exclusions: R, get_metrics: R, get_nodeclasses: R, get_pods: R, get_status: R,
      get_submit_account_exclusions: R, get_node_exclusions: R, get_submit_user_exclusions: R,
      get_whoami: R, preview_allocation_resolve: W, preview_allocation_stop: W, preview_gpupool_delete: W, preview_gpupool_layout: W,
      preview_gpupool_spec: W, preview_host_exclusion_add: W, preview_host_exclusion_remove: W, preview_pool_limits: W,
      preview_submit_account_exclusion_add: W, preview_submit_account_exclusion_remove: W,
      preview_node_exclusion_add: W, preview_node_exclusion_remove: W, preview_submit_user_exclusion_add: W, preview_submit_user_exclusion_remove: W,
    },
    reviewed: {},
    releasable: Object.fromEntries([
      "preview_allocation_resolve", "preview_allocation_stop", "preview_gpupool_delete", "preview_gpupool_layout", "preview_gpupool_spec",
      "preview_host_exclusion_add", "preview_host_exclusion_remove", "preview_pool_limits", "preview_submit_account_exclusion_add",
      "preview_submit_account_exclusion_remove",
      "preview_node_exclusion_add", "preview_node_exclusion_remove", "preview_submit_user_exclusion_add", "preview_submit_user_exclusion_remove",
    ].map((t) => [t, "writes nothing: it answers the rows before and after and a confirm token that only the held apply_* call spends"])),
  },
  // Dispatron's MCP is its HTTP API under the deployment's profile, one tool per route, named by method.
  dispatron: {
    listedAt: "2026-11-06",
    tools: {
      delete_plans_plan_id_items_config_id: WD, delete_runs_task_id_not_defect: WD, get_alerts: R, get_changes: R, get_configs: R,
      get_configs_config_id: R, get_events: R, get_facade_defaults: R, get_findings: R, get_follow_history: R,
      get_follow_policy_plan_id: R, get_follow_status: R, get_ka_runs_run_artifacts_name: R, get_me: R, get_people: R, get_plans: R,
      get_plans_plan_id: R, get_plans_plan_id_commits: R, get_plans_plan_id_day0: R, get_plans_plan_id_latest: R,
      get_plans_plan_id_stats: R, get_plans_plan_id_trend: R, get_problems_problem_id: R, get_releases: R, get_runs: R,
      get_runs_task_id: R, get_runs_task_id_health: R, get_runs_task_id_issue: R, get_source_commits_sha: R, get_source_versions: R,
      get_sources: R, patch_configs_config_id_params: W, patch_configs_params: W, patch_plans_plan_id_items_config_id: W,
      patch_plans_plan_id_labels: W, post_change_log_change_id_revert: W, post_configs_config_id_copy: W, post_plans: W,
      post_plans_plan_id_items: W, post_plans_plan_id_items_config_id_requeue: W, post_plans_plan_id_recycle: W,
      post_problems_problem_id_diagnosis_mark: W, post_problems_problem_id_reopen: W, post_problems_problem_id_resolve: W,
      post_runs_task_id_cancel: W, post_runs_task_id_issue: W, post_runs_task_id_issue_link: W, post_runs_task_id_issue_unlink: W,
      post_runs_task_id_not_defect: W, post_runs_task_id_owner: W, put_configs: W, put_plans_plan_id_automation: W,
      put_plans_plan_id_overrides: W, put_plans_plan_id_schedule: W, put_plans_plan_id_status: W,
    },
    reviewed: {},
  },
  pulse: {
    listedAt: "2026-12-22",
    tools: {
      cost_overview: R, leaderboard_history: R, leaderboard_list: R, leaderboard_show: R, leaderboard_summary: R, leaderboard_top: R,
      running_sessions: R, today_summary: R, token_usage: R, top_model_ci: R, upstream_issue: R, upstream_issues: R, upstream_pr: R,
      upstream_prs: R,
    },
    reviewed: {},
  },
  // The agent board (Gitea's MCP).
  "agent-board": {
    listedAt: "2026-11-06",
    tools: {
      attachment_read: R, create_repo: W, fork_repo: W, get_me: R, get_repository_tree: R, get_user_orgs: R, issue_read: R,
      issue_write: W, label_read: R, label_write: WD, list_issues: R, list_my_repos: R, list_org_repos: R, milestone_read: R,
      milestone_write: WD, notification_read: R, notification_write: W,
    },
    reviewed: {},
    notForRouter: {
      attachment_read: "an attachment is a file: a worker reads it",
    },
  },
  // The API's own scheduled-task tools (`triggers/mcp.ts`, server `schedules`), listed by the tests from the server itself.
  schedules: {
    listedAt: "2026-11-06",
    tools: { trigger_cancel: U, trigger_create: U, trigger_list: U },
    reviewed: { trigger_cancel: "write", trigger_create: "write", trigger_list: "read" },
    // A router turn reads trigger_list only through its own `schedules` entry (`ROUTER_TRIGGER_READ_TOOLS` of the API), never as a plugin server.
    notForRouter: { trigger_list: "not a plugin server: a router turn is given it by the API itself, where it minted the bearer" },
  },
  // Agent Sandbox MCP server (`sandbox/pkg/router/mcp_tools.json`), phase-one tools.
  "agent-sandbox": {
    listedAt: "2026-12-26",
    tools: {
      sandbox_create: W, sandbox_list: R, sandbox_get: R, sandbox_set_timeout: WD, sandbox_kill: WD,
      sandbox_key_create: W, sandbox_key_list: R, sandbox_key_revoke: WD, sandbox_key_list_sandboxes: R, sandbox_key_kill_sandbox: WD,
      template_create: W, template_list: R, template_get: R, template_update: WD, template_delete: WD,
      sandbox_get_network: R, sandbox_set_network: WD,
      admin_owner_policy_list: R, admin_owner_policy_get: R, admin_owner_policy_put: WD, admin_owner_policy_delete: WD,
      admin_user_quota_get: R, admin_user_quota_put: WD, admin_user_quota_delete: WD,
      admin_default_quota_get: R, admin_default_quota_put: WD,
      sandbox_health: R, sandbox_gpu_status: R, sandbox_jobs_status: R,
    },
    reviewed: {},
    notForRouter: {
      sandbox_list: "sandbox operations are handled by a worker",
      sandbox_get: "sandbox operations are handled by a worker",
      sandbox_key_list: "sandbox operations are handled by a worker",
      sandbox_key_list_sandboxes: "sandbox operations are handled by a worker",
      template_list: "sandbox operations are handled by a worker",
      template_get: "sandbox operations are handled by a worker",
      sandbox_get_network: "sandbox operations are handled by a worker",
      admin_owner_policy_list: "admin policy reads are handled by a worker",
      admin_owner_policy_get: "admin policy reads are handled by a worker",
      admin_user_quota_get: "admin quota reads are handled by a worker",
      admin_default_quota_get: "admin quota reads are handled by a worker",
      sandbox_health: "sandbox diagnostics are handled by a worker",
      sandbox_gpu_status: "sandbox diagnostics are handled by a worker",
      sandbox_jobs_status: "sandbox diagnostics are handled by a worker",
    },
  },
};

/** The class a tool's annotations give it, or null when they leave it open. */
export function hintedClass(h: ToolHints | undefined): ToolClass | null {
  if (!h) return null;
  if (h.destructiveHint === true || h.readOnlyHint === false) return "write";
  return h.readOnlyHint === true ? "read" : null;
}

const own = <T>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);

/** A catalogued tool's class, or null when the server or the tool is not catalogued, or nothing classifies it. */
export function catalogClassOf(server: string, tool: string, catalog: ToolCatalog = TOOL_CATALOG): ToolClass | null {
  const c = own(catalog, server);
  if (!c || !own(c.tools, tool)) return null;
  return hintedClass(c.tools[tool]) ?? own(c.reviewed, tool) ?? null;
}

/** Whether the catalog knows this server (by its name in `mcpServers`). */
export const isCataloguedServer = (server: string, catalog: ToolCatalog = TOOL_CATALOG): boolean => own(catalog, server) !== undefined;

/** Whether a catalogued write of this server may be released without a decision (`releasable`). */
export const isReleasableWrite = (server: string, tool: string, catalog: ToolCatalog = TOOL_CATALOG): boolean =>
  catalogClassOf(server, tool, catalog) === "write" && own(own(catalog, server)?.releasable, tool) !== undefined;
