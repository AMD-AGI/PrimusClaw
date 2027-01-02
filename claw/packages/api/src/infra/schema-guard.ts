// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What `initDb` is required to have produced, checked after it has run.
 *
 * Schema setup is a long list of idempotent DDL statements, most of them
 * followed by a catch that discards the error. That is deliberate -- the
 * statements race between replicas and re-run on every boot, so most failures
 * are a second replica having got there first -- but it means a statement that
 * failed for a real reason is indistinguishable from one that was a no-op, and
 * `db.migrated` was logged either way. The column simply is not there, and the
 * first request that needs it fails at runtime with `column does not exist`,
 * arbitrarily far from the boot that caused it.
 *
 * Rather than make each statement fatal -- which would turn a benign race into
 * a crash loop, and cannot tell the two apart anyway -- the result is checked
 * once at the end. Whether a particular ALTER succeeded is not the interesting
 * question; whether the column the code is about to use exists is.
 *
 * This list is not the whole schema. It carries the tables and columns whose
 * absence would break a request path, and it is meant to grow when a migration
 * adds something the code then depends on.
 *
 * The question it answers is only whether the column is there, never whether it
 * is the column the code thinks it is: types, nullability and defaults are not
 * compared. That boundary matters most on `claw_memory_entries`, whose columns
 * `initDb` declares with `ADD COLUMN IF NOT EXISTS`: a database where an older
 * writer (the retired Python memory service) already added one with another
 * type keeps that type, and the divergence passes this check.
 */

export interface SchemaRequirement {
  table: string;
  columns: string[];
  /**
   * Needed only when `APP_RUNS_ENABLED` is true. Absent otherwise it is a warning
   * at start-up, not a refusal to serve.
   */
  onlyWhenAppRuns?: boolean;
  /**
   * Exists only when `CLAW_ASSISTANT_ENABLED` is true. With it off the tables are
   * never created, so their absence is neither a refusal nor a warning.
   */
  onlyWhenAssistant?: boolean;
}

/** A column somewhere in the database, as `information_schema` reports it. */
export interface PresentColumn {
  table_name: string;
  column_name: string;
}

