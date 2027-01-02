// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Internal task lifecycle endpoints (Brain → Backend; see task-design.md §11.2
 * for the agent_done / event protocol and §8.2 for backend-mcp JSON-RPC).
 *
 * Current status:
 *   - `agent_done` applies the final task outcome via `applyAgentDone`.
 *   - `backend-mcp` is fully handled by `handleBackendMcpRequest` (JSON-RPC
 *     2.0: `initialize`, `tools/list`, `tools/call`).
 *   - `event` is still a stub: it accepts and logs the payload but does not
 *     yet persist/forward it (see the handler below).
 *
 * Authentication: every request must carry `Authorization: Bearer <token>`.
 * We check it against the per-task `claw_tasks.internal_token_hash` first;
 * if that does not match (or the task has no hash yet), we fall back to the
 * legacy `AUTH_INTERNAL_TOKEN` env (the same one Brain-API admin endpoints use).
 * The row's own token is scoped: `lease` accepts it from any row, the three
 * acting routes only from a row that was dispatched with a `callback_url`. See
 * `internalTaskAuth`.
 */
import { workspaceSaveHoldsRun } from "../sessions/save-hold.js";
import { createHash } from "node:crypto";
import { constantTimeEquals, PG_INT4_MAX } from "@claw/utils";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import pino from "pino";
import { handleBackendMcpRequest, type JsonRpcRequest } from "../backend-mcp/index.js";
import type { BackendMcpCtx } from "../backend-mcp/index.js";
import { applyAgentDone, type AgentDonePayload } from "../tasks/lifecycle.js";
import { unstorableSqlState } from "../tasks/storable.js";
import { metrics } from "../infra/metrics.js";
import { getTask, transitionStatus } from "../tasks/db.js";
import { markFinishOnlyHandedOver, settleFinishedAppRun } from "../tasks/sweeper.js";
import { parseSandboxHandle, type SandboxHandle } from "../tasks/sandbox-handle.js";
import { effectiveRunLeaseTtlMs, MAX_RUN_LEASE_TTL_MS, type SteerMessagesResponse } from "@claw/protocol";
import { steerMessagesFor } from "../sessions/steer.js";
import { RUN_LEASE_TTL_MS } from "../config.js";
import { db, inTransaction, type Querier } from "../infra/db.js";
import { decodeRunTimeReport } from "@claw/protocol";
import { bankQueuedTime, mergeRenewal, openAttemptRecordFor } from "../tasks/run-time-ledger.js";

const logger = pino({ name: "internal-tasks" });

/**
 * What a route asks of the row's own token, beyond it being the right token.
 *
 * `lease` is every row: saying "I am still here" is what the lease endpoint is
 * for, and a run that cannot say it is reaped. `dispatched` is the three routes
 * that act -- they move rows between states, wake the scheduler, and resolve a
 * session's `user_id` / `workspace_id` to open the backend tool surface -- and
 * they are only for a run that was dispatched to use them.
 */
type TokenScope = "lease" | "dispatched";

/**
 * Per-task auth (task-design.md §11.2). Accepts either:
 *
 *   1. The per-task token whose sha256 equals
 *      `claw_tasks.internal_token_hash` — canonical path used by the
 *      Brain dispatcher → Brain → Backend round-trip.
 *   2. The cluster-wide `AUTH_INTERNAL_TOKEN` env — fallback for admin /
 *      seed scripts that do not have a task context.
 *
 * All four routes under `/v1/internal/tasks/:taskId/` verify against that one
 * column, so a token accepted for any of them was, until this scope existed,
 * accepted for all of them. `openChatRun` issues a token for lease renewal and
 * withholds `callback_url` on the grounds that the endpoints it names must not
 * be reachable by a shadow row -- but withholding the address is not
 * withholding the authorization, and the URLs are derivable from the task id the
 * worker already has.
 *
 * The distinguishing fact is on the row rather than in a new column: a run meant
 * to use the acting endpoints was dispatched with the `callback_url` that names
 * them, and a chat run deliberately has none. So the row's token opens those
 * three only for a row that carries one. The env fallback is unchanged: it
 * belongs to an operator rather than to a run, and carries no task scope to
 * exceed.
 */
function internalTaskAuth(scope: TokenScope) {
  return async function verifyInternalToken(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
    if (!token) {
      return reply.status(401).send({ ok: false, error: "internal auth required" }) as any;
    }
    // Path 1: per-task token (preferred).
    const params = (req.params as { taskId?: string } | undefined) ?? {};
    if (params.taskId) {
      try {
        const row = await db.query(
          `SELECT internal_token_hash, callback_url FROM claw_tasks WHERE task_id = $1`,
          [params.taskId],
        );
        const found = row.rows[0] as
          | { internal_token_hash?: string | null; callback_url?: string | null }
          | undefined;
        const hash = found?.internal_token_hash;
        if (hash) {
          const presented = createHash("sha256").update(token).digest("hex");
          if (constantTimeEquals(presented, hash)) {
            if (scope === "lease" || found?.callback_url) return;
            // Reported rather than answered with a bare 401, because this one is
            // not a stale or forged token: it is the row's own, presented to an
            // endpoint the row was never dispatched to use.
            logger.warn(
              { taskId: params.taskId, route: req.url },
              "task.internal_token_out_of_scope",
            );
          }
        }
      } catch { /* fall through to env check */ }
    }
    // Path 2: AUTH_INTERNAL_TOKEN env fallback.
    const allowed = process.env.AUTH_INTERNAL_TOKEN || "";
    if (allowed && constantTimeEquals(token, allowed)) return;
    return reply.status(401).send({ ok: false, error: "internal auth required" }) as any;
  };
}

type AgentDoneBody = AgentDonePayload;

interface TaskEventBody {
  task_id?: string;
  type?: string;
  /** Present on `type: "statusUpdate"`; see the run-started handling below. */
  agent_status?: string;
  /** Which brain picked the run up. Only sent with the run-started signal. */
  brain_id?: string;
  /** The Hands workload provisioned for it, likewise. */
  sandbox_workload_id?: string;
  /** This attempt, so the row can allocate it a generation. */
  attempt_id?: string;
  claim_count?: number;
  delivery_seq?: number;
  delivery_count?: number;
  [key: string]: unknown;
}

/** Best-effort attribution of an active run to its executing brain and sandbox. */
async function recordRunOwnership(taskId: string, body: TaskEventBody): Promise<void> {
  if (!(await writeRunOwnership(taskId, body))) return;
  await bankQueuedTime(taskId).catch(() => { /* best-effort, like the write */ });
  if (body.attempt_id) await openAttemptRecordFor(taskId, body.attempt_id);
}

/** @returns whether the row was in a state that still accepts this attempt. */
async function writeRunOwnership(taskId: string, body: TaskEventBody): Promise<boolean> {
  const brainId = body.brain_id;
  const workloadId = body.sandbox_workload_id;
  const attemptId = body.attempt_id;
  if (!brainId && !workloadId && !attemptId) return false;
  try {
    const r = await db.query(
      `UPDATE claw_tasks
          SET brain_id            = COALESCE($2, brain_id),
              sandbox_workload_id = COALESCE($3, sandbox_workload_id),
              -- The handle and the attempt that minted it, written together.
              -- They are one fact: a row outlives its attempts, so a handle
              -- without the attempt beside it is a handle the next attempt
              -- inherits and is then credited with. Splitting them across
              -- statements is what made the reader's guard inert -- this writer
              -- lands first with the same handle bytes, and the lease writer's
              -- change predicate then sees nothing to do.
              metadata = CASE
                WHEN $9::jsonb IS NULL THEN metadata
                -- Attempt known: the handle and the attempt go in together,
                -- which is the invariant -- they are one fact.
                WHEN $5::text IS NOT NULL THEN jsonb_set(
                  jsonb_set(COALESCE(metadata, '{}'::jsonb), '{sandbox}', $9::jsonb, true),
                  '{sandbox_attempt}', to_jsonb($5::text), true)
                -- Attempt NOT known and the handle unchanged: leave the stamp
                -- alone. Writing a JSON null here overwrote a correct stamp with
                -- a value the reader treats as pre-rollout data and permits --
                -- turning the guard off on the rows it was written for. Absent
                -- is not a correction.
                WHEN metadata->'sandbox' = $9::jsonb
                  THEN jsonb_set(COALESCE(metadata, '{}'::jsonb), '{sandbox}', $9::jsonb, true)
                -- Attempt not known and the handle is NEW: the old stamp
                -- describes a handle that is gone, so it goes with it. The row
                -- reads as unattributed rather than mis-attributed.
                ELSE jsonb_set(COALESCE(metadata, '{}'::jsonb), '{sandbox}', $9::jsonb, true)
                     - 'sandbox_attempt'
              END,
              attempt_id          = COALESCE($5, attempt_id),
              attempt_generation  = CASE
                                      WHEN $5::text IS NOT NULL
                                       AND attempt_id IS DISTINCT FROM $5
                                      THEN attempt_generation + 1
                                      ELSE attempt_generation
                                    END,
              delivery_seq        = $6::bigint,
              delivery_count      = $7::bigint
        WHERE task_id = $1
          AND status = ANY($4::text[])
          -- Doorbell delivery pairs stay at (0, 0); each claim advances claim_count.
          AND claim_count = $8::int
          AND (delivery_seq, delivery_count) <= ($6::bigint, $7::bigint)
          AND ($5::text IS NULL OR $5 IS DISTINCT FROM settled_attempt_id)`,
      [
        taskId, brainId || null, workloadId || null, RENEWABLE_STATUSES,
        attemptId ?? null, body.delivery_seq ?? 0, body.delivery_count ?? 0,
        body.claim_count ?? 0,
        workloadId ? JSON.stringify({ provider: "e2b", handle: workloadId }) : null,
      ],
    );
    return (r.rowCount ?? 0) > 0;
  } catch (err) {
    logger.warn(
      { taskId, err: (err as Error)?.message },
      "task.ownership_write_failed",
    );
    return false;
  }
}

/**
 * Name the sandbox this run is holding on the row that granted its lease.
 *
 * The generation this binds is the one the renewal just matched on -- what
 * `quotedGeneration` answers -- and not the attempt token's own count. On
 * the fat path the Brain mints its attempt at zero and quotes the generation
 * the acceptance issued in `run_claim` beside it, while `acquireFatLease` has
 * already pushed the row's `claim_count` to one or more -- so a fence bound to
 * the token names a generation the row stopped carrying at acceptance, and
 * every heartbeat of every fat chat turn writes nothing. That is not a lost
 * diagnostic: `platform-backfill` reads this handle to ask SaFE why a run
 * died, and its KV fallback refuses a reused sandbox (the entry's `createdAt`
 * must fall inside the run), so from the second turn of a session onward the
 * lease report is the only thing that can establish the handle at all.
 *
 * `token` null is the acquisition's shape rather than a missing value: a fat
 * row's first lease clears `attempt_id` (see acquireFatLease), so there is no
 * attempt for the write to fence against even when the body carried one, and
 * the legacy arm below -- owner, live lease, the row's own bearer, no attempt
 * open -- is the whole of the evidence there is.
 */
async function recordLeaseSandbox(
  taskId: string,
  brainId: string,
  sandbox: SandboxHandle,
  body: RunLeaseBody,
  token: AttemptToken | null,
  authorization: string | undefined,
): Promise<void> {
  const bearer = authorization?.replace(/^Bearer\s+/i, "") ?? "";
  const fence = token?.ok ? token : null;
  const generation = fence ? quotedGeneration(body, fence) : null;
  try {
    // Renewal and sandbox storage can straddle a takeover, including one by the same brain.
    //
    // Three statements' worth of question in one, because the answers differ
    // and only one of them is a fault: `fenced` is whether this caller still
    // holds the row it just renewed, `written` is whether the handle was not
    // already there. Without the split, the no-op guard below would make a
    // dropped handle and a handle recorded seconds ago both arrive as zero
    // rows -- and a silently dropped handle is the whole of this function's
    // failure mode. The guard itself is worth having: a renewal arrives every
    // few seconds for every run in the fleet and the value it carries changes
    // at most once per turn, so every heartbeat after the first would rewrite
    // the row for nothing. `FOR UPDATE` rather than a bare SELECT so the fence
    // is evaluated against the live row and holds while the UPDATE runs;
    // otherwise a takeover committing mid-statement would be re-checked
    // against snapshot values that can no longer be true.
    const r = await db.query(
      `WITH fenced AS (
         SELECT task_id,
                sandbox_workload_id AS workload,
                metadata->'sandbox' AS recorded
           FROM claw_tasks
          WHERE task_id = $1
            AND lease_owner = $2
            AND lease_expires_at > NOW()
            AND status = ANY($5::text[])
            AND (
              ($6::text IS NOT NULL AND attempt_id = $6 AND claim_count = $7
                AND (delivery_seq, delivery_count) = ($8::bigint, $9::bigint))
              -- No attempt is open, so there is none to fence against: what
              -- is left is the row's own bearer. Neither the generation nor
              -- the settled attempt belongs here -- acquireFatLease clears
              -- attempt_id and nothing else, so after a redelivery or a
              -- takeover the row carries a non-zero generation and still
              -- remembers a spent attempt, and a fence demanding either would
              -- refuse the new holder the one write it is here to make. (No
              -- backticks: this statement is a template literal.)
              OR ($6::text IS NULL AND internal_token_hash = $10 AND attempt_id IS NULL)
            )
          FOR UPDATE
       ),
       written AS (
         -- Assigned rather than COALESCEd, unlike writeRunOwnership's $3 above.
         -- There a NULL means the event carried no workload field at all and
         -- the row's own value must survive -- which is why its metadata write
         -- is skipped in the same breath, by the CASE beside it. Here a NULL is
         -- not an absent field: the sandbox parsed, so the holder did name the
         -- sandbox it is on, and NULL is what an agent-sandbox handle reduces
         -- to in a column that only ever held SaFE workload ids.
         --
         -- The column is derived from the handle it is written with, never
         -- accumulated across reports, and every writer of the pair moves both
         -- together -- platform-backfill's rememberFallback derives its own
         -- workload bind from the provider exactly like this one. COALESCE
         -- would make this the only writer that splits them, leaving the column
         -- naming a SaFE workload while the metadata names an agent-sandbox
         -- pod; resolveSandbox reads the metadata first, so the runs API would
         -- then publish a placement workload id the backfill has already
         -- concluded is not this run's sandbox. (No backticks: this statement
         -- is a template literal.)
         UPDATE claw_tasks t
            SET sandbox_workload_id = $3,
                -- Which attempt's sandbox this is, beside the handle itself.
                -- The row outlives an attempt: a redelivery takes it over and
                -- the handle its predecessor recorded stays put, so without
                -- this the backfill asks SaFE about the previous attempt's
                -- workload and writes that attempt's node, exit code and
                -- preemption onto the failing row of the one that replaced it.
                -- Brain refuses the same adoption on the KV side by comparing
                -- the attempt the entry names; this is that comparison on the
                -- row.
                --
                -- CASE and not a nested jsonb_set: a legacy lease carries no
                -- fence, $6 is then NULL, and jsonb_set with a NULL argument
                -- returns NULL -- which blanked the whole metadata column and
                -- took the handle with it.
                metadata = CASE
                  WHEN $6::text IS NOT NULL THEN jsonb_set(
                    jsonb_set(COALESCE(t.metadata, '{}'::jsonb), '{sandbox}', $4::jsonb, true),
                    '{sandbox_attempt}', to_jsonb($6::text), true)
                  -- No fence, so nothing to record about the attempt. Same rule
                  -- as the ownership writer: keep the stamp while the handle is
                  -- the one it describes, drop it when the handle changes.
                  WHEN t.metadata->'sandbox' = $4::jsonb
                    THEN jsonb_set(COALESCE(t.metadata, '{}'::jsonb), '{sandbox}', $4::jsonb, true)
                  ELSE jsonb_set(COALESCE(t.metadata, '{}'::jsonb), '{sandbox}', $4::jsonb, true)
                       - 'sandbox_attempt'
                END
           FROM fenced f
          WHERE t.task_id = f.task_id
            -- The attempt is part of what this writes, so it is part of what
            -- counts as a change. Comparing the handle pair alone meant a row
            -- whose handle another writer had already recorded was left with no
            -- attempt beside it, or with a previous attempt's.
            -- The attempt counts as a change only when this writer HAS one.
            -- Compared against an absent fence it was permanently true for any
            -- row carrying a stamp, and the branch above cannot change that
            -- stamp -- so every heartbeat retook the row lock and rewrote the
            -- same bytes, which is the cost the note above says to avoid.
            AND (f.workload IS DISTINCT FROM $3
                 OR f.recorded IS DISTINCT FROM $4::jsonb
                 OR ($6::text IS NOT NULL
                     AND COALESCE(t.metadata->>'sandbox_attempt', '') IS DISTINCT FROM $6::text))
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM fenced)  AS fenced,
              EXISTS (SELECT 1 FROM written) AS written`,
      [
        taskId, brainId,
        sandbox.provider === "e2b" ? sandbox.handle : null,
        JSON.stringify(sandbox), RENEWABLE_STATUSES,
        fence ? fence.attemptId : null,
        generation,
        fence ? fence.deliverySeq : null,
        fence ? fence.deliveryCount : null,
        fence ? null : createHash("sha256").update(bearer).digest("hex"),
      ],
    );
    // Said out loud rather than swallowed, because the two explanations are a
    // takeover this fence is here to lose to -- benign, and the renewal's own
    // next tick answers 409 -- and this fence disagreeing with the renewal's,
    // which is a defect and was invisible for exactly as long as this write
    // returned nothing. Either way the run is executing with no handle
    // recorded, which is the fact `platform-backfill` will be missing. One
    // line per tick it happens: zero lines in a healthy fleet.
    if ((r.rows[0] as { fenced?: boolean } | undefined)?.fenced !== true) {
      logger.warn(
        { taskId, brainId, attemptId: fence?.attemptId ?? null, generation },
        "run_lease.sandbox_handle_unrecorded",
      );
    }
  } catch (err) {
    // Its own key, not `writeRunOwnership`'s. The two were byte-identical --
    // same logger, same `{ taskId, err }` -- so a statement that threw here was
    // indistinguishable from an ownership write that failed, and this file's
    // convention is one key per catch (`run.lease_renew_failed`,
    // `run.lease_acquire_failed`, and the rest). What is lost when this throws
    // is the handle, which is what the name now says.
    logger.warn(
      { taskId, err: (err as Error)?.message },
      "run_lease.sandbox_handle_write_failed",
    );
  }
}