export const REQUIRED_SCHEMA: SchemaRequirement[] = [
  // Absent, every code-change route fails.
  {
    table: "claw_code_changes",
    columns: ["owner_user_id", "change_id", "spec", "spec_digest", "run_options"],
  },
  {
    table: "claw_code_change_attempts",
    columns: ["owner_user_id", "change_id", "attempt", "session_id", "run_id", "outcome", "violations", "detail"],
  },
  // Absent, every task artifact route fails, and so does every session delete, which reads the held artifacts.
  {
    table: "claw_task_artifacts",
    columns: [
      "task_id", "owner_user_id", "session_id", "manifest", "manifest_digest",
      "retention_state", "hold_until", "released_at", "settled_at", "error",
    ],
  },
  {
    table: "claw_sessions",
    // The cleanup columns are in the list because deleting a session writes
    // them in the same transaction that hides it. Absent, that statement fails
    // and every delete answers 503 -- and the deployment where that is easiest
    // to miss is the one where nobody deletes anything for a week.
    columns: [
      "session_id", "user_id", "agent_status", "status", "config", "created_at",
      "cleanup_state", "cleanup_attempts", "cleanup_next_at", "cleanup_error",
      // Absent, every gate acquisition fails and no turn can start at all.
      "agent_gate_message_id",
      // Absent, the read that gives a turn its model fails, and so does every turn.
      "model",
      // The same for the turn's effort, read with the model.
      "effort",
      // Absent, every message to a session and every drain of its queue fails.
      "pending_drain_until",
      // Absent, every completion fails to set the session idle, and every message and drain fails with it.
      "workspace_save_id", "workspace_save_until", "workspace_save_task_id",
    ],
  },
  {
    table: "claw_session_events",
    columns: ["event_id", "session_id", "event", "data", "created_at"],
  },
  {
    // Absent, an event the consumer sets aside cannot be recorded, and it is retried instead of set aside.
    table: "claw_event_quarantine",
    columns: ["event_id", "session_id", "subject", "stream_seq", "event_type", "reason", "deliveries", "payload"],
  },
  {
    table: "claw_tasks",
    columns: [
      "task_id", "session_id", "status", "dag_root_task_id", "dag_node_id",
      "depends_on", "priority", "executor", "metadata",
      // Added for per-run budgets. The sweeper reads it on every tick and the
      // status transition writes it, so an upgrade that lost this column would
      // leave every in-flight run judged by the legacy global timeout with
      // nothing said about it.
      "deadline_at",
      // The run archive. Chat turns write rows carrying these, so a partially
      // applied migration here means every chat dispatch fails on insert --
      // which is the failure this guard exists to move to startup.
      "origin", "workspace_id", "lease_owner", "lease_expires_at", "heartbeat_at", "event_seq",
      "claim_count", "sandbox_workload_id",
      // Every renewal in the fleet reads these; half-applied refuses them all.
      "attempt_id", "attempt_generation", "settled_attempt_id", "delivery_seq",
      "delivery_count", "ledger_version", "queued_ms_accrued", "run_time_epoch_at",
      // Named on every task insert, so a database that lost it takes down the
      // creation of every run rather than just the ones that set it. The ALTER
      // that adds it discards its own error like the rest of setup, which is
      // exactly why the column has to be claimed here instead.
      "workspace_throwaway",
      // Absent, dispatch reconciliation is disarmed: an ambiguous publish is
      // never marked, so the sweeper never finds the row and the owed cleanup
      // is never run.
      "dispatch_reconcile_at",
      // Absent, a reconciled row is found but nobody knows whether to idle the
      // session it joined or delete the one it created.
      "dispatch_reconcile_action",
      "platform_message", "platform_node", "platform_exit_code", "platform_container_reason",
      "platform_facts_resolved_at", "platform_facts_next_retry_at", "platform_facts_attempts",
      "created_at", "queued_at", "started_at", "completed_at",
    ],
  },
  {
    table: "claw_conversation_turns",
    // The history every later prompt is built from. `message_id` earns its
    // place here rather than in the list of columns nobody checks: it is what
    // makes a re-published completion write one turn instead of two, and
    // without it the insert that carries it fails outright, so a completion
    // that ran perfectly well loses its turn entirely.
    columns: ["session_id", "turn_index", "role", "content", "message_id", "is_placeholder"],
  },
  {
    table: "claw_pending_messages",
    // `topology` joins them because the queue path reads the whole row back
    // and republishes it: a column missing here is a field that vanishes for
    // any message that had to wait, and for this one that means a job asking
    // for a GPU cluster quietly running on one node.
    //
    // `bind_attempts` is the counter that bounds the replay's retry. Absent, a
    // refused binding cannot be counted, so the bound is never reached and the
    // completion event driving the replay is redelivered every ten seconds for
    // as long as the stream holds it -- the loop the counter was added to stop.
    //
    // `credentials_blob` is the sealed LLM/platform keys for a queued turn
    // when doorbell dispatch is on. Without it the drain cannot claim, and
    // the plaintext columns are left empty on purpose.
    columns: [
      "session_id", "content", "user_env", "session_env", "topology",
      "bind_attempts", "credentials_blob",
      // Absent, a retried drain cannot recognise the run it already opened and
      // executes the queued message a second time.
      "dispatch_task_id",
      // Absent, the insert that carries a dedupe key fails outright, so every
      // submit that names one is refused -- the retry-safe path, not the plain one.
      "dedupe_key",
      // Named by every queue insert and read back by the drain, like `topology`.
      "tools_allowlist",
      // The same: the files sent with a queued message.
      "files",
      // The same: whether the running turn may read it, and what a message on a read-only token runs with.
      "steer", "read_only", "mcp_servers", "credential_expires_at",
      // Absent, a message that can never be sent cannot be counted, so it is
      // never quarantined and holds every later message on its session behind
      // it for good (tasks/pending-quarantine.ts).
      "drain_failures", "drain_first_failed_at", "drain_last_error",
    ],
  },
  {
    table: "claw_pending_messages_quarantine",
    // Absent, the move that isolates such a message fails, and it stays at the
    // head of its session's queue.
    columns: [
      "id", "session_id", "user_id", "message_id", "content", "attempts", "last_error",
      "notified_at", "notice_attempts", "notice_claimed_at",
      // Absent, a notice retried after a partial publish repeats what was
      // already sent.
      "notice_events", "failure_reason",
      // Absent, a notice cannot tell an attempt that may have stored an event
      // from one NATS refused, and is given up on during a long NATS outage.
      "notice_started_at", "notice_unsure_since",
    ],
  },
  {
    table: "claw_app_runs",
    // Written in the same transaction as every `mode='app'` task. With
    // APP_RUNS_ENABLED on, a database that lost the table or a column refuses to
    // start: creation would otherwise fail on the first app run. With it off the
    // table is not used, so the same gap is only warned about.
    onlyWhenAppRuns: true,
    columns: [
      "task_id", "session_id", "plugin_id", "manifest", "idempotency_key", "state",
      "mcp_token_enc", "grant_id", "grant_keys_enc", "grant_limits", "grant_templates",
      "grant_expires_at", "grant_revoked_at", "created_by", "request_hash",
      "sandbox_state", "sandbox_since", "override_secrets_enc", "manifest_digest",
    ],
  },
  {
    table: "claw_session_app_mcp",
    onlyWhenAppRuns: true,
    columns: ["session_id", "name", "app_task_id", "url", "sandbox_session_id", "updated_at"],
  },
  {
    table: "claw_workspaces",
    // Every write against these is best-effort, so a missing table costs no
    // request -- which is exactly why it belongs here. The damage shows up
    // somewhere else entirely and much later: the collector asks who still
    // references a workspace, gets nothing, and falls back to deciding from
    // mtime on files it was supposed to have been told about.
    columns: [
      "workspace_id", "owner_user_id", "storage_prefix", "version",
      "writer_run_id", "writer_expires_at", "retention_expires_at", "deleted_at",
    ],
  },
  {
    table: "claw_workspace_refs",
    columns: ["workspace_id", "ref_kind", "ref_id", "created_at", "released_at"],
  },
  {
    table: "claw_user_memory_prefs",
    // Read on every prompt build and every memory write; an absent table makes
    // both fail closed, i.e. memory silently off for everyone.
    columns: ["user_id", "enabled"],
  },
  {
    table: "claw_answer_feedback",
    // The vote routes write and delete by this key. Absent, a vote answers 500
    // for every user, on a deployment where nothing else is wrong.
    columns: ["session_id", "message_id", "user_id", "vote", "reason", "created_at", "updated_at"],
  },
  {
    table: "claw_memory_entries",
    // The reason this guard exists, found the long way round. `kind` separates
    // the user's rows from the KB rows memory must not touch, and the ALTER
    // that adds it discards its error like every other. When the
    // column was absent the daily decay threw `column "kind" does not exist`
    // into a cron log nobody reads, and the only visible symptom was that
    // memory never faded -- a job silently not running, for months, with no
    // request path failing to say so.
    columns: [
      "id", "user_id", "category", "content", "importance",
      "access_count", "created_at", "last_accessed", "deleted_at", "kind",
      "mtype", "title", "why", "how_to_apply", "status", "pinned", "token_count", "evidence_quote", "source_kind",
      "recorded_at", "last_confirmed_at", "expires_at", "prev_title", "prev_body", "work_item_id",
    ],
  },
  {
    table: "claw_memory_events",
    // Every memory write and delete records here in the same transaction: absent, each one fails.
    columns: ["id", "user_id", "entry_id", "op", "actor", "session_id", "reason", "title", "evidence_quote", "created_at"],
  },
  {
    table: "claw_skills",
    // Every skill save and every turn's skill selection names these (marketplace/skill-service.ts): absent, saving and
    // using a personal skill fail.
    columns: [
      "id", "skill_name", "user_id", "version", "content", "description", "source", "status", "deleted_at",
      "enabled", "origin", "content_sha", "last_used_at", "invocation",
    ],
  },
  {
    table: "claw_skill_events",
    // Every personal-skill save records here in the same transaction: absent, each one fails.
    columns: ["id", "user_id", "skill_name", "version", "op", "actor", "session_id", "detail", "created_at"],
  },
  {
    table: "claw_skill_drafts",
    columns: ["id", "user_id", "skill_name", "description", "content", "files", "replaces", "request_quote", "origin", "created_at"],
  },
  {
    table: "claw_skill_changes",
    // A save, delete or turn-off at the user's request records here what an undo takes back, in the same transaction.
    columns: ["id", "user_id", "skill_name", "op", "version_after", "sha_after", "previous", "session_id", "created_at", "undone_at"],
  },
  {
    table: "claw_memory_links",
    // An entry's citations (memory/links.ts), kept with every memory write and read by the router's turn recall.
    columns: ["user_id", "from_id", "rel", "name", "to_kind", "to_id", "created_by", "created_at"],
  },
  {
    table: "claw_assistants",
    // `POST /v1/assistant` and every work-item write start from this row.
    onlyWhenAssistant: true,
    columns: ["user_id", "session_id", "router_model", "created_at", "updated_at"],
  },
  {
    table: "claw_work_items",
    // The columns the state machine's WHERE clauses name: absent, a report, an
    // acceptance or a stop fails on the statement and the board looks empty.
    onlyWhenAssistant: true,
    columns: [
      "item_id", "user_id", "seq", "title", "summary", "board_state", "last_report_kind",
      "pending_question", "outcome", "worker_session_id", "generation", "result_version",
      "accepted_version", "attention_seq", "repo", "created_at", "updated_at", "closed_at", "kind", "params",
      "memory_reached_at",
    ],
  },
  {
    table: "claw_work_item_events",
    onlyWhenAssistant: true,
    columns: ["id", "item_id", "kind", "source", "generation", "run_id", "summary", "question", "result", "created_at"],
  },
  {
    table: "claw_assistant_says",
    onlyWhenAssistant: true,
    columns: ["say_id", "user_id", "item_id", "item_attention_seq", "text", "fallback", "created_at", "delivered_at"],
  },
  {
    table: "claw_work_item_delivery_checks",
    // What the delivery announcement records and its sweep reads: absent, every report's file announcement fails on the record.
    onlyWhenAssistant: true,
    columns: ["item_id", "event_id", "checked_at"],
  },
  {
    table: "claw_work_item_subscriptions",
    // What the GitHub event loop claims and advances: absent, nothing an item watches is read.
    onlyWhenAssistant: true,
    columns: [
      "id", "item_id", "user_id", "owner", "repo", "number", "reply_allowed", "state", "end_reason", "since", "cursor_at",
      "polled_at", "last_error", "failing_since", "failure_reported", "trust_reported", "created_at", "ended_at",
    ],
  },
  {
    table: "claw_work_item_github_events",
    onlyWhenAssistant: true,
    columns: [
      "event_id", "sub_id", "item_id", "kind", "github_id", "author", "url", "body", "path", "line", "reply_to", "head_sha", "occurred_at",
      "created_at", "delivered_at", "delivery_key", "tried_at", "dropped_at", "drop_reason",
    ],
  },
  {
    table: "claw_work_item_pr_replies",
    onlyWhenAssistant: true,
    columns: ["event_id", "item_id", "sub_id", "run_id", "generation", "body", "state", "attempt_at", "attempt", "url", "comment_id", "created_at", "posted_at"],
  },
  {
    table: "claw_assistant_scopes",
    // What makes a session an observer, whose every tool only records: absent, the role lookup fails and so does the turn.
    onlyWhenAssistant: true,
    columns: ["user_id", "scope", "mode", "session_id", "mode_set_at", "mode_set_via", "created_at", "updated_at"],
  },
  {
    table: "claw_assistant_observations",
    onlyWhenAssistant: true,
    columns: ["id", "user_id", "scope", "session_id", "run_id", "tool", "args", "created_at"],
  },
  {
    // Every plugin write names these columns, so a deployment whose ALTER
    // failed would answer 500 to every plugin create, upsert and patch.
    table: "plugins",
    columns: ["images", "resource", "overridable", "expires_at"],
  },
];