interface RunLeaseBody {
  brain_id?: string;
  sandbox?: unknown;
  /** How long the row should treat this renewal as valid. Bounded below. */
  lease_seconds?: number;
  /** "executing" or "waiting"; anything else is read as executing. */
  phase?: string;
  wait_reason?: string;
  /** Cumulative milliseconds this run has spent waiting, as the worker sees it. */
  waited_ms?: number;
  waits?: number;
  /**
   * This POST is a delivery being accepted, not a lease being extended. It
   * skips renewal outright, so a live same-owner redelivery is refused rather
   * than quietly extending a lease it was not sent to extend.
   */
  accept?: true;
  /**
   * The generation an acceptance quotes. Beside the attempt token rather than
   * instead of it: this one fences the claim, that one fences the delivery.
   */
  run_claim?: number;
  /** The attempt token (§8). Fail-closed: an omitted field is not a zero. */
  attempt_id?: string;
  claim_count?: number;
  delivery_seq?: number;
  delivery_count?: number;
  /** This attempt's running per-state totals, absent on an identity-only tick. */
  run_time?: unknown;
}

/**
 * A generation this endpoint may bind to `claim_count`, or null for absent.
 *
 * Bounded by the column rather than by sign alone: a larger integer reaches
 * the fence's `$n::int`, Postgres raises 22003, and a malformed body is then
 * answered as a server fault with no fence applied at all -- which is the one
 * outcome a generation exists to prevent. `run_claim` and the attempt token's
 * `claim_count` bind the same column, so they take the same bound.
 */
function generationOf(value: unknown): number | null | "invalid" {
  if (value === undefined || value === null) return null;
  return typeof value === "number" && Number.isInteger(value)
    && value >= 0 && value <= PG_INT4_MAX
    ? value
    : "invalid";
}

/** The attempt token, or the field that was missing from it. */
type AttemptToken =
  | { ok: true; attemptId: string; claimCount: number; deliverySeq: number; deliveryCount: number }
  | { ok: false; missing: string };

function attemptTokenOf(body: RunLeaseBody): AttemptToken {
  if (typeof body.attempt_id !== "string" || !body.attempt_id) {
    return { ok: false, missing: "attempt_id" };
  }
  for (const field of ["claim_count", "delivery_seq", "delivery_count"] as const) {
    const value = body[field];
    if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, missing: field };
  }
  return {
    ok: true,
    attemptId: body.attempt_id,
    claimCount: body.claim_count as number,
    deliverySeq: body.delivery_seq as number,
    deliveryCount: body.delivery_count as number,
  };
}

function isLegacyRunLease(body: RunLeaseBody): boolean {
  return typeof body.brain_id === "string" && body.brain_id.trim().length > 0
    && ["attempt_id", "claim_count", "delivery_seq", "delivery_count", "run_time"]
      .every((field) => !Object.hasOwn(body, field));
}

/**
 * Widest lease a worker may ask for. A long one delays noticing a dead pod.
 *
 * Shared with the timing model rather than kept here: the reaper's grace is
 * derived from the lease it is judging, so a cap only this endpoint knew about
 * would have the reaper waiting out a lease no row ever carries.
 */
const MAX_LEASE_SEC = MAX_RUN_LEASE_TTL_MS / 1000;

/**
 * How long this renewal should last.
 *
 * Missing, zero, or unparseable used to collapse to 1 second via
 * `Math.max(..., 1)`, which made the fence expire immediately: any other
 * worker could claim the row while this one was still running. Fall back to
 * the TTL the reaper is judging, then cap so a worker cannot buy more than
 * that reaper will wait.
 */
function leaseSecondsFromBody(body: RunLeaseBody): number {
  const parsed = Math.floor(Number(body.lease_seconds));
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return Math.min(effectiveRunLeaseTtlMs(RUN_LEASE_TTL_MS) / 1000, MAX_LEASE_SEC);
  }
  return Math.min(parsed, MAX_LEASE_SEC);
}

/**
 * Report a fleet whose lease is shorter than the reaper was configured for.
 *
 * The reaper's grace is derived from `RUN_LEASE_TTL_MS`, and both deployments
 * normally read that from the same secret -- but nothing makes them, and a
 * shorter lease on the worker side is the direction that hurts: the verdict
 * arrives that much earlier, which is how a run still waiting for a dead
 * worker's lock gets closed before it can be taken over. The renewal itself
 * carries what the worker believes, so the disagreement is observable here
 * rather than only in the environment nobody re-reads.
 *
 * One line per distinct value: renewals arrive every few seconds per run.
 */
const reportedLeaseSeconds = new Set<number>();
function noteLeaseDisagreement(taskId: string, requestedSec: number): void {
  // Against what the reaper actually derived from, which is the capped value:
  // comparing with the raw setting stays silent about the fleet asking for more
  // than a row can hold, and warns about a difference that is only the cap.
  if (requestedSec * 1000 >= effectiveRunLeaseTtlMs(RUN_LEASE_TTL_MS)) return;
  if (reportedLeaseSeconds.has(requestedSec)) return;
  reportedLeaseSeconds.add(requestedSec);
  logger.warn(
    { taskId, workerLeaseSec: requestedSec, reaperAssumesLeaseMs: RUN_LEASE_TTL_MS },
    "run.lease_shorter_than_reaper_assumes (RUN_LEASE_TTL_MS differs between "
    + "brain and api; the reap grace was derived from api's value)",
  );
}

/**
 * `unavailable` is not a status: the write threw, so whether the fence ran is
 * unknown to this process and nothing may be banked against it.
 *
 * It is answered with a 503 rather than a 200 carrying `status: "unknown"`.
 * The statement is a single autocommit UPDATE, so a dropped connection leaves
 * the row's fate genuinely undecided -- and a 200 asserts a success that did
 * not happen. It also lands wrong on the caller: `askRunLease` reads a 2xx
 * body into `{kind: "granted"}` whatever the status says, and today only the
 * accident that `"unknown"` is absent from `RENEWABLE_STATUSES` stops a
 * delivery from being accepted on a lease nobody granted. A 5xx is classified
 * `unresolved` instead -- which is what this outcome is, and what that type is
 * documented to mean: it says nothing about who holds the row, so a mid-run
 * heartbeat waits for the next tick and an acceptance treats it as a delivery
 * it did not take. Retrying is safe: the UPDATE is idempotent, since a second
 * application finds `attempt_id` already equal and stops incrementing the
 * generation.
 */
type RenewalOutcome =
  | { kind: "accepted"; status: string }
  | { kind: "refused" }
  | { kind: "unavailable" };

function runPhasePatch(body: RunLeaseBody): string {
  const phase = body.phase === "waiting" ? "waiting" : "executing";
  return JSON.stringify({
    phase,
    wait_reason: phase === "waiting" ? (body.wait_reason ?? null) : null,
    waited_ms: Math.max(Math.floor(Number(body.waited_ms) || 0), 0),
    waits: Math.max(Math.floor(Number(body.waits) || 0), 0),
    at: new Date().toISOString(),
  });
}

/**
 * The generation this caller quotes, which is `run_claim` whenever it sends one.
 *
 * The attempt token's own `claim_count` is the claim path's answer, and on the
 * fat path there is no claim to count: the Brain mints that attempt with a zero
 * and carries the generation the acceptance issued in `run_claim` instead.
 *
 * One definition rather than one per fence, because everything downstream of
 * the renewal has to agree with it. The UPDATE binds it to `claim_count`;
 * `reportIsCurrent` compares the nested report against the row's own column;
 * so the gate between them has to read the same value, or it refuses the
 * holder its own coverage on a body the fence just accepted.
 *
 * `generationOf` cannot answer "invalid" here: the route refuses an
 * out-of-range generation with a 400 before either statement runs.
 */
function quotedGeneration(
  body: RunLeaseBody,
  token: Extract<AttemptToken, { ok: true }>,
): number {
  return (generationOf(body.run_claim) as number | null) ?? token.claimCount;
}

/** Renew the lease and return whether its attempt fence was applied. */
async function renewRunLease(
  taskId: string,
  body: RunLeaseBody,
  token: Extract<AttemptToken, { ok: true }>,
): Promise<RenewalOutcome> {
  const leaseSec = leaseSecondsFromBody(body);
  noteLeaseDisagreement(taskId, leaseSec);
  try {
    const r = await db.query(
      `UPDATE claw_tasks
          SET lease_owner      = COALESCE($2, lease_owner),
              brain_id         = COALESCE($2, brain_id),
              lease_expires_at = NOW() + ($3::int * INTERVAL '1 second'),
              heartbeat_at     = NOW(),
              metadata         = jsonb_set(
                                   COALESCE(metadata, '{}'::jsonb),
                                   '{run_phase}',
                                   COALESCE(metadata->'run_phase', '{}'::jsonb) || $4::jsonb,
                                   true
                                 ),
              attempt_id         = $6,
              attempt_generation = CASE WHEN attempt_id IS DISTINCT FROM $6
                                        THEN attempt_generation + 1
                                        ELSE attempt_generation END,
              delivery_seq       = CASE WHEN (delivery_seq, delivery_count)
                                             < ($8::bigint, $9::bigint)
                                        THEN $8::bigint ELSE delivery_seq END,
              delivery_count     = CASE WHEN (delivery_seq, delivery_count)
                                             < ($8::bigint, $9::bigint)
                                        THEN $9::bigint ELSE delivery_count END
        WHERE task_id = $1
          AND status = ANY($5::text[])
          AND (
                lease_owner IS NULL
             OR lease_owner = $2
             OR lease_expires_at IS NULL
             OR lease_expires_at < NOW()
          )
          AND claim_count = $7
          AND (delivery_seq, delivery_count) <= ($8::bigint, $9::bigint)
          -- A settled attempt's token is spent. Clearing attempt_id is what stops
          -- a late heartbeat renewing under it, but a cleared column reads just
          -- like a run no attempt ever opened, which is the adoption arm's
          -- legitimate target -- so the id itself is remembered. (No backticks:
          -- this statement is a template literal.)
          AND $6 IS DISTINCT FROM settled_attempt_id
          AND (
                attempt_id = $6
             OR attempt_id IS NULL
             OR ((delivery_seq, delivery_count) < ($8::bigint, $9::bigint)
                 AND (lease_expires_at IS NULL OR lease_expires_at < NOW()))
          )
        RETURNING status`,
      [
        taskId,
        body.brain_id || null,
        leaseSec,
        runPhasePatch(body),
        RENEWABLE_STATUSES,
        token.attemptId,
        // Fencing on the attempt token's zero instead refuses a fat holder its
        // own heartbeat, which stands the worker down mid-turn and hands the
        // delivery back to be run again.
        quotedGeneration(body, token),
        token.deliverySeq,
        token.deliveryCount,
      ],
    );
    const status = (r.rows[0] as { status?: string } | undefined)?.status;
    return status ? { kind: "accepted", status } : { kind: "refused" };
  } catch (err) {
    logger.warn({ taskId, err: (err as Error)?.message }, "run.lease_renew_failed");
    return { kind: "unavailable" };
  }
}

async function renewLegacyRunLease(
  taskId: string, body: RunLeaseBody, authorization: string | undefined,
  runClaim: number | null,
): Promise<RenewalOutcome> {
  const bearer = authorization?.replace(/^Bearer\s+/i, "") ?? "";
  const tokenHash = createHash("sha256").update(bearer).digest("hex");
  const leaseSec = leaseSecondsFromBody(body);
  noteLeaseDisagreement(taskId, leaseSec);
  try {
    const r = await db.query(
      `UPDATE claw_tasks
          SET lease_owner = $2,
              -- Bare $2, like the lease_owner above it and unlike renewRunLease's
              -- COALESCE, because a NULL cannot reach this statement: a body with
              -- no attempt token is routed here only when isLegacyRunLease holds,
              -- and that demands a brain_id that is a string with non-blank
              -- content. Every other shape -- omitted, null, blank, non-string --
              -- fails the token check, misses the legacy test, and is answered
              -- 400 by the route before either renewal runs. Writing COALESCE
              -- here would read as though a legacy renewal may arrive without
              -- naming its worker, which is the one thing this bridge does not
              -- allow -- and it would still leave lease_owner bare above. (No
              -- backticks: this statement is a template literal.)
              brain_id = $2,
              lease_expires_at = NOW() + ($3::int * INTERVAL '1 second'),
              heartbeat_at = NOW(),
              metadata = jsonb_set(
                COALESCE(metadata, '{}'::jsonb), '{run_phase}',
                COALESCE(metadata->'run_phase', '{}'::jsonb) || $4::jsonb, true)
        WHERE task_id = $1
          AND status = ANY($5::text[])
          -- Claim rotation can race authentication; fence the bearer again here.
          AND internal_token_hash = $6
          -- Generation never clears, so entering the attempt protocol closes this
          -- bridge -- except for the holder an acceptance just installed.
          --
          -- A pre-gate renewal carries no attempt token (the acceptance does not
          -- issue one; the first in-run heartbeat opens it), so every one of them
          -- arrives here. On a row acquireFatLease took over from a worker that
          -- had run an attempt, the counters below are all non-zero and none of
          -- them is cleared by the takeover: the new holder is refused 409 on its
          -- very first heartbeat, and a 409 is the one answer the pre-gate stands
          -- down on -- so the redelivery that just took the row walks away from it
          -- and the row waits out its whole lease with nobody executing.
          --
          -- The second arm is that window and only that window. What keeps it
          -- narrow is attempt_id IS NULL: the counters it skips are the attempt
          -- protocol's fences, and a worker holding a live attempt must not
          -- renew in a shape that checks none of them. Between an acceptance and
          -- the first in-run heartbeat no attempt is open, which is exactly when
          -- a pre-gate renewal is legitimate and no other caller is in it.
          --
          -- The owner and generation conjuncts are written out for a reader, not
          -- because this arm is where they bite: the fenced claim_count test and
          -- the ownership block below already refuse every caller they would.
          -- Deleting either from here changes no outcome; deleting attempt_id
          -- IS NULL opens the bridge to a live attempt.
          AND (
            (
              attempt_generation = 0
              AND attempt_id IS NULL
              AND settled_attempt_id IS NULL
              AND (delivery_seq, delivery_count) = (0, 0)
            )
            OR (
              lease_owner = $2
              AND $7::int IS NOT NULL
              AND COALESCE(claim_count, 0) = $7::int
              AND attempt_id IS NULL
            )
          )
          -- A fenced row admits no renewal that omits the generation. Only
          -- acquireFatLease sets the flag, so a row that never went through an
          -- acceptance renews exactly as it did before.
          AND (
            COALESCE(claim_count, 0) = $7::int
            OR ($7::int IS NULL AND metadata->>'lease_fenced' IS DISTINCT FROM 'true')
          )
          AND (
            lease_owner = $2
            OR (
              (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at < NOW())
              AND (
                -- Outside the fat set -- a doorbell row, a non-chat task --
                -- takeover here is exactly what it has always been.
                NOT (${FAT_TARGET_SQL})
                -- Inside it, taking a lease this caller does not hold is an
                -- acceptance, and acceptance has arms of its own: a fenced
                -- holder, the sibling test, a generation to issue. The one
                -- shape this bridge may still take is the row that predates
                -- all of it -- a holder that cannot quote a generation, whose
                -- lapse is therefore the only evidence there is, and which
                -- carries no fence to respect. Genuinely lapsed, though: owner
                -- with no expiry and expiry with no owner are states no writer
                -- produces, and judging them is the acquisition's job.
                OR (metadata->>'lease_fenced' IS DISTINCT FROM 'true'
                    AND lease_owner IS NOT NULL
                    AND lease_expires_at IS NOT NULL
                    AND lease_expires_at < NOW())
              )
            )
          )
        RETURNING status`,
      [
        taskId, body.brain_id, leaseSec, runPhasePatch(body), RENEWABLE_STATUSES, tokenHash,
        runClaim,
      ],
    );
    const status = (r.rows[0] as { status?: string } | undefined)?.status;
    return status ? { kind: "accepted", status } : { kind: "refused" };
  } catch (err) {
    logger.warn({ taskId, err: (err as Error)?.message }, "run.legacy_lease_renew_failed");
    return { kind: "unavailable" };
  }
}