/**
 * Which required tables and columns are absent from what the database reports.
 *
 * Pure so the requirement list can be checked without a database. Returns one
 * message per problem rather than throwing on the first, because an upgrade
 * that lost one column usually lost several and finding them one boot at a
 * time is the slow way.
 */
export function missingSchemaObjects(
  required: SchemaRequirement[],
  present: PresentColumn[],
): string[] {
  const byTable = new Map<string, Set<string>>();
  for (const col of present) {
    let cols = byTable.get(col.table_name);
    if (!cols) byTable.set(col.table_name, (cols = new Set()));
    cols.add(col.column_name);
  }

  const problems: string[] = [];
  for (const req of required) {
    const cols = byTable.get(req.table);
    if (!cols) {
      // One line for the whole table: listing every column of a table that is
      // not there says the same thing N times.
      problems.push(`table ${req.table} is missing`);
      continue;
    }
    const absent = req.columns.filter((c) => !cols.has(c));
    if (absent.length > 0) {
      problems.push(`${req.table} is missing column(s): ${absent.join(", ")}`);
    }
  }
  return problems;
}

/**
 * The problems that stop start-up and the ones that are only warned about. A
 * table marked `onlyWhenAppRuns` is fatal when app runs are enabled and a
 * warning when they are not; one marked `onlyWhenAssistant` is fatal when the
 * assistant is enabled and not looked at otherwise; everything else is always
 * fatal.
 */
export function classifySchemaProblems(
  required: SchemaRequirement[],
  present: PresentColumn[],
  appRunsEnabled: boolean,
  assistantEnabled = false,
): { fatal: string[]; warnings: string[] } {
  const always = required.filter((r) => !r.onlyWhenAppRuns && (assistantEnabled || !r.onlyWhenAssistant));
  const fatal = missingSchemaObjects(always, present);
  const app = missingSchemaObjects(required.filter((r) => r.onlyWhenAppRuns), present);
  return appRunsEnabled ? { fatal: [...fatal, ...app], warnings: [] } : { fatal, warnings: app };
}