/**
 * Bank what this renewal covered, against the attempt the row still holds.
 *
 * Two fences, because the UPDATE above commits on its own and a release or
 * takeover can land between it and this read: the nested report must present
 * the token the row accepted, and the row must still hold that attempt.
 */
async function mergeRenewalCoverage(
  taskId: string,
  body: RunLeaseBody,
  token: Extract<AttemptToken, { ok: true }>,
): Promise<void> {
  const decoded = body.run_time === undefined ? null : decodeRunTimeReport(body.run_time);
  if (decoded && !decoded.ok) {
    logger.warn({ taskId, rejected: decoded.rejected }, "run_lease.run_time_rejected");
    return;
  }
  const report = decoded?.report;
  if (report && !sameAttemptToken(report, body, token)) {
    logger.warn(
      { taskId, tokenAttemptId: token.attemptId, reportAttemptId: report.attemptId },
      "run_lease.run_time_token_mismatch",
    );
    return;
  }
  // Contained for the same reason the renewal's own UPDATE is: a run that is
  // otherwise fine must not be told to stand down because its accounting could
  // not be written.
  const outcome = await mergeRenewal(taskId, token.attemptId, report)
    .catch((err) => {
      logger.warn({ taskId, err: (err as Error)?.message }, "run_lease.run_time_merge_failed");
      return "unavailable" as const;
    });
  if (outcome === "stale") {
    logger.warn({ taskId, attemptId: token.attemptId }, "run_lease.run_time_superseded");
  }
}

/** Whether a nested report speaks for the attempt the lease body presented. */
function sameAttemptToken(
  report: { attemptId: string; claimCount: number; deliverySeq: number; deliveryCount: number },
  body: RunLeaseBody,
  token: Extract<AttemptToken, { ok: true }>,
): boolean {
  return report.attemptId === token.attemptId
    // The generation the renewal above committed under, not the token's own:
    // the report has to quote the row's `claim_count` because that is what the
    // ledger's own fence compares it against, and on the fat path the token
    // carries a zero instead.
    && report.claimCount === quotedGeneration(body, token)
    && report.deliverySeq === token.deliverySeq
    && report.deliveryCount === token.deliveryCount;
}

/**
 * Why a renewal was refused, once the refusal has already been decided.
 *
 * Told to the caller as well as the log, because the two answers ask opposite
 * things of it. `superseded` means another worker holds this run: the sandbox,
 * the workspace and the delivery all belong to that worker, and the refused
 * caller must touch none of them. Anything else means nobody holds it, and the
 * caller is the only one who can hand back what it is still holding.
 *
 * `unexplained` when the lookup itself failed, which is deliberately the same
 * answer as `superseded` to a caller: standing down costs a resume, and giving
 * a live worker's sandbox and message away costs the turn.
 */
type LeaseRefusal = "superseded" | "terminal" | "missing" | "unexplained";

/**
 * A refusal, and the settlement it leaves to the caller.
 *
 * `reason` keeps exactly the meaning it has always had, so a Brain too old to
 * know the fields beside it reads this body the way it always did. That is the
 * point of saying it this way rather than by inventing a fourth `reason`: an
 * unknown reason falls into the `superseded` default, which would have the
 * refused caller bounce its delivery for its whole redelivery budget, and the
 * two sides of a rolling upgrade do not deploy in a fixed order.
 */
interface LeaseRefusalAnswer {
  reason: LeaseRefusal;
  /** See `stoppedAndUnheld`: the caller is the only one that can settle it. */
  stop?: "cancelling";
  /** The row's own generation, which the completion `stop` asks for is fenced on. */
  claim_count?: number;
}

/**
 * Whether a refused acceptance is the only thing left that can settle the row.
 *
 * A Stop taken before anyone accepted parks the row at `cancelling` and leaves
 * the confirmation to the delivery still in flight: nothing subscribes to a
 * run's interrupt subject until that run starts, so the row is the only place
 * the Stop can be told, and this POST is the only time it is read. Told plain
 * `terminal`, that delivery acks itself away -- nothing emits the interrupted
 * completion, the stopped turn is recorded nowhere, and the row waits out a
 * reaper.
 *
 * Only an acceptance is told, because its arrival is the proof that the
 * delivery is unheld and about to be discarded; a renewal is somebody's own
 * heartbeat and means what it always meant. And only while `lease_owner` is
 * null: a holder whose lease merely lapsed is still running its own interrupt,
 * and a second worker closing the row under it is precisely the damage the
 * ordering in `classifyRow` exists to prevent.
 */
function stoppedAndUnheld(
  row: RefusalRow | undefined,
  reason: LeaseRefusal,
  declaredAccept: boolean,
): boolean {
  return declaredAccept && reason === "terminal"
    && row?.status === "cancelling" && row.lease_owner === null;
}

/**
 * The statuses a live run can be in. Shared by both UPDATEs above and by the
 * classification below rather than repeated, because the answer the caller
 * acts on is only sound while all three agree on what "still running" means.
 */
const RENEWABLE_STATUSES = ["preparing", "running", "cancelling"];

/**
 * The statuses a caller that holds nothing yet may be granted a lease from.
 * Narrower than the renewable set: an owner may renew through its own
 * cancellation, but a Brain arriving at a row the user has already stopped
 * must not start executing it.
 */
const ACQUIRABLE_STATUSES = ["preparing", "running"];

/**
 * Which of the three refusals this row is.
 *
 * Ordered by how much damage the wrong answer does, which is not symmetric.
 * `superseded` tells the caller to let go of everything quietly, because what
 * it is holding belongs to the worker that took over. `terminal` tells it to
 * stop the sandbox and throw its delivery away -- and the sandbox is shared per
 * session, so a caller told that about a run someone else is driving takes the
 * live worker's sandbox and its message with it.
 *
 * So a live lease in someone else's name is answered first, whatever the status
 * says. Terminal rows keep their lease -- nothing clears `lease_owner` on the
 * way to a terminal state -- so a cancelled row carries a live one for the rest
 * of its TTL, and a worker whose pod stalled long enough to be taken over asks
 * about it in exactly that window.
 *
 * Only then the status, because the lease alone gets one case wrong: the
 * renewal refuses a live, running row only when another worker's lease is
 * unexpired, so if that lease lapses between the two statements the lease reads
 * free while the row is plainly alive. Reading that as `terminal` is the same
 * damage arrived at from the other side. A renewable row with no live rival is
 * neither refusal -- the state moved between two statements -- and
 * `unexplained` costs the caller a resume rather than the turn.
 */
function classifyRow(
  row: RefusalRow | undefined,
  brainId: string | undefined,
  runClaim: number | null,
): LeaseRefusal {
  if (!row) return "missing";
  if (row.lease_live && row.lease_owner !== (brainId || null)) return "superseded";
  // A sibling row holding the same logical message is the other worker this
  // caller must not touch anything on, whatever this row's own status says.
  if (row.sibling_holds) return "superseded";
  // Every classification follows a refused acquisition -- an established
  // owner's renewal of its own `cancelling` row succeeds and never arrives
  // here -- so a row this caller may not acquire is over as far as it is
  // concerned, and a Brain that has not accepted has nothing to hand back.
  if (!ACQUIRABLE_STATUSES.includes(row.status)) return "terminal";
  // `brain_id` is a pod name, so a pod that took a row over from itself is
  // indistinguishable from its own previous attempt by owner alone: the
  // generation is the only thing that names the loser.
  if (row.lease_fenced && runClaim !== row.claim_count) return "superseded";
  return "unexplained";
}

interface RefusalRow {
  status: string;
  lease_owner: string | null;
  lease_live: boolean | null;
  sibling_holds?: boolean | null;
  lease_fenced?: boolean | null;
  claim_count?: number | null;
}

/**
 * At most one row per `(session_id, message_id)` may ever carry holder
 * evidence. Holder evidence rather than a status list: a replayed queued
 * message opens a second row and both are `preparing` with null holder
 * columns, and a status test would refuse both.
 */
const SIBLING_HOLDER_SQL = `EXISTS (
  SELECT 1 FROM claw_tasks sibling
   WHERE sibling.session_id = claw_tasks.session_id
     AND sibling.origin = 'chat'
     AND sibling.task_id <> claw_tasks.task_id
     AND sibling.metadata->>'message_id' IS NOT NULL
     AND sibling.metadata->>'message_id' = claw_tasks.metadata->>'message_id'
     AND (
           sibling.lease_owner IS NOT NULL
        OR sibling.lease_expires_at IS NOT NULL
        OR COALESCE(sibling.claim_count, 0) > 0
     )
)`;

/**
 * The rows whose first lease is an acceptance: a fat chat delivery, or a
 * legacy one from before the marker existed, which is the same thing.
 */
const FAT_TARGET_SQL = `origin = 'chat'
  AND (metadata->>'dispatch' = 'fat' OR metadata->>'dispatch' IS NULL)`;

/** What an acquisition did to the row, or null when it matched none. */
interface LeaseGrant {
  status: string;
  /** The row's generation, present only where the statement returns one. */
  claimCount?: number;
}

function grantFrom(rows: unknown[]): LeaseGrant | null {
  const row = rows[0] as { status?: string; claim_count?: number | null } | undefined;
  if (!row?.status) return null;
  return typeof row.claim_count === "number"
    ? { status: row.status, claimCount: row.claim_count }
    : { status: row.status };
}

/**
 * Take a fat row's lease, which is how a worker accepts the delivery.
 *
 * `$5` is the acceptance discriminator: true for a body declaring `accept`,
 * and again for a flagless first lease whose renewal matched nothing -- an old
 * Brain, for which this endpoint supplies the acceptance semantics. Only the
 * declaration itself proves the caller will be fenced and will quote the
 * generation this statement issues, so the takeover arm demands it: a fresh
 * redelivery holds the lease URL and nothing else, and requiring a prior
 * generation there would name a value no admissible taker can hold.
 *
 * Two target shapes and no others: a pristine row, or a fully lapsed lease
 * whose holder was fenced. Owner with no expiry, expiry with no owner, and a
 * generation with neither are states no writer here produces, so each is
 * undefined rather than takeable.
 *
 * This is the only writer of `metadata.lease_fenced`, which the completion
 * gate, the dispatch guard and the refusal classifier all read.
 */
async function acquireFatLease(
  q: Querier,
  taskId: string,
  body: RunLeaseBody,
  leaseSec: number,
  declaredAccept: boolean,
): Promise<LeaseGrant | null> {
  const r = await q(
    `UPDATE claw_tasks
        SET lease_owner      = $2,
            lease_expires_at = NOW() + ($3::int * INTERVAL '1 second'),
            heartbeat_at     = NOW(),
            claim_count      = COALESCE(claim_count, 0) + 1,
            -- The incoming worker's attempt is not the outgoing one's, and this
            -- statement is what makes the difference unobservable if it does not
            -- say so: the takeover arm renews the lease into the future, and the
            -- renewal may only replace a non-null attempt_id when the lease has
            -- lapsed. A taken-over row would therefore refuse its new holder's
            -- every heartbeat under the dead worker's token until the lease it
            -- just granted runs out. Cleared rather than assigned because the
            -- acceptance does not carry one; the first heartbeat opens it, and a
            -- null column is exactly the adoption arm's legitimate target, and
            -- settled_attempt_id still remembers what was spent.
            attempt_id       = NULL,
            metadata         = jsonb_set(
                                 CASE
                                   WHEN metadata->'dispatch_compensation'->>'version' = '1'
                                    AND metadata->'dispatch_compensation'->>'state' = 'armed'
                                   THEN COALESCE(metadata, '{}'::jsonb) - 'dispatch_compensation'
                                   ELSE COALESCE(metadata, '{}'::jsonb)
                                 END || jsonb_build_object('lease_fenced', $6::boolean),
                                 '{run_phase}',
                                 COALESCE(metadata->'run_phase', '{}'::jsonb) || $4::jsonb,
                                 true
                               )
      WHERE task_id = $1
        AND $5::boolean
        AND ${FAT_TARGET_SQL}
        AND status = ANY($7::text[])
        AND (
              (lease_owner IS NULL AND lease_expires_at IS NULL
               AND COALESCE(claim_count, 0) = 0)
           OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL
               AND lease_expires_at < NOW()
               AND metadata->>'lease_fenced' = 'true' AND $6::boolean)
           -- A lease its own holder gave back. settleFinishedClaim with
           -- release_lease writes exactly this -- owner null, expiry stamped in
           -- the past -- and it is what every fat retry leaves behind, because
           -- nakAfterAttempt settles and releases before naking. Without an
           -- arm for it the shape matches neither of the two above: the first
           -- wants a null expiry and a zero generation, the second wants an
           -- owner. So the redelivery's acceptance answered 409 for good and
           -- the turn could never resume. The row is unheld by the same
           -- evidence the first arm trusts; what tells it apart is a generation
           -- already spent, which is a released lease and not a fresh row.
           --
           -- Gated on the acceptance flag, like the takeover arm beside it.
           -- Taking a lease is a deliberate act and a redelivery says so: the
           -- pre-gate declares accept on the one POST that opens it.
           --
           -- Ungated, this arm is reachable by any caller whose renewal matched
           -- nothing -- including a late legacy callback from the brain whose
           -- own settlement released this lease. The settled-token fence below
           -- does not stop it: that fence compares the token the caller quotes,
           -- and a legacy renewal quotes none, so it passes trivially and the
           -- callback restores an attempt the row had already settled. The flag
           -- is the only thing on the wire that separates a redelivery taking
           -- an unheld row from a straggler still talking about a finished one.
           OR (lease_owner IS NULL AND lease_expires_at IS NOT NULL
               AND lease_expires_at < NOW() AND $6::boolean)
        )
        -- Whatever arm matched, a caller quoting a token this row has already
        -- settled is the one caller settled_attempt_id exists to turn away. The
        -- pre-gate's acceptance carries no token at all, so this costs a real
        -- one nothing; it is here so the fence does not depend on nobody
        -- thinking to send one.
        AND ($8::text IS NULL OR $8 IS DISTINCT FROM settled_attempt_id)
        AND NOT ${SIBLING_HOLDER_SQL}
      RETURNING status, claim_count`,
    [
      taskId, body.brain_id, leaseSec, runPhasePatch(body), true, declaredAccept,
      ACQUIRABLE_STATUSES, body.attempt_id ?? null,
    ],
  );
  return grantFrom(r.rows);
}

/** The immutable identity an acquisition needs before it can lock or choose. */
interface LeaseTarget {
  sessionId: string | null;
  messageId: string | null;
  fat: boolean;
}

async function readLeaseTarget(taskId: string): Promise<LeaseTarget | null> {
  const r = await db.query(
    `SELECT session_id,
            metadata->>'message_id' AS message_id,
            (${FAT_TARGET_SQL}) AS fat
       FROM claw_tasks WHERE task_id = $1`,
    [taskId],
  );
  const row = r.rows[0] as
    | { session_id?: string | null; message_id?: string | null; fat?: boolean | null }
    | undefined;
  if (!row) return null;
  return {
    sessionId: row.session_id ?? null,
    messageId: row.message_id ?? null,
    fat: row.fat === true,
  };
}

/**
 * Acquire a lease, taking the per-message lock a fat acquisition needs.
 *
 * READ COMMITTED reads the sibling test's rows from a snapshot and locks
 * nothing, so two acquisitions for one logical message can each miss the
 * other's uncommitted evidence and both succeed. The lock is taken in the
 * transaction that runs the UPDATE rather than as a conjunct inside it,
 * because a conjunct is evaluated per candidate row and the planner is free to
 * evaluate the sibling subquery first -- which is the read the lock exists to
 * order. A null `message_id` takes none: it names no logical message to be the
 * second holder of.
 *
 * Only fat rows come here. Everything else -- a doorbell row, a non-chat task
 * -- is served by the renewals, both of which already take an unheld or lapsed
 * lease, so restoring a separate ordinary acquisition would add a third writer
 * of `lease_owner` saying what those two already say.
 */
async function acquireRunLease(
  taskId: string,
  body: RunLeaseBody,
  leaseSec: number,
  declaredAccept: boolean,
): Promise<LeaseGrant | null> {
  const target = await readLeaseTarget(taskId);
  if (!target?.fat) return null;
  if (!target.messageId || !target.sessionId) {
    return acquireFatLease(db.query as Querier, taskId, body, leaseSec, declaredAccept);
  }
  return inTransaction(async (q) => {
    await q("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
      target.sessionId, target.messageId,
    ]);
    return acquireFatLease(q, taskId, body, leaseSec, declaredAccept);
  });
}

async function classifyLeaseRefusal(
  taskId: string,
  brainId: string | undefined,
  // Absent under the attempt protocol, which fences on the token rather than
  // on a quoted generation; the classifier then judges on the holder alone.
  runClaim: number | null = null,
  declaredAccept = false,
): Promise<LeaseRefusalAnswer> {
  try {
    const r = await db.query(
      `SELECT status, lease_owner, lease_expires_at > NOW() AS lease_live,
              claim_count,
              metadata->>'lease_fenced' = 'true' AS lease_fenced,
              ${SIBLING_HOLDER_SQL} AS sibling_holds
         FROM claw_tasks WHERE task_id = $1`,
      [taskId],
    );
    const row = r.rows[0] as RefusalRow | undefined;
    const reason = classifyRow(row, brainId, runClaim);
    logger.warn(
      {
        taskId,
        caller: brainId ?? null,
        status: row?.status ?? "missing",
        leaseOwner: row?.lease_owner ?? null,
        refusal: reason,
      },
      "run.lease_renew_refused",
    );
    if (!stoppedAndUnheld(row, reason, declaredAccept)) return { reason };
    // The row's generation, not the caller's: the caller has none -- its
    // acceptance was refused -- and the completion it is being asked for is
    // fenced against this column. A fat retry that released its lease left a
    // fenced, non-zero row behind, and a completion quoting nothing is refused
    // as superseded, which would settle nothing after all.
    return { reason, stop: "cancelling", claim_count: Number(row?.claim_count ?? 0) };
  } catch (err) {
    logger.warn({ taskId, err: (err as Error)?.message }, "run.lease_refusal_unexplained");
    return { reason: "unexplained" };
  }
}

/**
 * Build a {@link BackendMcpCtx} for a JSON-RPC call.
 *
 * Looks up the task via `getTask` and, when it has a `session_id`, the
 * session row too, to fill `user_id` / `workspace_id` (request headers are
 * only used as a fallback for whichever of the two the session lookup
 * doesn't provide). `task`, `dag_root_task_id`, and `dag_node_id` come
 * straight from the task row.
 */
async function buildBackendMcpCtxStub(
  req: FastifyRequest,
  taskId: string,
): Promise<BackendMcpCtx> {
  const task = await getTask(taskId).catch(() => null);
  // Resolve user_id / workspace_id from the task's session so the backend
  // MCP handler does not have to trust caller-provided headers.
  let userId = (req.headers["x-user-id"] as string | undefined) ?? "";
  let workspaceId = (req.headers["x-workspace-id"] as string | undefined) ?? "";
  if (task?.session_id) {
    try {
      const r = await db.query(
        `SELECT user_id, config FROM claw_sessions WHERE session_id = $1`,
        [task.session_id],
      );
      if ((r.rowCount ?? 0) > 0) {
        const row = r.rows[0] as { user_id: string | null; config: Record<string, unknown> | null };
        if (!userId) userId = row.user_id ?? "";
        const cfg = (row.config ?? {}) as Record<string, unknown>;
        if (!workspaceId && typeof cfg.workspace_id === "string") workspaceId = cfg.workspace_id;
      }
    } catch { /* best-effort */ }
  }
  return {
    task_id: taskId,
    task: task ? (task as unknown as Record<string, unknown>) : null,
    session_id: task?.session_id ?? ((req.headers["x-session-id"] as string | undefined) ?? ""),
    user_id: userId,
    workspace_id: workspaceId,
    plugin_id: task?.plugin_id ?? undefined,
    dag_root_task_id: task?.dag_root_task_id ?? undefined,
    dag_node_id: task?.dag_node_id ?? undefined,
    log: logger,
    abortSignal: new AbortController().signal,
  };
}

export async function registerInternalTaskRoutes(app: FastifyInstance): Promise<void> {
  registerAgentDoneRoute(app);
  registerEventRoute(app);
  registerLeaseRoute(app);
  registerSteerRoute(app);
  registerAppFinishDoneRoute(app);
  registerAppFinishHandOverRoute(app);
  registerBackendMcpRoute(app);
}

/** Brain → Backend: task finished (success / failure / wait_external). */
function registerAgentDoneRoute(app: FastifyInstance): void {
  app.post<{ Params: { taskId: string }; Body: AgentDoneBody }>(
    "/v1/internal/tasks/:taskId/agent_done",
    { preHandler: internalTaskAuth("dispatched") },
    async (req, reply) => {
      const { taskId } = req.params;
      const body = req.body ?? {};
      logger.info(
        {
          taskId,
          abortReason: body.abort_reason ?? null,
          turns: body.turns ?? null,
          captures: body.captures ? Object.keys(body.captures) : [],
          artifacts: body.artifacts?.length ?? 0,
        },
        "task.agent_done.received",
      );
      try {
        await applyAgentDone(taskId, body);
      } catch (err) {
        // The database refused the values themselves, so the same body fails
        // the same way however often it is sent. A 500 told Brain to resend it,
        // and every resend re-ran the delivery until its budget ran out. 422
        // says the body is the problem; Brain then reports the run as failed
        // with a body that carries none of it. Logged without the values.
        const sqlstate = unstorableSqlState(err);
        if (!sqlstate) throw err;
        metrics.onAgentDoneRefused(sqlstate);
        logger.error({ taskId, sqlstate }, "task.agent_done.unstorable");
        return reply.status(422).send({ ok: false, error: "unstorable_result", sqlstate });
      }
      return { ok: true };
    },
  );
}

/** Brain → Backend: a finish-only app dispatch ended the run row; the task returns to its prior terminal state. */
function registerAppFinishDoneRoute(app: FastifyInstance): void {
  app.post<{ Params: { taskId: string }; Body: { brain_id?: string } }>(
    "/v1/internal/tasks/:taskId/app_finish_done",
    { preHandler: internalTaskAuth("dispatched") },
    async (req, reply) => {
      const brainId = req.body?.brain_id;
      if (!brainId) return reply.status(400).send({ ok: false, error: "brain_id required" });
      const settled = await settleFinishedAppRun(req.params.taskId, brainId);
      return settled ? { ok: true } : reply.status(409).send({ ok: false, error: "not_settled" });
    },
  );
}

/** Brain → Backend: a finish-only dispatch could not finish and is about to give the lease back. */
function registerAppFinishHandOverRoute(app: FastifyInstance): void {
  app.post<{ Params: { taskId: string }; Body: { brain_id?: string } }>(
    "/v1/internal/tasks/:taskId/app_finish_handover",
    { preHandler: internalTaskAuth("dispatched") },
    async (req, reply) => {
      const brainId = req.body?.brain_id;
      if (!brainId) return reply.status(400).send({ ok: false, error: "brain_id required" });
      return (await markFinishOnlyHandedOver(req.params.taskId, brainId))
        ? { ok: true } : reply.status(409).send({ ok: false, error: "not_holder" });
    },
  );
}

/** Brain → Backend: streaming events (assistantTextDelta / toolUse / ...). */
function registerEventRoute(app: FastifyInstance): void {
  app.post<{ Params: { taskId: string }; Body: TaskEventBody }>(
    "/v1/internal/tasks/:taskId/event",
    { preHandler: internalTaskAuth("dispatched") },
    async (req) => {
      const { taskId } = req.params;
      const body = req.body ?? {};
      logger.debug({ taskId, type: body.type ?? null }, "task.event.received");
      // CAS on `preparing` alone, which makes a duplicate or late-arriving
      // signal a no-op: a row that has since been cancelled, swept, or
      // finished must not be dragged back into running.
      if (body.type === "statusUpdate" && body.agent_status === "running") {
        const moved = await transitionStatus(taskId, ["preparing"], "running");
        if (moved) logger.info({ taskId }, "task.running");
        await recordRunOwnership(taskId, body);
      }
      // Otherwise accepted and logged, but not forwarded: this does not
      // publish to NATS `events.task.<task_id>`, so nothing fans the event out
      // to the session's SSE subscribers.
      return { ok: true };
    },
  );
}

/**
 * What a rejected `sandbox` field looked like, in terms that are safe to log.
 *
 * The handle is deliberately not among them: it is free text of up to a
 * kilobyte from a body this endpoint has just found malformed, and the line is
 * written once per renewal for as long as the Brain keeps sending it. The
 * provider and the JSON shape are what name the sending bug.
 */
function describeRejectedSandbox(value: unknown): { shape: string; provider: string | null } {
  const object = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
  const provider = object?.provider;
  return {
    shape: value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
    provider: provider === undefined ? null : String(provider).slice(0, 64),
  };
}

/**
 * Brain → Backend: this run is still alive, and here is what it is doing.
 *
 * Kept apart from the two endpoints above because it says something much
 * smaller than either: not that the run finished, not that its status changed,
 * only that a worker was still there a moment ago. Nothing here moves a row
 * between states or triggers scheduling, which is what makes it safe to call
 * every few seconds for every run in the fleet.
 */
function registerLeaseRoute(app: FastifyInstance): void {
  app.post<{ Params: { taskId: string }; Body: RunLeaseBody }>(
    "/v1/internal/tasks/:taskId/lease",
    { preHandler: internalTaskAuth("lease") },
    async (req, reply) => {
      const { taskId } = req.params;
      const body = req.body ?? {};
      // Before the body is routed to either statement, because a value the
      // fence cannot hold must be refused rather than bound: both branches
      // bind it to the same `claim_count` column.
      for (const field of ["run_claim", "claim_count"] as const) {
        if (Object.hasOwn(body, field) && generationOf(body[field]) === "invalid") {
          logger.warn({ taskId, field }, "run_lease.generation_out_of_range");
          return reply.status(400).send({
            ok: false,
            error: `${field} must be an integer between 0 and ${PG_INT4_MAX}`,
          });
        }
      }
      const sandbox = parseSandboxHandle(body.sandbox);
      if (body.sandbox !== undefined && !sandbox) {
        // Reported and dropped, never answered 400. This field names the
        // sandbox; it is not the request. A 400 refuses the lease itself, and
        // `askRunLease` reads every non-409 failure as `unresolved` -- so a
        // worker whose handle went bad keeps heartbeating into a refusal,
        // never renews, and a run that is executing perfectly well is reaped
        // as `worker_lost`. A diagnostic field must not be able to do that.
        //
        // Dropping it is not the same as accepting it: nothing unparsed
        // reaches the row, and this line says a handle arrived that could not
        // be stored, which is how the bad value stays visible instead of
        // becoming a column nobody can explain. (`run_claim` and `claim_count`
        // above keep their 400s, and the difference is not squeamishness:
        // those are bound into the fence, where a value the column cannot
        // hold makes the whole statement a server fault.)
        logger.warn(
          { taskId, ...describeRejectedSandbox(body.sandbox) },
          "run_lease.sandbox_rejected",
        );
      }
      const token = attemptTokenOf(body);
      if (!token.ok && !isLegacyRunLease(body)) {
        // A partial modern token must never fall back to the legacy bridge.
        logger.warn({ taskId, missing: token.missing }, "run_lease.missing_attempt_token");
        return reply.status(400).send({
          ok: false, error: `attempt token incomplete: ${token.missing} is required`,
        });
      }
      // A declared acceptance is not a renewal and must not be served as one:
      // it is sent to take a delivery, and extending a lease it already holds
      // would report success for something it did not take.
      const declaredAccept = body.accept === true;
      // Checked above, so "invalid" cannot reach here.
      const runClaim = generationOf(body.run_claim) as number | null;
      const outcome: RenewalOutcome = declaredAccept
        ? { kind: "refused" }
        : token.ok
          ? await renewRunLease(taskId, body, token)
          : await renewLegacyRunLease(taskId, body, req.headers.authorization, runClaim);
      if (outcome.kind === "accepted") {
        if (sandbox && typeof body.brain_id === "string" && body.brain_id.trim()) {
          await recordLeaseSandbox(
            taskId, body.brain_id, sandbox, body, token, req.headers.authorization,
          );
        }
        if (token.ok) await mergeRenewalCoverage(taskId, body, token);
        return { ok: true, status: outcome.status };
      }
      // Nothing was banked: whether the fence matched is unknown, so the
      // coverage this body carries belongs to a ledger this caller may no
      // longer write. Said as a 5xx, because the request did not succeed and
      // a retry is both safe and the right next move -- see RenewalOutcome.
      if (outcome.kind === "unavailable") {
        return reply.status(503).send({ ok: false, status: "unknown" });
      }
      // Nothing to renew is not the same as nothing to take. A fat row's first
      // lease IS the acceptance of its delivery, and a flagless first lease
      // from a Brain that predates the flag gets the same semantics, which is
      // why the discriminator is not the flag alone.
      let grant: LeaseGrant | null;
      try {
        grant = await acquireRunLease(taskId, body, leaseSecondsFromBody(body), declaredAccept);
      } catch (err) {
        logger.warn({ taskId, err: (err as Error)?.message }, "run.lease_acquire_failed");
        return reply.status(503).send({ ok: false, status: "unknown" });
      }
      if (grant) {
        // A guard, not a live path. No acquisition this fleet makes carries a
        // sandbox: `createFatPreGate`'s body() (brain, delivery/dispatch.ts)
        // sets no `sandbox` field on any POST it sends, acceptance included,
        // and nothing is provisioned before the execution gate, so there is no
        // handle in existence to name. The comment that stood here said the
        // reverse -- that this covered "a fat chat row's first lease" -- and
        // that lease IS the pre-gate's acceptance, which is exactly the POST
        // with no sandbox on it. On every acquisition a Brain actually makes,
        // the condition below is false and this costs one short-circuit.
        //
        // Kept rather than deleted, because the gap is the caller's and not the
        // protocol's: `sandbox` is an optional field of the lease body that
        // `askRunLease` serialises on every POST, acceptances among them, so an
        // acceptance starts carrying one the moment a Brain fills it in. The
        // redelivery arm of `acquireFatLease` is where that would be legitimate
        // rather than hypothetical -- a retry re-accepts a released lease on a
        // session whose registry still holds the sandbox the previous attempt
        // ran in, so `sandboxForLease` has an answer there on the very first
        // POST. Deleting this would send that handle unrecorded until the first
        // in-run heartbeat, and the window before that heartbeat is the one
        // `sandbox_pending_timeout` and a pre-first-token OOM land in -- the
        // failures whose platform reason this whole path exists to reach.
        //
        // Fenced token-less whatever the body carried: `acquireFatLease` has
        // just set `attempt_id` to NULL, so an attempt-shaped fence would
        // match nothing.
        if (sandbox && typeof body.brain_id === "string" && body.brain_id.trim()) {
          await recordLeaseSandbox(
            taskId, body.brain_id, sandbox, body, null, req.headers.authorization,
          );
        }
        return grant.claimCount === undefined
          ? { ok: true, status: grant.status }
          : { ok: true, status: grant.status, claim_count: grant.claimCount };
      }
      // A run whose turn has ended and whose workspace save is still running: its
      // completion closed the row, but its worker is still uploading from the
      // sandbox. Refused as terminal, that worker is told to let go, and the
      // sandbox's reclaimers read the closed row the same way. So its own
      // renewal is answered as granted while the save holds the session, and
      // refused as before once it is over (sessions/save-hold.ts). Not for an
      // acceptance: a redelivery of an ended turn must still read the row as gone.
      if (!declaredAccept) {
        let saving = false;
        try {
          saving = await workspaceSaveHoldsRun(
            taskId, body.brain_id,
            // The generation the renewal itself is fenced on: a fat run quotes it in
            // `run_claim`, its token's own count being zero (`quotedGeneration`).
            token.ok ? { attemptId: token.attemptId, claimCount: quotedGeneration(body, token) } : null,
          );
        } catch (err) {
          logger.warn({ taskId, err: (err as Error)?.message }, "run.lease_save_hold_unreadable");
          return reply.status(503).send({ ok: false, status: "unknown" });
        }
        if (saving) {
          logger.info({ taskId, caller: body.brain_id }, "run.lease_renew_kept_for_workspace_save");
          return { ok: true, status: "completed" };
        }
      }
      // Told which of the three refusals it was, because "two workers on one
      // run" and "this run was cancelled" ask the refused worker for opposite
      // things: one must give its sandbox and its delivery back, the other
      // must leave both alone, because they are the live worker's now.
      const refusal = await classifyLeaseRefusal(
        taskId, body.brain_id, runClaim, declaredAccept,
      );
      return reply.status(409).send({ ok: false, error: "run is not active", ...refusal });
    },
  );
}

/** Brain → Backend: the messages that wait for the running turn (sessions/steer.ts). A read: they leave the queue at its completion. */
function registerSteerRoute(app: FastifyInstance): void {
  app.get<{ Params: { taskId: string } }>(
    "/v1/internal/tasks/:taskId/steer",
    { preHandler: internalTaskAuth("lease") },
    async (req): Promise<SteerMessagesResponse> => ({ ok: true, messages: await steerMessagesFor(req.params.taskId) }),
  );
}

/**
 * Brain → Backend: Backend-side MCP tool call (JSON-RPC 2.0).
 * Supports `initialize`, `tools/list`, `tools/call` per task-design §8.2.
 */
function registerBackendMcpRoute(app: FastifyInstance): void {
  app.post<{ Params: { taskId: string }; Body: JsonRpcRequest }>(
    "/v1/internal/tasks/:taskId/backend-mcp",
    { preHandler: internalTaskAuth("dispatched") },
    async (req) => {
      const { taskId } = req.params;
      const body = (req.body ?? {}) as JsonRpcRequest;
      return handleBackendMcpRequest(body, taskId, {
        buildContext: () => buildBackendMcpCtxStub(req, taskId),
        logger,
      });
    },
  );
}

