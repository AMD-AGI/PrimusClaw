// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import pg from "pg";
import { APP_RUNS_ENABLED, CLAW_ASSISTANT_ENABLED, CLAW_ASSISTANT_MODEL_CHOICE, CLAW_ASSISTANT_MODELS, CLAW_GITHUB_REVIEW_ENABLED, CLAW_NOTIFICATIONS_ENABLED, CLAW_REMOTE_AGENTS_ENABLED, CLAW_TRIGGERS_ENABLED, DATABASE_URL, envBool, envInt } from "../config.js";
import { ensureAssistantSchema, ensureModelChoiceSchema } from "../assistant/schema.js";
import { sealPlaintextSessionCredentials } from "../auth/sealed-session-credentials.js";
import { ensureA2aPushSchema } from "../notifications/a2a-push-schema.js";
import { ensureNotificationSchema } from "../notifications/schema.js";
import { ensureServiceNoticeSchema } from "../notifications/service-notices.js";
import { notifyEntryEnabled } from "../auth/notify-caller.js";
import { ensureRemoteAgentSchema } from "../remote-agents/schema.js";
import { ensureGithubReviewSchema } from "../github-review/store.js";
import { lockBoundedMigrationClient, type MigrationLockPolicy } from "./migration-guard.js";
import { normalizeOverridable } from "../marketplace/plugin-overrides.js";
import { isTemporaryPublicViolation, requestedPluginExpiry, temporaryPublicError } from "../marketplace/plugin-expiry.js";
import { ensureCodeChangeSchema } from "../code-changes/schema.js";
import { ensureTaskArtifactSchema } from "../task-artifacts/schema.js";
import pino from "pino";
import {
  REQUIRED_SCHEMA,
  classifySchemaProblems,
  type PresentColumn,
} from "./schema-guard.js";

const logger = pino({ name: "db" });
// SCHEMA names are validated against a strict identifier whitelist before
// being interpolated into `SET search_path`. Postgres has no parameter form
// for identifiers, so naive string concat would be SQL-injectable if the env
// is operator-controlled. Allow only [A-Za-z_][A-Za-z0-9_]{0,62}.
function safeSchemaName(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(trimmed)) {
    logger.error({ raw }, "db.schema.invalid_identifier");
    throw new Error(`DB_SCHEMA must match /^[A-Za-z_][A-Za-z0-9_]{0,62}$/, got: ${raw}`);
  }
  return trimmed;
}
const DB_SCHEMA = safeSchemaName(process.env.DB_SCHEMA);
// PG_SSL_NO_VERIFY: opt-in dev flag for connecting to a cluster PG through
// a port-forward where the server presents a self-signed cert. Production
// behavior (driven by the DATABASE_URL heuristics) is unchanged when unset.
// Shared pg.Pool config. The main pool and the dedicated advisory-lock pool
// differ only in `max`; every other knob (timeouts, server-side safety valves,
// SSL) is identical.
const commonPoolConfig: pg.PoolConfig = {
  connectionString: DATABASE_URL,
  // Fail fast when the pool is saturated. node-postgres defaults to
  // connectionTimeoutMillis=0 (queue forever); under a client retry storm that
  // lets callers park indefinitely on pool.connect(), so one slow downstream
  // drains every connection and stalls unrelated routes. A finite acquire
  // timeout turns that silent cascade into a bounded, fast error.
  connectionTimeoutMillis: Number(process.env.PG_POOL_CONNECT_TIMEOUT_MS) || 5000,
  // Recycle idle connections so a fleet of replicas doesn't pin the server's
  // max_connections budget with permanently-open idle sockets. Connections in
  // use (or holding an advisory lock) are never idle, so they're unaffected.
  idleTimeoutMillis: Number(process.env.PG_POOL_IDLE_TIMEOUT_MS) || 30000,
  // Server-side safety valves applied at connection startup (libpq options),
  // so a single pathological statement or a transaction left open without
  // commit/rollback cannot pin a pooled connection (and, for the latter, hold
  // row locks). Thresholds sit well above normal query/tx durations and are
  // env-overridable.
  //
  // The tcp_keepalives_* settings are the server's side of the same idea, for
  // the one hold that is idle by design: `withLeaderLock` keeps a lockPool
  // connection idle for a whole scan while the scan's work goes through the main
  // pool. If the replica dies without its socket being closed (a node or network
  // failure, a pod whose network is torn down before the FIN gets out), the
  // server keeps that backend, and the session-scoped advisory lock on it, until
  // its own keepalive gives up -- with the server's defaults (0 = the OS's,
  // typically 7200s idle) that is over two hours, and on a daily scan every
  // replica that asks in that window skips until the next day. Measured on a
  // rolling update: the retention lock stayed with a dead pod's idle backend and
  // no new pod could take it. With these defaults the server probes after 60s
  // idle and drops the backend, and the lock with it, about two minutes after the
  // peer went away. Ignored on a Unix-socket connection.
  options:
    `-c statement_timeout=${Number(process.env.PG_STATEMENT_TIMEOUT_MS) || 30000} ` +
    `-c idle_in_transaction_session_timeout=${Number(process.env.PG_IDLE_TX_TIMEOUT_MS) || 60000} ` +
    `-c tcp_keepalives_idle=${Number(process.env.PG_TCP_KEEPALIVES_IDLE_S) || 60} ` +
    `-c tcp_keepalives_interval=${Number(process.env.PG_TCP_KEEPALIVES_INTERVAL_S) || 10} ` +
    `-c tcp_keepalives_count=${Number(process.env.PG_TCP_KEEPALIVES_COUNT) || 6}`,
  // And the client's side: a server that vanished without a FIN is noticed by
  // the socket rather than only by the next query's timeout.
  keepAlive: true,
  keepAliveInitialDelayMillis: 60_000,
  ssl:
    DATABASE_URL.includes("svc.cluster.local") ||
    DATABASE_URL.includes("ssl=true") ||
    process.env.PG_SSL_NO_VERIFY === "true"
      ? { rejectUnauthorized: false }
      : undefined,
};

/**
 * A connection of its own, outside both pools, for a session that is held for the life of the process: a `LISTEN`
 * (`remote-agents/wake-relay.ts`), which a pool would hand to someone else or close as idle. The same server, SSL and
 * keepalives as the pools; the caller connects it, watches its `error` and `end`, and ends it.
 */
export function dedicatedClient(): pg.Client {
  return new pg.Client(commonPoolConfig);
}

// Main pool: all reads and business writes. Capped and env-overridable so ops
// can tune each replica against the server's max_connections budget.
const PG_POOL_MAX = Number(process.env.PG_POOL_MAX) || 20;
const pool = new pg.Pool({
  ...commonPoolConfig,
  max: PG_POOL_MAX,
});

// Bulkhead: a dedicated pool used ONLY to acquire the per-idempotency-key
// advisory lock (see acquireIdempotencyLock in routes/sessions.ts). Physically
// separating it means a same-key create retry storm — or a slow dispatch held
// under the lock — can at worst saturate THIS pool; the main pool keeps its
// connections, so reads and unrelated writes never starve on a lock wait.
// Defaults to the main pool's size so it does NOT cap normal (distinct-key)
// create concurrency; ops can shrink it via PG_LOCK_POOL_MAX. NOTE: per-replica
// connections total (PG_POOL_MAX + PG_LOCK_POOL_MAX); keep the fleet sum under
// the server's max_connections budget.
const lockPool = new pg.Pool({
  ...commonPoolConfig,
  max: Number(process.env.PG_LOCK_POOL_MAX) || PG_POOL_MAX,
});

// Surface idle-client errors (server restart, network blip, ...) instead of
// letting node-postgres emit an unhandled 'error' event that can crash the
// process. The pool transparently re-establishes connections afterwards.
pool.on("error", (err) => logger.error({ err }, "db.pool.idle_client_error"));
lockPool.on("error", (err) => logger.error({ err }, "db.lockPool.idle_client_error"));

// The same protection for a client while a caller HOLDS it, which the two above
// do not give: a pool's 'error' handler covers its clients only while they are
// idle in it. A connection that drops while checked out emits on the client
// itself, and a client with no listener for 'error' is the one case where
// node's EventEmitter rethrows -- taking the process down rather than failing
// the query.
//
// Not hypothetical, and not rare enough to leave: four API replicas were
// restarting every few hours with
//
//   Error: Connection terminated unexpectedly
//       at Client._handleErrorEvent (pg/lib/client.js:422)
//   throw er; // Unhandled 'error' event
//
// Every long hold is exposed to it -- `withLeaderLock` keeps a client across a
// whole scan, `inTransaction` across a transaction, `acquireIdempotencyLock`
// across a whole session create -- and the blast radius is the replica, not the
// query: in-flight requests on that pod die with it, and whatever the scan was
// holding is left to the next leader.
//
// Attached on 'connect' rather than at each of the dozen call sites, because
// the ones that matter are exactly the ones a future call site will forget.
// This is additive: the pool still removes and replaces the broken client.
//
// Logging it is not the whole job, though. Surviving the drop leaves the caller
// running, and for a hold whose correctness IS the connection that is the more
// dangerous half: `withLeaderLock` takes a session-scoped advisory lock on the
// client it keeps, and the server releases that lock the instant the backend
// goes -- so from the drop onwards the scan is still walking its read-decide-act
// traversal while another replica is free to take the same lock and walk it too.
// The scan cannot notice on its own: its own work goes through `db.query` on the
// main pool, which is unaffected, and the release at the end cannot undo a
// teardown that already happened. `pg_advisory_unlock` on the dropped client
// does not even answer false -- it throws -- so the alarm written for exactly
// this condition is on the branch that a drop does not take.
//
// So the fact has to leave this listener. What it cannot do here is act on it:
// this file has no idea what the holder is doing or where it could stop, and
// ending the query for it would be the same guess at a different level. It
// publishes instead, at the one place that learns of the loss, in the two shapes
// a holder needs -- `connectionLost` for a scan that can check at a loop
// boundary, `onConnectionLost` for one parked in an await with nothing to check.
// A holder that reads neither is exactly as it was: logged, alive, uninformed.
//
// What a holder does with the fact is its own, and the two consumers so far do
// different things with it, because the work behind the lock differs. A scan
// that has lost `withLeaderLock` is told it was not the leader and its caller
// treats the pass as failed. A session create that has lost the per-key
// idempotency lock can only be refused while nothing is created: once the row
// is in and its first turn is running in a sandbox, the create is not
// retractable, so the loss is spent on saving that create's idempotency record
// somewhere still connected rather than on failing it.
//
// Watchers are called inside a try/catch, and the published shape is a callback
// rather than an `AbortSignal`, because a watcher that throws on this path must
// not become the unhandled exception the listener exists to prevent -- and a
// signal cannot offer that: `AbortController.abort()` dispatches to listeners
// itself and rethrows a listener's error from a `process.nextTick`, where no
// caller's try/catch can reach it. A holder that wants a signal can build one
// from the callback in a line, and owns what its own listeners throw.
type ClientLoss = {
  /** The error that dropped the connection; set once, by the first one. */
  err?: Error;
  /** Holders waiting to be told, dropped as soon as they have been. */
  watchers: Set<(err: Error) => void>;
};

// Keyed weakly, and per connection rather than per checkout: a client whose
// connection dropped is never handed out again (pg-pool's `_release` removes a
// client whose `_queryable` went false), so the record dies with it.
const clientLosses = new WeakMap<pg.ClientBase, ClientLoss>();

const lossOf = (client: pg.ClientBase): ClientLoss => {
  const existing = clientLosses.get(client);
  if (existing) return existing;
  const loss: ClientLoss = { watchers: new Set() };
  clientLosses.set(client, loss);
  return loss;
};

const tellWatcher = (watcher: (err: Error) => void, err: Error): void => {
  try {
    watcher(err);
  } catch (watcherErr) {
    logger.error({ err: watcherErr }, "db.client.lost_watcher_failed");
  }
};

/**
 * The error that dropped this client's connection, or undefined while it holds.
 *
 * For a holder that has somewhere to check -- the top of a scan's per-item loop
 * -- since a connection that is gone stays gone, so one read at the boundary is
 * as good as a subscription and cannot be missed by arriving late.
 */
export function connectionLost(client: pg.ClientBase): Error | undefined {
  return clientLosses.get(client)?.err;
}

/**
 * Be told when this client's connection drops. Returns an unsubscribe.
 *
 * Called immediately when the connection is already gone, so a holder that
 * subscribes after the drop is told rather than waiting for a second one that
 * will never come -- registering and checking are the same act, with no window
 * between them for the loss to land in.
 */
export function onConnectionLost(
  client: pg.ClientBase,
  watcher: (err: Error) => void,
): () => void {
  const loss = lossOf(client);
  if (loss.err) {
    tellWatcher(watcher, loss.err);
    return () => {};
  }
  loss.watchers.add(watcher);
  return () => loss.watchers.delete(watcher);
}

const surfaceClientError = (client: pg.PoolClient): void => {
  client.on("error", (err) => {
    const loss = lossOf(client);
    // Recorded before anything that can fail, and only for the first error: a
    // dropped socket usually emits twice (the backend's reason, then the close),
    // and the first one is the one that says when leadership ended.
    const firstLoss = loss.err === undefined;
    if (firstLoss) loss.err = err as Error;
    logger.error({ err }, "db.client.error");
    if (!firstLoss) return;
    const waiting = [...loss.watchers];
    loss.watchers.clear();
    for (const watcher of waiting) tellWatcher(watcher, loss.err as Error);
  });
};
pool.on("connect", surfaceClientError);
lockPool.on("connect", surfaceClientError);

if (DB_SCHEMA) {
  const setSearchPath = (client: pg.PoolClient): void => {
    client.query(`SET search_path TO "${DB_SCHEMA}"`);
  };
  pool.on("connect", setSearchPath);
  lockPool.on("connect", setSearchPath);
}

// A failover leaves connections on the server that stopped being the primary.
//
// Patroni demotes the old leader in place: its backends are terminated
// (57P01), and for a moment the Service can still route a new connection to it
// while it comes back up as a replica. Such a connection is healthy as far as
// the socket goes -- it answers every SELECT -- and refuses every write with
// 25006 for as long as it lives. `pool.query` destroys the client a statement
// failed on, but a transaction that failed was rolled back cleanly and its
// client went back to the pool, still on the replica, to fail the next
// transaction too; and the idle clients next to it were never asked at all.
// Seen on a switchover: every replica logged 25006 from the scheduler, the
// outbox, the event consumer and the assistant's tools at once.
//
// So the first failover error any statement meets -- or any idle connection,
// which a switchover terminates -- is taken as news about the whole pool, not
// about that one client: every connection opened before it is dropped, the
// idle ones when they are next checked out (whoever checks them out: every
// `connect()` of either pool goes through the check) and the held ones when
// they are released, and the statement that met it is retried once on a new
// connection when running it twice is the same as running it once: Postgres
// said it never ran, or it only reads. And a new connection of either pool is
// not handed out until the server it reached says it is the primary: for a
// few seconds the Service can still route one to the demoted server, which
// grants advisory locks as readily as any other -- a lock taken there fences
// nothing -- and refuses every write.

/** SQLSTATEs, and socket error codes, that mean this connection is not on the primary any more, or the server is going away under it. */
const FAILOVER_SQLSTATES = new Set([
  "25006", // read_only_sql_transaction: the server is a replica now
  "57P01", // admin_shutdown: a switchover terminated the backend
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now: shutting down or starting up
  "08000", "08001", "08003", "08004", "08006", // connection_exception and its kinds
  "ECONNRESET", "EPIPE", "ETIMEDOUT", // the socket went: what a server that went away without a word looks like
]);

/**
 * Of those, the ones where the statement provably did not take effect: refused
 * by a read-only server, or never let in. A 57P01 or a dropped socket can land
 * after a COMMIT took effect and before its answer, so those are not retried.
 */
const NOT_RUN_SQLSTATES = new Set(["25006", "57P03"]);

/** A Postgres or socket error that means the connection is not, or soon will not be, on the primary. */
export function isFailoverError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null | undefined;
  if (!e || typeof e !== "object") return false;
  if (typeof e.code === "string" && FAILOVER_SQLSTATES.has(e.code)) return true;
  return typeof e.message === "string" && /^Connection terminated/.test(e.message);
}

/** A failover error Postgres raised before the statement could take effect, so running it again is safe whatever it was. */
export function failedBeforeRunning(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && NOT_RUN_SQLSTATES.has(code);
}

/** Where a statement that only reads may start. */
const READ_STATEMENT = /^\s*(?:select|with|values|table|show)\b/i;
/**
 * Words a statement that only reads does not contain: a write, a lock, a sequence draw, a notification, a call into
 * code that may do any of those. Matched anywhere in the text, inside a string or a column name too, so a read that
 * happens to say one of them is not retried: a missed retry costs one error, a wrong one runs a write twice.
 */
const NOT_ONLY_A_READ =
  /\b(?:insert|update|delete|merge|truncate|copy|call|do|into|lock|notify|listen|nextval|setval|set_config|pg_advisory\w*|pg_try_advisory\w*|pg_notify|pg_terminate_backend|pg_cancel_backend|lo_\w+|dblink\w*|txid_current\w*|pg_current_xact_id\w*)\b/i;

/**
 * A single statement that only reads, so running it twice is the same as running it once: the one kind sent again
 * after a failover error that can come after a statement took effect (57P01, a dropped socket). Judged from the text,
 * and anything it cannot tell is not one.
 */
export function isIdempotentStatement(text: string): boolean {
  return READ_STATEMENT.test(text) && !text.includes(";") && !NOT_ONLY_A_READ.test(text);
}

/** How long a retry after a failover waits, so the Service has moved to the new primary. */
export const FAILOVER_RETRY_DELAY_MS = envInt("PG_FAILOVER_RETRY_DELAY_MS", 1000, { min: 0 });

let failoverGeneration = 0;
const clientGeneration = new WeakMap<pg.ClientBase, number>();

/** Whether this client was connected before the last failover this process saw. A client it never tagged is not. */
function isStale(client: pg.ClientBase): boolean {
  const born = clientGeneration.get(client);
  return born !== undefined && born < failoverGeneration;
}

/**
 * Record that a failover happened: every connection either pool holds now is
 * from before it. Safe to call for each error of a burst; each call only makes
 * the connections opened since the previous one stale too.
 */
export function noteFailover(err: unknown): void {
  failoverGeneration += 1;
  logger.warn({ code: (err as { code?: unknown })?.code, generation: failoverGeneration }, "db.failover_detected");
  for (const watcher of [...failoverWatchers]) {
    try {
      watcher();
    } catch (watcherErr) {
      logger.error({ err: watcherErr }, "db.failover_watcher_failed");
    }
  }
}

const failoverWatchers = new Set<() => void>();

/**
 * A failover this process noticed after `client` connected, as an error naming it; undefined when there was none.
 *
 * For a holder of something that lives on one server -- an advisory lock -- whose connection may still be up: a
 * failover noticed on any other connection says the server this one reached may have stopped being the primary, and a
 * lock held there fences nothing on the new one, where another replica can take the same lock. A connection that is
 * gone is `connectionLost`; this is the one still standing on a server the rest of the process has left. Stays set:
 * the generation only goes up.
 */
export function failoverSince(client: pg.ClientBase): Error | undefined {
  if (!isStale(client)) return undefined;
  return new Error(
    `a database failover was noticed after this connection was made (connection generation ${clientGeneration.get(client)}, now ${failoverGeneration})`,
  );
}

/** Be told each time a failover is noticed (`noteFailover`). Returns an unsubscribe. A watcher that throws is logged. */
export function onFailover(watcher: () => void): () => void {
  failoverWatchers.add(watcher);
  return () => failoverWatchers.delete(watcher);
}

/**
 * Connections whose server said, when they were first checked out, that it is not in recovery. A connection stays on
 * the server it reached, and a primary that is demoted ends its connections, so once is enough.
 */
const onPrimary = new WeakSet<pg.ClientBase>();
/** How many connections a checkout tries, a retry delay apart, while they all reach a server in recovery. */
const PRIMARY_CHECKOUT_ATTEMPTS = 10;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type ConnectCallback = (err: Error | undefined, client?: pg.PoolClient, done?: (release?: unknown) => void) => void;

/**
 * Every `connect()` of `p`, whoever calls it (`pool.query` included), hands out a client connected since the last
 * failover: one from before it is destroyed instead, and the next one taken, until a current one comes (a new
 * connection is current, so this ends). A client is also asked, the first time it is handed out, whether its server is
 * in recovery, and one that is is destroyed and another tried after a pause.
 */
function checkoutsCurrent(p: pg.Pool): void {
  const connectAny = p.connect.bind(p) as () => Promise<pg.PoolClient>;
  const connectCurrent = async (): Promise<pg.PoolClient> => {
    for (let standby = 0; ;) {
      const client = await connectAny();
      if (isStale(client)) {
        client.release(new Error("connected before a failover"));
        continue;
      }
      if (onPrimary.has(client)) return client;
      let inRecovery: boolean;
      try {
        inRecovery = (await client.query("SELECT pg_is_in_recovery() AS r")).rows[0].r === true;
      } catch (err) {
        client.release(err as Error);
        throw err;
      }
      // A failover noticed while the question was out makes this a connection from before it, whatever it answered.
      if (isStale(client)) {
        client.release(new Error("connected before a failover"));
        continue;
      }
      if (!inRecovery) {
        onPrimary.add(client);
        return client;
      }
      client.release(new Error("connected to a server in recovery"));
      standby += 1;
      if (standby >= PRIMARY_CHECKOUT_ATTEMPTS) {
        throw Object.assign(new Error("every connection reached a server in recovery"), { code: "25006" });
      }
      logger.warn({ attempt: standby }, "db.connection_reached_standby");
      await sleep(FAILOVER_RETRY_DELAY_MS);
    }
  };
  (p as unknown as { connect: (cb?: ConnectCallback) => Promise<pg.PoolClient> | undefined }).connect = (cb?: ConnectCallback) => {
    const current = connectCurrent();
    if (!cb) return current;
    current.then((client) => cb(undefined, client, (release) => client.release(release as Error | boolean | undefined)), (err: Error) => cb(err));
    return undefined;
  };
}

for (const p of [pool, lockPool]) {
  p.on("connect", (client) => {
    clientGeneration.set(client, failoverGeneration);
    // A switchover terminates idle and held connections alike, and that is often the first anyone hears of it.
    client.on("error", (err) => { if (isFailoverError(err)) noteFailover(err); });
  });
  // A client from before the failover is closed as it is released, so the pool
  // removes it instead of handing it out again (`_release` drops a client that
  // is ending). Covers every holder.
  p.on("release", (_err, client) => {
    if (isStale(client)) client.end().catch(() => {});
  });
}
checkoutsCurrent(pool);
checkoutsCurrent(lockPool);

/**
 * One statement on the main pool. A statement that met a failover error marks
 * the pool's connections stale; one that Postgres refused before it ran, or
 * one that only reads, is sent once more, on a connection made since, after a
 * pause long enough for the Service to point at the new primary.
 */
async function query(text: string, params?: unknown[]): Promise<pg.QueryResult> {
  try {
    return await pool.query(text, params);
  } catch (err) {
    if (!isFailoverError(err)) throw err;
    noteFailover(err);
    if (!failedBeforeRunning(err) && !isIdempotentStatement(text)) throw err;
    logger.warn({ code: (err as { code?: unknown }).code }, "db.failover_retry");
    await sleep(FAILOVER_RETRY_DELAY_MS);
    const client = await pool.connect();
    try {
      const result = await client.query(text, params);
      client.release();
      return result;
    } catch (retryErr) {
      if (isFailoverError(retryErr)) noteFailover(retryErr);
      client.release(retryErr as Error);
      throw retryErr;
    }
  }
}

export const db = {
  query,
  pool,
  lockPool,
};

/** How a caller inside a transaction sends its statements. */
export type Querier = (text: string, params?: unknown[]) => Promise<pg.QueryResult>;

/**
 * Run a sequence of statements as one transaction.
 *
 * `db.query` takes a connection per call, so a `BEGIN` sent through it fences
 * nothing: the statements after it are free to land on other connections, and
 * the `COMMIT` commits an empty transaction while their writes have already
 * committed on their own. Anything whose point is that a partial result is
 * impossible has to hold one connection for the whole sequence, which is what
 * this is for.
 *
 * The connection is destroyed rather than returned when the rollback itself
 * failed, because a connection that may still have a transaction open would
 * otherwise be handed to the next caller, whose first statement joins it.
 */
export async function inTransaction<T>(
  run: (query: Querier) => Promise<T>,
  opts: { retryOnFailover?: boolean } = {},
): Promise<T> {
  try {
    return await transactionOnce(run);
  } catch (err) {
    // Only for a caller that said `run` may run twice: the database is as it was (Postgres refused the statement
    // before it ran, or the connection went before COMMIT was sent, and the transaction rolled back), but what `run`
    // did besides is not ours to know.
    if (!opts.retryOnFailover || !neverCommitted(err)) throw err;
    logger.warn({ code: (err as { code?: unknown }).code }, "db.failover_retry");
    await sleep(FAILOVER_RETRY_DELAY_MS);
    return transactionOnce(run);
  }
}

/**
 * Failover errors a transaction met before its COMMIT was sent. Whatever the error, such a transaction did not take
 * effect: the server rolls back a transaction whose connection it ends, and one that is still there is rolled back
 * here. A failover error on the COMMIT itself is not one of them: the COMMIT may have taken effect before the answer
 * was lost.
 */
const rolledBackByFailover = new WeakSet<object>();

/**
 * Whether a failover error that ended a transaction proves it did not take effect: Postgres refused a statement before
 * it ran, or the error came before the COMMIT was sent. An error on the COMMIT itself proves nothing either way.
 */
export function neverCommitted(err: unknown): boolean {
  return failedBeforeRunning(err) || (typeof err === "object" && err !== null && rolledBackByFailover.has(err));
}

async function transactionOnce<T>(run: (query: Querier) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  let committing = false;
  try {
    try {
      // Inside the catch that rolls back, because a `BEGIN` that failed on the
      // client may still have run on the server -- which is the connection this
      // is careful not to hand on.
      await client.query("BEGIN");
      const result = await run((text, params) => client.query(text, params));
      committing = true;
      await client.query("COMMIT");
      return result;
    } catch (err) {
      // A connection on a server that is no longer the primary rolls back
      // cleanly and would go back to the pool to fail the next transaction too.
      if (isFailoverError(err)) {
        noteFailover(err);
        broken = true;
        if (!committing) rolledBackByFailover.add(err as object);
      }
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        broken = true;
        logger.warn({ err: (rollbackErr as Error)?.message }, "db.rollback_failed");
      });
      throw err;
    }
  } finally {
    client.release(broken);
  }
}

/**
 * Advisory lock id held for the whole of `initDb`.
 *
 * Every replica runs the same DDL at boot, so a rollout has N of them issuing
 * `CREATE TABLE IF NOT EXISTS` and `ADD COLUMN IF NOT EXISTS` against one
 * database at once. `IF NOT EXISTS` is not a substitute for a lock: it checks
 * and acts non-atomically, so two replicas can both find a column absent and
 * both try to add it, and the loser's error was then discarded by the catch
 * that follows most of these statements. Serialising the whole sequence costs
 * one round trip on a path that runs once per process start.
 *
 * The number is arbitrary but must never be reused for another purpose in this
 * database; advisory locks share one namespace.
 */
const SCHEMA_MIGRATION_LOCK_ID = 8_264_179_233_001;

/**
 * Advisory lock id serialising the chat-turn index against the claim path.
 * The lock above serialises migrators only, so a replica already serving can
 * claim a turn between the reconcile and the build and leave the unique index
 * INVALID on arrival. Same namespace as that id; never reuse either.
 */
export const RUN_CLAIM_FENCE_LOCK_ID = 8_264_179_233_002;

/**
 * The fence conjunct `takeClaim` carries in its UPDATE's WHERE clause. Inside
 * the statement because the claim path opens a transaction only when a soft
 * ceiling is set, and without one a lock taken by a preceding statement would
 * be released before the UPDATE it fences.
 */
export const RUN_CLAIM_FENCE_SQL =
  `pg_advisory_xact_lock_shared(${RUN_CLAIM_FENCE_LOCK_ID}) IS NOT NULL`;

/** Anything that can run a statement: the pool, a pooled client, a bare client. */
export interface StatementRunner {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

export const CHAT_TURN_CLAIM_INDEX = "idx_tasks_chat_turn_unique";

/** One counted A2A row per `(session_id, message_id)` execution. */
export const A2A_EXECUTION_INDEX = "idx_tasks_a2a_execution";

/**
 * One queued message per `(session_id, dedupe_key)`.
 *
 * What lets a caller that retries a submit -- a replayed tool call, a redelivered
 * event, a request whose answer was lost -- name the message it already queued
 * instead of queuing it again. NULL keys never collide, so every message that
 * carries none (all of them today) is unaffected.
 */
export const PENDING_DEDUPE_INDEX = "uq_pending_session_dedupe";

/**
 * The column and index above, returned rather than executed so a test builds
 * these very statements and not a copy of them.
 *
 * Plain rather than CONCURRENTLY, like `idx_pending_session` beside it: the
 * table is a queue that holds a message only until the turn in front of it
 * ends, so the build is over before it could be waited on. Nullable and
 * additive, so a replica from the previous image that never writes the column
 * keeps working against the migrated table.
 */
export function pendingMessageDedupeSchemaSql(): string[] {
  return [
    `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS dedupe_key TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${PENDING_DEDUPE_INDEX}
       ON claw_pending_messages(session_id, dedupe_key)`,
  ];
}

/**
 * Where a queued message goes when it cannot be sent.
 *
 * The queue is FIFO per session and a drain takes only the oldest row, so one
 * message that can never be dispatched holds every later message on its session
 * behind it, and is retried on every completion and every sweeper tick for as
 * long as it is there. `tasks/pending-quarantine.ts` counts each failed attempt
 * on the row and, past a bound, moves the row here and tells the session.
 */
export const PENDING_QUARANTINE_TABLE = "claw_pending_messages_quarantine";

/**
 * The failure columns on the queue and the quarantine table, returned rather
 * than executed so a test builds these very statements and not a copy of them.
 *
 * Additive and defaulted, so a replica from the previous image keeps writing
 * and draining the queue without knowing about either. The quarantine keeps the
 * message text and who sent it, and none of the queue row's credentials: it is
 * a record for the user and an operator, not something that is ever replayed.
 */
export function pendingQuarantineSchemaSql(): string[] {
  return [
    `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS drain_failures INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS drain_first_failed_at TIMESTAMPTZ`,
    `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS drain_last_error TEXT`,
    `CREATE TABLE IF NOT EXISTS ${PENDING_QUARANTINE_TABLE} (
       id               INTEGER PRIMARY KEY,
       session_id       TEXT NOT NULL,
       user_id          TEXT,
       message_id       TEXT NOT NULL,
       content          TEXT NOT NULL,
       queued_at        TIMESTAMPTZ,
       first_failed_at  TIMESTAMPTZ,
       quarantined_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       attempts         INTEGER NOT NULL,
       last_error       TEXT,
       notified_at      TIMESTAMPTZ,
       notice_attempts  INTEGER NOT NULL DEFAULT 0,
       notice_claimed_at TIMESTAMPTZ
     )`,
    // How many of the notice's events are already out, so a retried notice
    // resumes after them instead of repeating them; and which refusal the
    // notice is, so a retry says what the first attempt would have said.
    `ALTER TABLE ${PENDING_QUARANTINE_TABLE} ADD COLUMN IF NOT EXISTS notice_events INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE ${PENDING_QUARANTINE_TABLE} ADD COLUMN IF NOT EXISTS failure_reason TEXT`,
    // When the notice attempt under way began, and when the first attempt that
    // may have stored an event without recording it began: a notice that has
    // no such attempt is retried for as long as NATS is away, one that has is
    // retried only while the event stream still remembers that copy.
    `ALTER TABLE ${PENDING_QUARANTINE_TABLE} ADD COLUMN IF NOT EXISTS notice_started_at TIMESTAMPTZ`,
    `ALTER TABLE ${PENDING_QUARANTINE_TABLE} ADD COLUMN IF NOT EXISTS notice_unsure_since TIMESTAMPTZ`,
    `CREATE INDEX IF NOT EXISTS idx_pending_quarantine_session
       ON ${PENDING_QUARANTINE_TABLE}(session_id)`,
  ];
}

// Disjoint from ACTIVE_CHAT_TURN_SQL by origin, so the two unique indexes
// never constrain the same row. No status filter: a repeated pair must answer
// with the existing execution however that execution ended, or a client
// replaying one message id executes it again for every terminal row it left.
const A2A_EXECUTION_SQL = `origin = 'a2a'
        AND metadata->>'message_id' IS NOT NULL`;

// A chat row that occupies its turn, as takeClaim's sibling guard reads it.
// `origin` belongs in it: without that the index would also constrain the DAG
// and a2a rows the guard never looks at.
const ACTIVE_CHAT_TURN_SQL = `origin = 'chat'
        AND metadata->>'message_id' IS NOT NULL
        AND status IN ('preparing','running','cancelling')`;

// A row somebody is executing, or has executed, rather than an unclaimed spare.
const TURN_HOLDER_SQL = "(lease_owner IS NOT NULL OR COALESCE(claim_count, 0) > 0)";

// Pooled connections carry a 30s statement_timeout, which is right for serving
// requests and wrong for migrating: waiting on the lock behind another
// replica, or building an index on a table that has been accumulating rows for
// months, legitimately takes longer than any request may. The migration
// connection gets its own budget and is then discarded rather than returned to
// the pool carrying it.
//
// This budget is only real if the startupProbe allows it. `initDb` runs before
// the server listens, so nothing answers /health while a migration is in flight,
// on the replica doing the migrating and on every replica blocked on the lock
// behind it. The chart's api startupProbe is sized for this on purpose --
// failureThreshold 120 at periodSeconds 3, i.e. 360s against the 300s here --
// and lowering either number below the other silently reintroduces the case
// where the longest statement the code permits can never finish. Progress is not
// lost when a pod is killed mid-sequence, since each statement commits on its
// own and the re-run skips what already exists, but a single statement that
// outlives the probe's window will be started again and killed again.
/**
 * Ceiling for one CREATE INDEX CONCURRENTLY.
 *
 * Deliberately far above the migration timeout: a concurrent build scans the
 * table twice and waits out every transaction older than itself, so its runtime
 * is a property of the data and the traffic, not of the DDL. The migration
 * timeout is the wrong instrument for it -- and unlike every other statement
 * here, an interrupted concurrent build is not skipped on the next boot, it is
 * discarded and restarted from nothing.
 */
const CONCURRENT_INDEX_TIMEOUT_MS =
  Number(process.env.PG_CONCURRENT_INDEX_TIMEOUT_MS) || 30 * 60 * 1000;

const MIGRATION_STATEMENT_TIMEOUT_MS =
  envInt("PG_MIGRATION_STATEMENT_TIMEOUT_MS", 300_000);

/**
 * How many times {@link ensureChatTurnClaimIndex} reconciles and rebuilds
 * before giving up and letting `assertSchema` refuse to serve.
 *
 * Bounded, not open-ended: everything it retries is a claim that won a race
 * against an unfenced build, and a fleet claiming fast enough to win three in a
 * row will not be out-waited by a fourth attempt -- it needs an operator.
 */
const CHAT_TURN_INDEX_ATTEMPTS = 3;

/**
 * Ceiling on the chat-turn reconcile's wait for a row lock.
 *
 * Short because the wait is pathological when it happens at all: the reconcile
 * touches only the spare rows of a duplicated turn, and the one thing likely to
 * be holding one is a claim already blocked on the fence this reconcile holds.
 * Aborting and retrying costs a boot a second; waiting costs it the migration
 * timeout, or a deadlock.
 */
const RECONCILE_LOCK_TIMEOUT_MS = 5_000;

/**
 * Postgres classes that mean "somebody else had the row": 55P03 is
 * lock_not_available, which is what the lock_timeout above raises, and 40P01 is
 * deadlock_detected. Both say to try again; nothing else the reconcile can
 * raise does.
 */
const CLAIM_FENCE_RETRY_CODES = new Set(["55P03", "40P01"]);

/**
 * Fail startup when the schema the code needs is not the schema that exists.
 *
 * Most DDL above discards its error, which is right for a race between
 * replicas and wrong for everything else, and the two are not distinguishable
 * at the statement. So the outcome is checked instead of the statements: if a
 * column a request path needs is absent, the process refuses to serve rather
 * than starting and failing later on whichever request touches it first.
 */
async function assertSchema(client: pg.PoolClient): Promise<void> {
  const tables = REQUIRED_SCHEMA.map((r) => r.table);
  const present = await client.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = CURRENT_SCHEMA()
        AND table_name = ANY($1)`,
    [tables],
  );
  // The app-run tables are needed only where app runs are accepted: with
  // APP_RUNS_ENABLED off they are a warning, so a database that has not been
  // migrated for them still serves everything else.
  const { fatal: problems, warnings } = classifySchemaProblems(
    REQUIRED_SCHEMA, present.rows as PresentColumn[], APP_RUNS_ENABLED, CLAW_ASSISTANT_ENABLED,
  );
  if (warnings.length > 0) logger.warn({ problems: warnings }, "db.app_run_schema_incomplete (APP_RUNS_ENABLED is off: not fatal)");
  if (problems.length > 0) {
    logger.error({ problems }, "db.schema_incomplete");
    throw new Error(`database schema is incomplete after migration: ${problems.join("; ")}`);
  }
  await assertChatTurnClaimIndex(client);
  await assertUniqueIndexValid(
    client,
    A2A_EXECUTION_INDEX,
    "one A2A execution per (session_id, message_id) is not enforced",
  );
  await assertUniqueIndexValid(
    client,
    PENDING_DEDUPE_INDEX,
    "a retried submit with the same dedupe key would queue the message twice",
  );
}

/**
 * Refuse to serve unless the chat-turn uniqueness invariant is enforceable.
 * Alone among the indexes here this one is a correctness property, so the
 * warn-and-continue ending of {@link ensureConcurrentIndex} is wrong for it.
 * An index left INVALID enforces nothing, which is the same answer as absent.
 */
export async function assertChatTurnClaimIndex(q: StatementRunner): Promise<void> {
  await assertUniqueIndexValid(
    q,
    CHAT_TURN_CLAIM_INDEX,
    "concurrent claims of one chat turn are not serialised",
  );
}

/** An INVALID unique index enforces nothing, which is the same answer as absent. */
export async function assertUniqueIndexValid(
  q: StatementRunner,
  name: string,
  consequence: string,
): Promise<void> {
  const existing = await readIndexValidity(q, name);
  if (existing.rowCount && existing.rows[0].indisvalid) return;
  logger.error({ index: name }, "db.unique_index_unusable");
  throw new Error(
    `refusing to serve: ${name} is ${existing.rowCount ? "not valid" : "absent"}, so ${consequence}`,
  );
}

async function readIndexValidity(
  q: StatementRunner,
  name: string,
): Promise<{ rows: Array<{ indisvalid: boolean }>; rowCount: number | null }> {
  const r = await q.query(
    `SELECT i.indisvalid
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = $1
        AND n.nspname = CURRENT_SCHEMA()`,
    [name],
  );
  return { rows: r.rows as Array<{ indisvalid: boolean }>, rowCount: r.rowCount };
}

/**
 * Whether another backend may be building the index `name` right now, read from `pg_stat_progress_create_index`.
 * Exported for tests. Asked only on the deferred path (`deferToBuildsElsewhere`), never for a required index.
 *
 * Asked only about an index that exists and is not valid, which a concurrent build has already entered in the
 * catalog and reported as its `index_relid` (both happen in its first transaction, before anyone else can see the
 * entry), so a build this role can read counts only when it is that index, on that index's table. A build by a
 * role whose progress this one may not read shows NULL for both, so nothing says which index it is: it counts
 * (leaving a performance index's leftover until the next start costs a slower query, dropping a live build of it
 * costs the whole build), which is exactly why no required index asks this.
 */
export async function indexBuildInProgress(q: StatementRunner, name: string): Promise<boolean> {
  const r = await q.query(
    `WITH target AS (
       SELECT c.oid, i.indrelid FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_index i ON i.indexrelid = c.oid
        WHERE c.relname = $1 AND n.nspname = CURRENT_SCHEMA())
     SELECT 1 FROM pg_stat_progress_create_index p, target t
      WHERE p.pid <> pg_backend_pid()
        AND p.datid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND ((p.index_relid IS NULL AND p.relid IS NULL)
          OR (p.index_relid = t.oid AND p.relid = t.indrelid))`,
    [name],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * One stored row per application progress event (hosted-app design §5.7): the
 * forwarding is at least once, so the same (session, app run, producer epoch,
 * CloudEvents id) can be published again under a new stream sequence. Exported so a test builds
 * this very index and not a copy of it.
 */
export const APP_EVENT_UNIQUE_INDEX_SQL = `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_session_events_app_event
  ON claw_session_events(session_id, (data->>'app_task_id'), (COALESCE(data->>'epoch', '0')), ((data->'event')->>'id'))
  WHERE event = 'appEvent'`;

/**
 * Delete the later copies of every app event stored more than once, keeping the
 * earliest row (lowest id) of each (session, app run, CloudEvents id). Only run
 * when the unique index could not be built because such pairs exist, which is
 * how the degraded mode (index missing, repeats stored) ends instead of lasting.
 */
export const APP_EVENT_DEDUP_SQL = `DELETE FROM claw_session_events a
  USING claw_session_events b
  WHERE a.event = 'appEvent' AND b.event = 'appEvent'
    AND a.session_id = b.session_id
    AND a.data->>'app_task_id' = b.data->>'app_task_id'
    AND COALESCE(a.data->>'epoch', '0') = COALESCE(b.data->>'epoch', '0')
    AND (a.data->'event')->>'id' = (b.data->'event')->>'id'
    AND a.id > b.id`;

/** The app-event unique index, repairing stored repeats first if they are what stops it. */
export function buildAppEventIndex(client: pg.ClientBase, opts: ConcurrentIndexOptions = {}): Promise<void> {
  return ensureConcurrentIndexOrWarn(client, "uq_session_events_app_event", APP_EVENT_UNIQUE_INDEX_SQL, {
    ...opts,
    onUniqueViolation: async () => { await client.query(APP_EVENT_DEDUP_SQL); },
  });
}

/**
 * Returned rather than executed so the schema tests drive this migration itself:
 * a fixture that restates the DDL passes whatever the production statements do.
 */
export function clawTasksSchemaSql(): string[] {
  const out: string[] = [];
  taskTableSql(out);
  runColumnsSql(out);
  queueAccrualSql(out);
  return out;
}

function taskTableSql(out: string[]): void {
  out.push(`
      CREATE TABLE IF NOT EXISTS claw_tasks (
        task_id              TEXT PRIMARY KEY,
        session_id           TEXT NOT NULL,
        parent_task_id       TEXT,
        batch_id             TEXT,
        dag_id               TEXT,
        dag_node_id          TEXT,
        dag_root_task_id     TEXT,
        plugin_id            BIGINT,
        name                 TEXT NOT NULL,
        input                JSONB NOT NULL DEFAULT '{}'::jsonb,
        prompt               TEXT,
        script               JSONB,
        depends_on           TEXT[] NOT NULL DEFAULT '{}',
        priority             INT NOT NULL DEFAULT 0,
        executor             TEXT NOT NULL DEFAULT 'brain',
        mode                 TEXT NOT NULL DEFAULT 'llm',
        model                TEXT,
        tools_allowlist      JSONB NOT NULL DEFAULT '[]'::jsonb,
        skills               JSONB NOT NULL DEFAULT '[]'::jsonb,
        rules_text           TEXT,
        agent_hooks          JSONB NOT NULL DEFAULT '{}'::jsonb,
        sandbox_spec         JSONB,
        callback_url         TEXT,
        backend_mcp_url      TEXT,
        internal_token_hash  TEXT,
        brain_id             TEXT,
        sandbox_workload_id  TEXT,
        status               TEXT NOT NULL,
        failure_reason       TEXT,
        error_message        TEXT,
        output               TEXT,
        artifacts            JSONB NOT NULL DEFAULT '[]'::jsonb,
        captures             JSONB NOT NULL DEFAULT '{}'::jsonb,
        tool_stats           JSONB,
        token_usage          JSONB,
        turns                INT,
        metadata             JSONB NOT NULL DEFAULT '{}'::jsonb,
        origin               TEXT,
        workspace_id         TEXT,
        lease_owner          TEXT,
        lease_expires_at     TIMESTAMPTZ,
        heartbeat_at         TIMESTAMPTZ,
        event_seq            BIGINT NOT NULL DEFAULT 0,
        claim_count          INT NOT NULL DEFAULT 0,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        queued_at            TIMESTAMPTZ DEFAULT clock_timestamp(),
        started_at           TIMESTAMPTZ,
        deadline_at          TIMESTAMPTZ,
        completed_at         TIMESTAMPTZ
      )
  `);
  // Existing deployments predate deadline_at. Rows without one keep falling
  // back to the old started_at + BRAIN_TASK_TIMEOUT_SEC rule in the sweeper.
  out.push(
    "ALTER TABLE claw_tasks ADD COLUMN IF NOT EXISTS deadline_at TIMESTAMPTZ",
  );

}

/**
 * What turns this table into a record of runs rather than only of DAG tasks.
 * Every column arrives empty and unread, so this step only adds.
 *
 * Deliberately not added, though the design lists them:
 *   - `run_id`. `task_id` is already a ULID primary key and what every index,
 *     reference and CAS is built on; a second one is two things to keep agreeing.
 *   - `root_run_id`. `dag_root_task_id` already is it.
 *   - `on_child_failure` / `topology`. Policy for features not built yet.
 */
function runColumnsSql(out: string[]): void {
  const col = (name: string, type: string) => {
    out.push(`ALTER TABLE claw_tasks ADD COLUMN IF NOT EXISTS ${name} ${type}`);
  };
  // 'chat', 'task' or 'dag_node'. Inferring it from `dag_root_task_id` cannot
  // separate the first two, and hands a standalone task the budget meant for a
  // conversational turn. Nullable: older rows keep the inference as a fallback.
  col("origin", "TEXT");
  // Which workspace the run's files live in. The collector currently infers
  // ownership from paths, which is why it cannot safely delete anything.
  col("workspace_id", "TEXT");
  // Who is executing the run. Also ALTERed, because a deployment old enough to
  // predate the declaration above would fail the write rather than skip it.
  col("brain_id", "TEXT");
  col("sandbox_workload_id", "TEXT");
  // Worker liveness, the half of the old timeout that was never about how
  // long a run may take. Renewed by heartbeat; a lease that expires means
  // the worker is gone, which is knowable in seconds rather than hours.
  col("lease_owner", "TEXT");
  col("lease_expires_at", "TIMESTAMPTZ");
  col("heartbeat_at", "TIMESTAMPTZ");
  // Monotonic per-run event counter, so a reconnecting reader can say what
  // it has already seen instead of receiving the stream from the top.
  col("event_seq", "BIGINT NOT NULL DEFAULT 0");
  // What the platform did to this run, recorded when it ended rather than
  // fetched on read: a dispatcher polling a couple of hundred live runs every
  // thirty seconds would otherwise make that many SaFE calls per sweep, for
  // facts that stopped changing when the run did.
  col("platform_exit_code", "INT");
  col("platform_node", "TEXT");
  // The pod's own account is kept verbatim so kill-reason vocabulary can
  // evolve without rewriting stored history.
  col("platform_message", "TEXT");
  // The container's own termination reason. Separate from the message above
  // because the pod-level one describes the kills decided above the container
  // and is empty for an OOM -- which is the ending exit code 137 alone cannot
  // tell from an eviction or a deliberate stop.
  col("platform_container_reason", "TEXT");
  // Content cannot say whether a read happened -- an empty pod message is a
  // valid answer -- and these also keep two replicas off the same workload.
  col("platform_facts_resolved_at", "TIMESTAMPTZ");
  col("platform_facts_next_retry_at", "TIMESTAMPTZ");
  col("platform_facts_attempts", "INT NOT NULL DEFAULT 0");
  // A task that has already delivered its output elsewhere: uploading the tree
  // afterwards copies it again to a prefix nobody reads. Default false, because
  // with the shared-disk sync off S3 is the only durable copy of a workspace.
  col("workspace_throwaway", "BOOLEAN NOT NULL DEFAULT FALSE");
  // How many times a doorbell run has been claimed. The poison delivery
  // budget for fat messages; without it a crash-looping chat run is
  // reclaimed until deadline_at.
  col("claim_count", "INT NOT NULL DEFAULT 0");
  // When a dispatch stopped being able to say whether its publish landed, and
  // what cleanup it owes. Cleared by the publisher's compare-and-set, so an
  // elapsed horizon is the sweeper's licence to decide the row for it.
  col("dispatch_reconcile_at", "TIMESTAMPTZ");
  col("dispatch_reconcile_action", "TEXT");
  // Which attempt is executing, and how many real ones this run has had.
  // `claim_count` cannot answer the second: a claim deferred for lock contention
  // returns before execution and would look like an attempt that ran.
  col("attempt_id", "TEXT");
  col("attempt_generation", "INTEGER NOT NULL DEFAULT 0");
  // The last attempt settled on this row. `attempt_id` is cleared when one
  // ends, and a cleared column reads exactly like a run no attempt ever opened,
  // which is what the lease route's adoption arm is for.
  col("settled_attempt_id", "TEXT");
  // The fat path's per-delivery discriminator, from JetStream. A fat row
  // takes no claim, so this pair is the only value on it that advances when
  // a redelivery supersedes the attempt before it.
  col("delivery_seq", "BIGINT NOT NULL DEFAULT 0");
  col("delivery_count", "BIGINT NOT NULL DEFAULT 0");
  // Compare-and-swap token for the run's time ledger, so two heartbeats
  // merging concurrently cannot each compute against a value the other has
  // already replaced.
  col("ledger_version", "INTEGER NOT NULL DEFAULT 0");
  // Queue time. Every status change contributes its segment through the one
  // function that writes `status`, so the total is complete without any
  // caller knowing the accounting exists.
  col("queued_ms_accrued", "BIGINT NOT NULL DEFAULT 0");
  // Stable across requeues, unlike queued_at, so a late-created ledger keeps
  // the instant at which this run first became eligible for accounting.
  col("run_time_epoch_at", "TIMESTAMPTZ");
}

/** Backfill the timing anchors older rows did not carry. */
function queueAccrualSql(out: string[]): void {
  // A queued insert that omits queued_at must still open a measurable segment.
  // It stays nullable because a row can begin outside the queue.
  out.push("ALTER TABLE claw_tasks ALTER COLUMN queued_at SET DEFAULT clock_timestamp()");
  out.push(`UPDATE claw_tasks SET queued_at = created_at
        WHERE queued_at IS NULL AND status = 'queued'`);
  out.push(`UPDATE claw_tasks SET run_time_epoch_at = queued_at
        WHERE run_time_epoch_at IS NULL AND queued_at IS NOT NULL`);
}

/** `onUniqueViolation` repairs the rows that stop a UNIQUE build (23505); the build is then tried once more. */
export interface ConcurrentIndexOptions {
  onUniqueViolation?: () => Promise<void>;
  /**
   * Leave an INVALID index alone while another backend may be building it (`indexBuildInProgress`), instead of
   * dropping and rebuilding it. Only for the performance-only indexes {@link buildDeferredIndexes} builds, where a
   * leftover kept until the next start costs a slower query. Never for an index `assertSchema` requires: there a
   * leftover kept is a replica that refuses to serve, so those keep the drop and rebuild.
   */
  deferToBuildsElsewhere?: boolean;
}

async function ensureConcurrentIndex(
  client: pg.ClientBase,
  name: string,
  createSql: string,
  opts: ConcurrentIndexOptions = {},
): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`unsafe index name: ${name}`);
  }
  const readValidity = () => readIndexValidity(client, name);
  let existing = await readValidity();
  if (existing.rowCount && existing.rows[0].indisvalid) return;
  if (existing.rowCount && opts.deferToBuildsElsewhere && await indexBuildInProgress(client, name)) {
    // Not a leftover: another backend is building it right now (a replica, a release job, an operator). Dropping
    // it would throw that build away, and building it here would only wait behind it; the next start finds it
    // valid, or a real leftover if that build died.
    logger.info({ index: name }, "db.concurrent_index_build_in_progress_elsewhere");
    return;
  }
  if (existing.rowCount) {
    // Interrupted concurrent builds leave an INVALID index that IF NOT EXISTS
    // would skip forever. Remove only that unusable object before rebuilding.
    //
    // Worth naming what this cannot do: an interrupted concurrent build is the
    // one statement in this file that a re-run does not resume. Postgres has no
    // way to continue it, so the drop-and-rebuild below starts from nothing --
    // which is why the timeout above is sized for a whole build rather than for
    // ordinary DDL. If a table ever grows past that window, the fix is to build
    // the index out-of-band, not to raise the ceiling until a boot blocks on it.
    logger.warn({ index: name }, "db.concurrent_index_rebuilding_from_invalid");
    await client.query(`DROP INDEX CONCURRENTLY "${name}"`).catch((err) => {
      logger.warn({ index: name, err }, "db.concurrent_index_drop_failed");
    });
  }
  // A concurrent build is the one statement here the migration timeout is wrong
  // for: it is sized for ordinary DDL, and a CIC over a large table legitimately
  // runs longer. Exceeding it does not fail cleanly -- it leaves an INVALID
  // index that the next boot drops and rebuilds from zero, so a table too big
  // to finish in one window never finishes in any of them. Lifted for this
  // statement only, and restored afterwards whatever happens.
  await client.query(`SET statement_timeout = ${CONCURRENT_INDEX_TIMEOUT_MS}`);
  try {
    try {
      await client.query(createSql);
    } catch (err) {
      if ((err as { code?: string })?.code !== "23505" || !opts.onUniqueViolation) throw err;
      // A unique index cannot be built over rows that already break it. The caller repairs the
      // data (under the same lifted timeout), the unusable leftover goes, and the build is tried once more.
      logger.error({ index: name, err: (err as Error)?.message }, "db.concurrent_index_unique_violation_repairing");
      await opts.onUniqueViolation();
      const leftover = await readValidity();
      if (leftover.rowCount && !leftover.rows[0].indisvalid) {
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`).catch(() => {});
      }
      await client.query(createSql);
    }
  } finally {
    await client.query(`SET statement_timeout = ${MIGRATION_STATEMENT_TIMEOUT_MS}`)
      .catch(() => { /* the caller's next statement will fail loudly enough */ });
  }
  existing = await readValidity();
  if (!existing.rowCount || !existing.rows[0].indisvalid) {
    // Reported, not thrown. Every other index in this migration is created with
    // `.catch(() => {})` because an index is a performance property, not a
    // schema one -- and this is the only DDL whose failure would abort the rest
    // of the migration and skip assertSchema, the check that exists to catch
    // exactly the incomplete state a throw here produces. A missing index makes
    // one sweep slower; a half-run migration makes the deployment wrong.
    logger.warn(
      { index: name },
      "db.concurrent_index_not_valid",
    );
  }
}

/**
 * {@link ensureConcurrentIndex} for the call sites that have nothing to retry.
 * Exported for tests.
 *
 * The warn that function ends in is only reached when the build *returns* and
 * the index is still unusable, which `IF NOT EXISTS` makes a narrow case. The
 * commoner ending is the build raising -- 40P01 when it deadlocks against a
 * writer of the table it is indexing, 53100 when the sort runs out of room,
 * 57P01 when a failover takes the session, 57014 if it ever outlives the
 * ceiling above -- and that error walks straight out through the `finally`,
 * past the remaining DDL and past `assertSchema`, the check that exists to
 * catch exactly the incomplete state it produces. Which is the half-run
 * migration the warn was written to avoid, arrived at by the one path the warn
 * cannot see.
 *
 * So a build that raises is reported here for the same reason every other index
 * in this migration is created with `.catch(() => {})`: an index is a
 * performance property and a migration that stops halfway is a correctness one.
 * The indexes whose absence *is* a correctness problem are not left to this --
 * `assertSchema` refuses to serve on those at the end, with the rest of the
 * schema applied and the reason named, rather than here with an opaque
 * Postgres error and two hundred lines of DDL unapplied.
 *
 * Only what Postgres raised, though, which is what a `code` on the error means.
 * The name guard inside is a caller bug rather than a data condition, and the
 * one outcome this must not produce is a booted pod that quietly logged an
 * unvalidated identifier on its way into DDL.
 *
 * {@link ensureChatTurnClaimIndex} deliberately does not come through here: it
 * catches the throw itself, because for that index a raised build is the signal
 * to reconcile and try again rather than to give up.
 */
export async function ensureConcurrentIndexOrWarn(
  client: pg.ClientBase,
  name: string,
  createSql: string,
  opts: ConcurrentIndexOptions = {},
): Promise<void> {
  await ensureConcurrentIndex(client, name, createSql, opts).catch((err: unknown) => {
    if (typeof (err as { code?: unknown })?.code !== "string") throw err;
    logger.warn({ index: name, err }, "db.concurrent_index_build_failed");
  });
}

/**
 * Drop an index a later one has replaced, but only once the replacement is
 * actually there and usable. Exported for tests.
 *
 * Renaming an index to `_v2` and editing its predicate leaves the old object
 * behind for ever: `CREATE INDEX IF NOT EXISTS` will not alter an existing
 * predicate, so the new name is the only way to widen one -- and nothing in
 * this migration has ever removed the name it superseded. A database that has
 * booted the older code carries both from then on, and `claw_tasks` is never
 * pruned, so both are maintained on every insert and update of a table that
 * only grows.
 *
 * The check is the entire safety of this, and it is not ceremony. Concurrent
 * builds here are issued through {@link ensureConcurrentIndexOrWarn}, which
 * swallows a raised build on purpose so one failed index cannot abort the
 * remaining DDL -- which means "the CREATE above returned" says nothing about
 * whether the replacement exists. An unconditional drop after a swallowed
 * failure is precisely how a table ends up with neither index, so the
 * replacement's validity is read back from `pg_index` first and a build that
 * did not land leaves the old index exactly where it is.
 *
 * Interruption cannot lose both, in either order. The only state this can stop
 * halfway into is "replacement valid, superseded still present", which is the
 * state every deployment running today is already in; the next boot re-reads
 * and finishes the drop. A `DROP INDEX CONCURRENTLY` killed mid-flight leaves
 * the superseded index invalid and unusable by the planner -- harmless, since
 * the replacement it was cleared for is valid by then -- and `IF EXISTS` lets
 * the next boot complete it. On a fresh database the superseded name was never
 * created and the statement is a no-op.
 *
 * Failure is warned rather than thrown for the same reason every other index
 * statement in this migration is: leaving a redundant index behind costs write
 * throughput, and aborting the migration on the way to `assertSchema` costs
 * correctness. A drop that times out against a long-running reader is retried
 * by the next boot.
 */
export async function dropSupersededIndexWhenReplaced(
  client: pg.ClientBase,
  superseded: string,
  replacement: string,
): Promise<void> {
  // Same guard, and fatal for the same reason as in ensureConcurrentIndex: the
  // name is interpolated into DDL, so an unvalidated identifier reaching here
  // is a caller bug and must not be logged and booted past.
  if (!/^[a-z_][a-z0-9_]*$/.test(superseded)) {
    throw new Error(`unsafe index name: ${superseded}`);
  }
  const live = await readIndexValidity(client, replacement).catch(() => null);
  if (!live?.rowCount || !live.rows[0].indisvalid) {
    logger.warn(
      { superseded, replacement },
      "db.superseded_index_kept (its replacement is absent or invalid, so dropping this "
      + "would leave the query with no index at all)",
    );
    return;
  }
  await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${superseded}"`).catch((err) => {
    logger.warn({ superseded, err: (err as Error)?.message }, "db.superseded_index_drop_failed");
  });
}

const TURN_DEBRIS_MESSAGE =
  "a retried dispatch opened this row a second time for the same message; the turn "
  + "belongs to the row that holds it, and this one is closed so it can never be claimed";

/**
 * Close the spare rows of a chat turn that has more than one, keeping whichever
 * holds it.
 *
 * A retried dispatch's spare is the *newest* row of the group, so picking by
 * recency terminates the execution that claimed the turn. Two holders is the
 * state the index exists to forbid, and choosing which live execution to kill
 * is not a migration's decision, so that group refuses instead.
 */
async function reconcileDuplicateChatTurns(client: pg.PoolClient): Promise<void> {
  const ambiguous = await client.query<{ session_id: string; message_id: string }>(
    `SELECT session_id, metadata->>'message_id' AS message_id
       FROM claw_tasks
      WHERE ${ACTIVE_CHAT_TURN_SQL}
      GROUP BY session_id, metadata->>'message_id'
     HAVING COUNT(*) FILTER (WHERE ${TURN_HOLDER_SQL}) > 1`,
  );
  if (ambiguous.rowCount) {
    const groups = ambiguous.rows.map((r) => `${r.session_id}/${r.message_id}`);
    logger.error({ groups }, "db.chat_turn_holders_ambiguous");
    throw new Error(
      "refusing to serve: more than one active row holds the same chat turn, "
      + `so no uniqueness invariant can be established over it: ${groups.join(", ")}`,
    );
  }
  const closed = await client.query(
    `WITH ranked AS (
       SELECT task_id,
              ROW_NUMBER() OVER (
                PARTITION BY session_id, metadata->>'message_id'
                ORDER BY ${TURN_HOLDER_SQL} DESC, created_at DESC, task_id DESC
              ) AS position
         FROM claw_tasks
        WHERE ${ACTIVE_CHAT_TURN_SQL}
     )
     UPDATE claw_tasks t
        SET status         = 'failed',
            failure_reason = 'dispatch_retried',
            error_message  = $1,
            completed_at   = NOW()
       FROM ranked
      WHERE ranked.task_id = t.task_id
        AND ranked.position > 1
      RETURNING t.task_id`,
    [TURN_DEBRIS_MESSAGE],
  );
  if (!closed.rowCount) return;
  logger.warn(
    { closed: closed.rowCount, ids: closed.rows.map((r) => (r as { task_id: string }).task_id) },
    "db.chat_turn_duplicates_closed",
  );
}

/**
 * Establish the uniqueness invariant behind `takeClaim`'s sibling guard.
 *
 * The fence covers the reconcile only, and the build runs outside it. Holding
 * the fence across the build is not a stronger version of this -- it cannot
 * complete at all. `CREATE INDEX CONCURRENTLY` waits out every transaction
 * holding a write lock on claw_tasks, and a claim blocked on the fence is one
 * of them: Postgres takes the UPDATE's RowExclusiveLock on the table during
 * parse analysis, long before the `pg_advisory_xact_lock_shared` conjunct in
 * its WHERE is ever evaluated. So the build waits on the claim's virtual
 * transaction, the claim waits on the fence the build's own session holds, and
 * the deadlock detector picks one of them to kill -- either aborting the
 * migration into a crashloop, since an interrupted concurrent build is
 * discarded and restarted from nothing, or failing claims fleet-wide for the
 * length of the build.
 *
 * What the fence bought is therefore bought differently: a claim that lands
 * during the unfenced build can still write the duplicate that makes the build
 * arrive INVALID (or refuse with 23505, which leaves it INVALID too), and that
 * outcome is recovered from rather than prevented -- the next attempt's
 * reconcile closes the spare and {@link ensureConcurrentIndex} drops the
 * unusable object before rebuilding.
 *
 * Exported for tests: what it guarantees is which statements it issues in which
 * order, and every one of the endings below is unreachable from `initDb` alone.
 */
export async function ensureChatTurnClaimIndex(client: pg.PoolClient): Promise<void> {
  // Probed before the fence, not under it. The fence is exclusive and every
  // claim takes it shared, so taking it at all stalls the fleet's claims until
  // it is let go -- and this function runs on every boot: every restart, every
  // scale-up, every rolling deploy would pay that wait even though there is
  // nothing to reconcile. The work below is needed only when the index is
  // absent or INVALID, which is the migration boot and the boot after an
  // interrupted one; those are the only boots that should be able to block a
  // claim, and there the stall is one statement rather than a whole build.
  //
  // Racing two boots into the same conclusion is safe: `initDb` holds the
  // migration lock across its entire run and discards the connection rather
  // than returning it, so the second boot's probe here reads whatever the
  // first one finished.
  const valid = await readIndexValidity(client, CHAT_TURN_CLAIM_INDEX);
  if (valid.rowCount && valid.rows[0].indisvalid) return;

  for (let attempt = 1; attempt <= CHAT_TURN_INDEX_ATTEMPTS; attempt++) {
    await client.query("SELECT pg_advisory_lock($1)", [RUN_CLAIM_FENCE_LOCK_ID]);
    // Per attempt, and read before the build below rather than after it.
    let lockTimeoutRestored = true;
    try {
      // Bounded, because a claim blocked on the fence on the admission-lock
      // path is holding the `FOR UPDATE` tuple lock its preceding statement
      // took, and that row may be one this reconcile is closing. Waiting for it
      // unboundedly is the same cycle the build was moved out of the hold to
      // avoid, one lock tag down. Scoped like the concurrent build's ceiling
      // above -- set for these statements only, restored whatever happens.
      await client.query(`SET lock_timeout = ${RECONCILE_LOCK_TIMEOUT_MS}`);
      try {
        await reconcileDuplicateChatTurns(client);
      } finally {
        // Recorded rather than swallowed, because the reason given for
        // swallowing it -- the next statement will fail loudly enough -- is not
        // true of this one. The next statement is the concurrent build below:
        // it sets `statement_timeout` and never touches `lock_timeout`, so it
        // would succeed in saying nothing and then run the whole CREATE INDEX
        // CONCURRENTLY under this five-second ceiling. A concurrent build waits
        // out every transaction older than itself on claw_tasks and exceeds
        // five seconds as a matter of course, so it would raise 55P03 -- which
        // this function reads as "somebody else had the row" -- and all three
        // attempts would drop and rebuild a perfectly buildable index chasing a
        // setting this block leaked.
        lockTimeoutRestored = await client.query("RESET lock_timeout").then(
          () => true,
          (err: unknown) => {
            logger.warn({ err, attempt }, "db.chat_turn_reconcile_lock_timeout_leaked");
            return false;
          },
        );
      }
    } catch (err) {
      // Only the lock-wait classes are retried. `reconcileDuplicateChatTurns`
      // refuses a turn held by two live executions, and retrying that refusal
      // three times before reporting it would bury the one error an operator
      // has to read.
      if (!CLAIM_FENCE_RETRY_CODES.has((err as { code?: string })?.code ?? "")) {
        // Reported here rather than rethrown, for the same reason the build
        // below is caught: this runs in the middle of `initDb`, and the refusal
        // it raises carries no `code`, so an error leaving this function takes
        // the remaining DDL and `assertSchema` with it. That is the half-run
        // migration the two catches around the build exist to prevent, arrived
        // at by the one path neither of them covers -- and the worse version of
        // it, because the operator is left with an incomplete schema *and* a
        // deployment that will not say what else is missing.
        //
        // The refusal is deferred, not dropped. Nothing builds the index after
        // this, so `assertChatTurnClaimIndex` refuses to serve at the end of
        // the migration -- the same answer, with the whole schema applied --
        // and the groups that caused it are already named in the
        // `db.chat_turn_holders_ambiguous` error above.
        logger.error({ err, attempt }, "db.chat_turn_reconcile_failed");
        return;
      }
      logger.warn({ err, attempt }, "db.chat_turn_reconcile_retry");
      continue;
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [RUN_CLAIM_FENCE_LOCK_ID]);
    }
    // Starting the build under a ceiling this function set and cannot prove it
    // gave back is the misattribution described above, so the attempt ends
    // here instead. The next one issues both the SET and the RESET again, which
    // is what makes a failed restore recoverable rather than terminal; if none
    // of them restores it, the fall-through below is the same refusal every
    // other exhausted path takes.
    if (!lockTimeoutRestored) continue;
    try {
      await ensureConcurrentIndex(
        client,
        CHAT_TURN_CLAIM_INDEX,
        `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${CHAT_TURN_CLAIM_INDEX}
           ON claw_tasks(session_id, (metadata->>'message_id'))
         WHERE ${ACTIVE_CHAT_TURN_SQL}`,
      );
    } catch (err) {
      // A duplicate written by a claim racing the unfenced build does not come
      // back as a quietly invalid index: the build raises 23505 and leaves the
      // index INVALID, so the validity read below is never reached. Caught
      // rather than propagated because a throw here would abort the rest of the
      // migration and skip assertSchema, the check that exists to catch exactly
      // the incomplete state a throw produces.
      logger.warn({ err, attempt }, "db.chat_turn_index_build_retry");
      continue;
    }
    const built = await readIndexValidity(client, CHAT_TURN_CLAIM_INDEX);
    if (built.rowCount && built.rows[0].indisvalid) return;
  }
  // Falls through deliberately. `assertChatTurnClaimIndex` runs at the end of
  // the migration and refuses to serve on an index that is absent or INVALID,
  // which is the same answer with the rest of the schema still migrated.
  logger.error({ attempts: CHAT_TURN_INDEX_ATTEMPTS }, "db.chat_turn_index_attempts_exhausted");
}

/**
 * How long one startup DDL statement may wait for its table lock, and how often
 * it tries. See `infra/migration-guard.ts`: without a bound, a statement queued
 * behind one open transaction holds up every query on that table, the serving
 * replicas' included, for as long as that transaction lasts.
 */
export const MIGRATION_LOCK_POLICY: MigrationLockPolicy = {
  lockTimeoutMs: envInt("PG_MIGRATION_LOCK_TIMEOUT_MS", 3_000, { min: 1 }),
  attempts: envInt("PG_MIGRATION_LOCK_ATTEMPTS", 10, { min: 1 }),
  backoffMs: 500,
  maxBackoffMs: 4_000,
};

/** Run schema migrations on startup. */
/**
 * Events the consumer set aside rather than retry for ever (events/poison.ts): one that is not
 * JSON, one the database refused after sanitising, or one that kept failing while other events
 * were stored. The event is kept, sanitised and with credential-shaped content masked like a
 * stored event, in a bytea, so it can be inspected or replayed. Hard-deleted with its session (sessions/teardown.ts). Exported so a test harness
 * builds the table from this statement rather than from a copy of it.
 */
export const EVENT_QUARANTINE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS claw_event_quarantine (
    id              BIGSERIAL PRIMARY KEY,
    event_id        TEXT NOT NULL,
    session_id      TEXT NOT NULL,
    UNIQUE (event_id, session_id),
    subject         TEXT NOT NULL,
    stream_seq      BIGINT,
    event_type      TEXT,
    reason          TEXT NOT NULL,
    deliveries      INTEGER NOT NULL,
    last_error      TEXT,
    payload         BYTEA NOT NULL,
    published_at    TIMESTAMPTZ,
    quarantined_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )
`;

export async function initDb(): Promise<void> {
  const client = lockBoundedMigrationClient(await pool.connect(), MIGRATION_LOCK_POLICY);
  try {
    await client.query(`SET statement_timeout = ${MIGRATION_STATEMENT_TIMEOUT_MS}`);
    await client.query("SELECT pg_advisory_lock($1)", [SCHEMA_MIGRATION_LOCK_ID]);
    // Base tables. Historically these were created by the V1 backend; on a
    // standalone V2 deployment they must be provisioned here. CREATE TABLE
    // IF NOT EXISTS is a no-op when V1 already owns the table, and the
    // subsequent ALTER TABLE ADD COLUMN IF NOT EXISTS statements fill in
    // any V2-only columns that may be missing from a V1-era table.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_sessions (
        session_id     TEXT PRIMARY KEY,
        name           TEXT DEFAULT '',
        user_id        TEXT DEFAULT 'default',
        mode           TEXT DEFAULT '',
        agent_status   TEXT DEFAULT 'idle',
        agent_id       TEXT DEFAULT '',
        system_prompt  TEXT DEFAULT '',
        status         TEXT DEFAULT 'active',
        config         JSONB DEFAULT '{}'::jsonb,
        brain_id       TEXT DEFAULT '',
        hands_id       TEXT DEFAULT '',
        brain_url      TEXT DEFAULT '',
        hands_url      TEXT DEFAULT '',
        created_at     TIMESTAMPTZ DEFAULT NOW(),
        updated_at     TIMESTAMPTZ DEFAULT NOW(),
        deleted_at     TIMESTAMPTZ
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_session_events (
        id          SERIAL PRIMARY KEY,
        event_id    TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        UNIQUE (event_id, session_id),
        event       TEXT NOT NULL,
        data        JSONB DEFAULT '{}'::jsonb,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        deleted_at  TIMESTAMPTZ
      )
    `);

    await client.query(EVENT_QUARANTINE_TABLE_SQL);

    // One row per one-time data migration that has finished, so a start that
    // finds its row skips the pass instead of re-reading a table to find out
    // there is nothing left to do (events/legacy-event-ids.ts).
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_schema_markers (
        name     TEXT PRIMARY KEY,
        done_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Idempotency cache for POST /v1/sessions (and any future create-then-side-effect
    // endpoint).  Key is scoped by (user_id, route) so two different users sending
    // the same client-generated UUID don't collide.  Status code + response body are
    // replayed verbatim on the second hit so retries are safe even after partial
    // failures.  Expired rows are ignored on read and can be swept later.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_idempotency_keys (
        idem_key     TEXT NOT NULL,
        user_id      TEXT NOT NULL,
        route        TEXT NOT NULL,
        status_code  INT  NOT NULL,
        response     JSONB NOT NULL,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        expires_at   TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (user_id, route, idem_key)
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_idem_expires ON claw_idempotency_keys(expires_at)",
    ).catch(() => {});

    // Idempotently add V2 columns when the base table pre-exists from V1.
    const addCol = async (col: string, type: string) => {
      await client.query(`ALTER TABLE claw_sessions ADD COLUMN IF NOT EXISTS ${col} ${type}`).catch(() => {});
    };
    await addCol("user_id", "TEXT DEFAULT 'default'");
    await addCol("mode", "TEXT DEFAULT ''");
    await addCol("agent_status", "TEXT DEFAULT 'idle'");
    await addCol("brain_id", "TEXT DEFAULT ''");
    await addCol("hands_id", "TEXT DEFAULT ''");
    await addCol("brain_url", "TEXT DEFAULT ''");
    await addCol("hands_url", "TEXT DEFAULT ''");
    await addCol("context_id", "TEXT DEFAULT ''");
    await addCol("a2a_caller_id", "TEXT DEFAULT ''");
    await addCol("parent_session_id", "TEXT");
    await addCol("team_role", "TEXT DEFAULT ''");
    // Which turn holds the gate, so a release made on one run's behalf cannot
    // open it under a later one. NULL is the correct value for a session gated
    // before this column existed, and every reader treats it as fail-closed.
    await addCol("agent_gate_message_id", "TEXT");
    // The model this session's turns ask the gateway for. NULL is the correct
    // value for every session created before the column existed and for one that
    // never chose: such a turn carries no model and Brain uses its DEFAULT_MODEL.
    await addCol("model", "TEXT");
    // The reasoning effort this session's turns ask for (low, medium, high). NULL: none is sent and the model's own default applies.
    await addCol("effort", "TEXT");
    // Until when a drain of the session's queue is under way (`sessions/drain-claim.ts`). NULL: none is.
    await addCol("pending_drain_until", "TIMESTAMPTZ");
    // The workspace save the session's last turn left running, and until when its next turn waits for it in the queue
    // rather than on Brain's workspace lock (`sessions/save-hold.ts`). NULL: none.
    await addCol("workspace_save_id", "TEXT");
    await addCol("workspace_save_until", "TIMESTAMPTZ");
    // The run whose save that is: its sandbox is not reclaimed and its lease renewal is not refused as terminal while the
    // save runs, though its row is already closed (`sessions/save-hold.ts`). NULL: none.
    await addCol("workspace_save_task_id", "TEXT");
    // When the session was last archived, which is what SESSION_RETENTION_DAYS
    // counts from (sessions/retention.ts). NULL for one archived before this
    // column existed, which retention reads as its updated_at instead.
    await addCol("archived_at", "TIMESTAMPTZ");
    await client.query("CREATE INDEX IF NOT EXISTS idx_sessions_user ON claw_sessions(user_id, created_at DESC)").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_sessions_context ON claw_sessions(context_id) WHERE context_id != ''").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_sessions_a2a_caller ON claw_sessions(a2a_caller_id) WHERE a2a_caller_id != ''").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON claw_sessions(parent_session_id) WHERE parent_session_id IS NOT NULL").catch(() => {});

    // V2-only tables
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_conversation_turns (
        id           SERIAL PRIMARY KEY,
        session_id   TEXT NOT NULL,
        turn_index   INT NOT NULL,
        role         TEXT NOT NULL,
        content      TEXT NOT NULL,
        tool_calls   JSONB DEFAULT '[]',
        tool_results JSONB DEFAULT '[]',
        token_count  INT,
        created_at   TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_turns_session ON claw_conversation_turns(session_id, turn_index)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_session_summaries (
        session_id       TEXT PRIMARY KEY,
        summary          TEXT NOT NULL,
        summarized_up_to INT NOT NULL DEFAULT 0,
        token_count      INT,
        updated_at       TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_pending_messages (
        id          SERIAL PRIMARY KEY,
        session_id  TEXT NOT NULL,
        content     TEXT NOT NULL,
        user_id     TEXT DEFAULT 'default',
        priority    TEXT DEFAULT 'normal',
        created_at  TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pending_session ON claw_pending_messages(session_id, created_at)`);
    await client.query(`ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS plugin_id INTEGER`).catch(() => {});
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS tool_ids JSONB DEFAULT '[]'::jsonb`,
    ).catch(() => {});
    // workspace_id: SaFE workspace (== K8s namespace) the next-turn task should
    // target. Nullable so older queued rows keep working (Brain falls back to
    // SANDBOX_NAMESPACE when the replayed task has no workspace_id).
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS workspace_id TEXT`,
    ).catch(() => {});
    // SaFE platform API key + inference virtual key at enqueue time (replay has no HTTP auth context).
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS platform_key TEXT`,
    ).catch(() => {});
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS llm_api_key TEXT`,
    ).catch(() => {});
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS credentials_blob TEXT`,
    ).catch(() => {});
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS image TEXT`,
    ).catch(() => {});
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS resources JSONB`,
    ).catch(() => {});
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS timeout INTEGER`,
    ).catch(() => {});
    // The declared environment topology, frozen with the rest of the request.
    // A queued message is dispatched later from this row alone, so a column
    // the queue does not carry is a field that silently disappears for anyone
    // who sent a second message while the first was still running -- and for
    // this field, disappearing means running a 64-node job on one node.
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS topology JSONB`,
    ).catch(() => {});
    // The request's `tools_allowlist`, for the same reason as `topology`: a
    // queued message is sent on from this row alone.
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS tools_allowlist JSONB`,
    ).catch(() => {});
    // The files sent with the message (`channel_context.files`), for the same reason.
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS files JSONB`,
    ).catch(() => {});
    // Whether the running turn may read the message (sessions/steer.ts), whether it runs on a read-only token, when that token ends, and
    // the MCP servers of such a message, whose tools are all it has.
    for (const column of [
      "steer BOOLEAN NOT NULL DEFAULT FALSE", "read_only BOOLEAN NOT NULL DEFAULT FALSE", "mcp_servers JSONB", "credential_expires_at TIMESTAMPTZ",
    ]) {
      await client.query(`ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS ${column}`).catch(() => {});
    }
    // How many times replaying this message has been refused a workspace.
    //
    // The replay is driven by a redelivered completion event, which the consumer
    // naks for ten seconds and has no delivery ceiling, so a refusal that is not
    // going to clear on its own -- a partial migration, a broken unique index --
    // turns one queued message into a permanent loop. Counted on the row because
    // the row is the only thing that survives the nak: `created_at` cannot stand
    // in for it, since a queued message legitimately waits hours behind the turn
    // in front of it before the first attempt is even made.
    await client.query(
      `ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS bind_attempts INTEGER NOT NULL DEFAULT 0`,
    ).catch(() => {});
    // The key a retried submit is recognised by (see submitSessionMessage). Like
    // the rest of this block the statements discard their error; what is asserted
    // is the outcome -- `assertSchema` names the column, and refuses to serve
    // without a valid unique index, since an index that is not there enforces
    // nothing and a retry would then queue the message twice without a sound.
    for (const sql of pendingMessageDedupeSchemaSql()) await client.query(sql).catch(() => {});
    // What isolates a message that cannot be sent (tasks/pending-quarantine.ts).
    // Discarding errors like the rest of this block; `assertSchema` names the
    // columns and the table, so a deployment without them refuses to start.
    for (const sql of pendingQuarantineSchemaSql()) await client.query(sql).catch(() => {});

    // Long-term memory entries (Phase 1)
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_memory_entries (
        id              SERIAL PRIMARY KEY,
        user_id         TEXT NOT NULL,
        category        TEXT NOT NULL,
        content         TEXT NOT NULL,
        content_tsv     tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
        importance      REAL DEFAULT 0.5,
        source_session  TEXT,
        source_type     TEXT DEFAULT 'auto',
        access_count    INT DEFAULT 0,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        last_accessed   TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query("ALTER TABLE claw_memory_entries ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL").catch(() => {});
    // NULL marks a plain user-memory row, which is what time-based decay acts on.
    // Non-NULL marks a KB row whose lifecycle is driven by supersession instead.
    await client.query("ALTER TABLE claw_memory_entries ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT NULL").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_memory_user ON claw_memory_entries(user_id)");
    await client.query("CREATE INDEX IF NOT EXISTS idx_memory_importance ON claw_memory_entries(user_id, importance DESC)");
    await client.query("CREATE INDEX IF NOT EXISTS idx_memory_tsv ON claw_memory_entries USING GIN(content_tsv)");
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS unique_user_profile
      ON claw_memory_entries(user_id) WHERE category = 'user_profile'
    `).catch(() => {});
    // Memory v2 (memory/service.ts). A row without `mtype` predates it and is shown under its category's type.
    for (const [col, type] of [
      ["mtype", "TEXT"], ["title", "TEXT"], ["why", "TEXT"], ["how_to_apply", "TEXT"],
      ["status", "TEXT NOT NULL DEFAULT 'active'"], ["pinned", "BOOLEAN NOT NULL DEFAULT FALSE"], ["token_count", "INT"],
      ["evidence_quote", "TEXT"], ["source_kind", "TEXT"], ["recorded_at", "TIMESTAMPTZ"], ["last_confirmed_at", "TIMESTAMPTZ"],
      ["expires_at", "TIMESTAMPTZ"], ["prev_title", "TEXT"], ["prev_body", "TEXT"],
      // The assistant's work item an entry is about (`assistant/memory-tools.ts`): shown to that item's worker and
      // the router, and kept out of every other conversation's catalogue. No foreign key: the assistant's tables
      // exist only where the assistant is on.
      ["work_item_id", "TEXT"],
    ] as const) {
      await client.query(`ALTER TABLE claw_memory_entries ADD COLUMN IF NOT EXISTS ${col} ${type}`).catch(() => {});
    }
    // What happened to each entry, for audit and undo. A deleted entry's events keep that it existed and lose
    // what it said (title and quote are cleared), and a refused write never records what it carried.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_memory_events (
        id              BIGSERIAL PRIMARY KEY,
        user_id         TEXT NOT NULL,
        entry_id        INT,
        op              TEXT NOT NULL,
        actor           TEXT NOT NULL,
        session_id      TEXT,
        reason          TEXT,
        title           TEXT,
        evidence_quote  TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_memory_events_entry ON claw_memory_events(user_id, entry_id)");
    // What each entry cites (memory/links.ts): another entry of the same user by number (`name` empty) or by the name it
    // wrote (`name`), joined to the entry that name names now or dangling (`to_kind = 'title'`). Kept by the server from what the
    // entry says, and resolved again on every write of the user's; an entry's rows go with it.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_memory_links (
        user_id     TEXT NOT NULL,
        from_id     INT NOT NULL REFERENCES claw_memory_entries(id) ON DELETE CASCADE,
        rel         TEXT NOT NULL CHECK (rel IN ('cites', 'derived_from')),
        name        TEXT NOT NULL DEFAULT '',
        to_kind     TEXT NOT NULL CHECK (to_kind IN ('memory', 'title')),
        to_id       TEXT NOT NULL,
        created_by  TEXT NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, from_id, rel, name, to_kind, to_id)
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_memory_links_to ON claw_memory_links(user_id, to_kind, to_id)");

    // Per-user choice of long-term memory. No row means the deployment's default (CLAW_MEMORY_DEFAULT_ON, off unless set).
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_user_memory_prefs (
        user_id     TEXT PRIMARY KEY,
        enabled     BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // A user's thumbs up/down on one answer of their own session. One row per
    // (session, message, user): a repeated vote replaces the earlier one, and
    // taking a vote back deletes the row.
    //
    // `message_id` is the key the client received with the answer (`claw-<seq>`
    // for a run's events), kept as text because Claw never required it to be a
    // number. There is no foreign key to `claw_sessions`: sessions are
    // soft-deleted, and the routes check the session and its owner before they
    // write.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_answer_feedback (
        session_id  TEXT NOT NULL,
        message_id  TEXT NOT NULL,
        user_id     TEXT NOT NULL,
        vote        TEXT NOT NULL CHECK (vote IN ('up', 'down')),
        reason      TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (session_id, message_id, user_id)
      )
    `);

    // Skill storage + version management (Phase 3)
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_skills (
        id              SERIAL PRIMARY KEY,
        skill_name      TEXT NOT NULL,
        user_id         TEXT NOT NULL,
        version         INT NOT NULL DEFAULT 1,
        content         TEXT NOT NULL,
        source          TEXT DEFAULT 'auto',
        status          TEXT DEFAULT 'active',
        change_reason   TEXT,
        source_session  TEXT,
        analysis        JSONB DEFAULT '{}',
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(skill_name, user_id, version)
      )
    `);
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL").catch(() => {});
    // inject_count: incremented every time the skill is loaded into a task's context
    // (NOT the same as actually-used; that's tracked via positive/negative/neutral_count below)
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS inject_count INT DEFAULT 0").catch(() => {});
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS last_accessed TIMESTAMPTZ DEFAULT NOW()").catch(() => {});
    // Migrate from legacy access_count name if it exists, then drop the old column.
    await client.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name = 'claw_skills' AND column_name = 'access_count') THEN
          UPDATE claw_skills SET inject_count = GREATEST(inject_count, access_count);
          ALTER TABLE claw_skills DROP COLUMN access_count;
        END IF;
      END $$;
    `).catch(() => {});
    // Phase B: effectiveness tracking
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS positive_count INT DEFAULT 0").catch(() => {});
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS negative_count INT DEFAULT 0").catch(() => {});
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS neutral_count INT DEFAULT 0").catch(() => {});
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS effectiveness REAL DEFAULT 0.5").catch(() => {});
    // Phase C: structured frontmatter metadata
    await client.query("ALTER TABLE claw_skills ADD COLUMN IF NOT EXISTS description TEXT DEFAULT ''").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_skills_user ON claw_skills(user_id, status)");
    await client.query("CREATE INDEX IF NOT EXISTS idx_skills_name ON claw_skills(skill_name, user_id, version DESC)");
    // Personal skills (marketplace/skill-service.ts). enabled: a disabled skill is kept and not used. origin: where
    // the skill came from (chat, worker, api, import, auto), for audit and trust; `source` stays the evolution
    // logic's. content_sha: SKILL.md and every supporting file, what a cached copy is keyed by. last_used_at: the
    // last time a turn read the skill (last_accessed is when it was offered). invocation: auto, listed to the model;
    // manual, used only when the user names it.
    for (const ddl of [
      "ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE",
      "ADD COLUMN IF NOT EXISTS origin TEXT CHECK (origin IN ('chat', 'worker', 'api', 'import', 'auto'))",
      "ADD COLUMN IF NOT EXISTS content_sha TEXT",
      "ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ",
      "ADD COLUMN IF NOT EXISTS invocation TEXT NOT NULL DEFAULT 'auto' CHECK (invocation IN ('auto', 'manual'))",
    ]) {
      await client.query(`ALTER TABLE claw_skills ${ddl}`);
    }
    // What happened to each personal skill, for audit: who (actor), in which session, which version. A refused write
    // records why and where (file, line, kind), never what it carried.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_skill_events (
        id          BIGSERIAL PRIMARY KEY,
        user_id     TEXT NOT NULL,
        skill_name  TEXT NOT NULL,
        version     INT,
        op          TEXT NOT NULL CHECK (op IN ('draft', 'create', 'update', 'disable', 'enable', 'delete', 'restore', 'rollback', 'refused')),
        actor       TEXT NOT NULL CHECK (actor IN ('user_cmd', 'model_confirmed', 'model', 'api', 'import', 'auto')),
        session_id  TEXT,
        detail      JSONB NOT NULL DEFAULT '{}',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_skill_events_skill ON claw_skill_events(user_id, skill_name, created_at)");
    // A skill drafted from a conversation, waiting for the user to confirm it. Not a claw_skills row: a name there has
    // one row whose version moves in place, so a pending row would collide with it. Deleted after 24 hours.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_skill_drafts (
        id             TEXT PRIMARY KEY,
        user_id        TEXT NOT NULL,
        skill_name     TEXT NOT NULL,
        description    TEXT NOT NULL DEFAULT '',
        content        TEXT NOT NULL,
        files          JSONB NOT NULL DEFAULT '[]',
        replaces       TEXT,
        request_quote  TEXT,
        origin         TEXT NOT NULL CHECK (origin IN ('chat', 'worker', 'api', 'import', 'auto')),
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_skill_drafts_user ON claw_skill_drafts(user_id, created_at)");
    await client.query("CREATE INDEX IF NOT EXISTS idx_skill_drafts_created ON claw_skill_drafts(created_at)");
    // A change to a personal skill that the user can take back for a while (`undoSkillChange`): what it was before (`previous`, for an
    // update the whole skill, for a delete when it was deleted) and what it is after, so an undo applies only to the skill as the change
    // left it. Kept a week.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_skill_changes (
        id             TEXT PRIMARY KEY,
        user_id        TEXT NOT NULL,
        skill_name     TEXT NOT NULL,
        op             TEXT NOT NULL CHECK (op IN ('create', 'update', 'delete', 'disable', 'enable')),
        version_after  INT,
        sha_after      TEXT,
        previous       JSONB,
        session_id     TEXT,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        undone_at      TIMESTAMPTZ
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_skill_changes_user ON claw_skill_changes(user_id, skill_name, created_at)");

    // Soft-delete support
    const addDeleted = async (table: string) => {
      await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL`).catch(() => {});
    };
    await addDeleted("claw_sessions");
    await addDeleted("claw_session_events");
    await addDeleted("claw_conversation_turns");
    await addDeleted("claw_session_summaries");
    await client.query("CREATE INDEX IF NOT EXISTS idx_sessions_not_deleted ON claw_sessions(deleted_at) WHERE deleted_at IS NULL").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_events_not_deleted ON claw_session_events(deleted_at) WHERE deleted_at IS NULL").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_turns_not_deleted ON claw_conversation_turns(deleted_at) WHERE deleted_at IS NULL").catch(() => {});

    // v3.5 #1: split "persisted" from "processed". Without this, a NATS retry after
    // handleComplete crashed would silently skip handleComplete on retry because the
    // event_id row already exists (ON CONFLICT DO NOTHING → isNewEvent=false). Now
    // processed_at marks completion: NULL = pending, NOT NULL = handleComplete done.
    await client.query("ALTER TABLE claw_session_events ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ DEFAULT NULL").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_events_unprocessed ON claw_session_events(event) WHERE processed_at IS NULL AND deleted_at IS NULL").catch(() => {});
    // A processed completion whose run notification (`run.completed` / `run.failed`) could not be recorded: what it
    // still owes, written by the same statement as `processed_at`, and cleared once recorded. The event is redelivered
    // until then (events/consumer.ts, `processCompletionEvent`).
    await client.query("ALTER TABLE claw_session_events ADD COLUMN IF NOT EXISTS run_notification_owed JSONB DEFAULT NULL").catch(() => {});

    // The turn a completion produced, named by the message that asked for it.
    //
    // The gate above recognises one published event delivered twice, which is
    // not the only way a completion arrives twice: a run resumed after being
    // interrupted publishes exec_complete again, and a new publish means a new
    // stream sequence, a new event_id, a row that conflicts with nothing and
    // handleComplete running a second time. The visible result was the user's
    // message and the assistant's reply appearing twice in the history -- in the
    // transcript, and in the context every later prompt is built from.
    //
    // message_id is the same across every delivery and every re-publish of one
    // turn, so it is what the rows can be made unique on. Nullable and the index
    // partial on it, because turns written before this column existed have no
    // message id and are not comparable to each other.
    await client.query("ALTER TABLE claw_conversation_turns ADD COLUMN IF NOT EXISTS message_id TEXT").catch(() => {});
    await client.query(
      "ALTER TABLE claw_conversation_turns ADD COLUMN IF NOT EXISTS is_placeholder BOOLEAN NOT NULL DEFAULT FALSE",
    );
    // Not swallowed, unlike the indexes above: this one is a constraint, and the
    // `ON CONFLICT DO NOTHING` that depends on it silently degrades into an
    // ordinary insert without it -- which is the duplicate, back again, on a
    // deployment that looks healthy.
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_turns_message_role
         ON claw_conversation_turns(session_id, message_id, role)
       WHERE message_id IS NOT NULL AND deleted_at IS NULL`,
    );
    // Asked once per completion, to find out whether an earlier delivery of the
    // same turn was already processed.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_events_completion
         ON claw_session_events(session_id, (data->>'message_id'))
       WHERE event = 'exec_complete' AND deleted_at IS NULL`,
    ).catch(() => {});

    // checkpoint-architecture-redesign §5.3 / INV-8: monotonic wall-clock for
    // taskInterrupted/taskResumed events. handleStatusEvent gates updates on
    //   $newEventAt::bigint > COALESCE(status_event_at, 0)
    // so an out-of-order replay of an older event cannot revert agent_status.
    // Project convention: claw_sessions schema lives in this initDb() block
    // (no standalone migration runner); the ALTER below is the authoritative
    // applier and is idempotent across restarts.
    await client.query("ALTER TABLE claw_sessions ADD COLUMN IF NOT EXISTS status_event_at BIGINT").catch(() => {});
    await client.query("CREATE INDEX IF NOT EXISTS idx_claw_sessions_status_event_at ON claw_sessions(status_event_at)").catch(() => {});

    // What is left to do about a session the user has deleted.
    //
    // A delete hides the session and drops its rows in one transaction, and
    // everything outside this database -- the tombstone, the sandbox, the event
    // stream, the objects in S3 -- is finished afterwards, by the request when it
    // can and by the sweeper when it cannot (see sessions/teardown.ts). These four
    // columns are that work item, and they are on the session row rather than in
    // a table of their own because marking the deletion and recording the work
    // have to be one atomic write: a separate insert can be the statement that
    // fails, and then the session is deleted with nothing left to remember that
    // its files were not.
    //
    // `cleanup_state` is NULL for every session nobody has deleted, 'pending'
    // while the work is outstanding and 'done' once it is finished. Not dropped
    // on completion, because the difference between "finished" and "never asked
    // for" is what a partial backfill and an operator's query both read.
    for (const [col, type] of [
      ["cleanup_state", "TEXT"],
      ["cleanup_attempts", "INT NOT NULL DEFAULT 0"],
      ["cleanup_next_at", "TIMESTAMPTZ"],
      ["cleanup_error", "TEXT"],
    ]) {
      await client.query(
        `ALTER TABLE claw_sessions ADD COLUMN IF NOT EXISTS ${col} ${type}`,
      ).catch(() => {});
    }
    // Partial, so the sweeper's "anything due?" question costs an index seek
    // over the outstanding items rather than a scan of every session ever
    // deleted -- which on a healthy cluster is an empty set.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sessions_cleanup_due
         ON claw_sessions(cleanup_next_at) WHERE cleanup_state = 'pending'`,
    ).catch(() => {});
    // The other question asked of the same set, which the index above cannot
    // serve because it is keyed on the schedule: the stuck report wants the
    // oldest deletion by `deleted_at`. Free while the pending set is empty, and
    // the reason it is here is the case where it is not -- the backfill below
    // makes every session ever deleted pending, and that report runs every tick
    // while the backlog drains.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sessions_cleanup_oldest
         ON claw_sessions(deleted_at) WHERE cleanup_state = 'pending'`,
    ).catch(() => {});
    // Sessions deleted before this existed had their cleanup attempted exactly
    // once, inside the request, and whatever failed there was logged and left.
    // The objects of those sessions are still in the bucket, which is the leak
    // this column set exists to close, so they are handed to the sweeper too.
    // One indexless UPDATE over the deleted sessions of the whole history, on a
    // migration connection whose statement timeout is raised for exactly this
    // kind of thing; what the sweeper then does with them is a batch per tick,
    // so the first boot after an upgrade is not the pass that walks a year of
    // prefixes.
    //
    // Runs on every start and matches nothing after the first, since the only
    // rows it selects are deleted sessions with no state at all, and both the
    // delete path and the sweeper always write one.
    await client.query(
      `UPDATE claw_sessions
          SET cleanup_state = 'pending', cleanup_next_at = NOW()
        WHERE deleted_at IS NOT NULL AND cleanup_state IS NULL`,
    ).catch(() => {});

    // Keys that sessions stamped by earlier builds hold in plain config fields
    // are sealed here; matches nothing once done (sealed-session-credentials.ts).
    // Not fatal: the reader still accepts the plain fields, and the next start retries.
    await sealPlaintextSessionCredentials(client).then(
      (n) => { if (n > 0) logger.info({ sessions: n }, "db.session_credentials_sealed"); },
      (err) => logger.warn({ err: (err as Error)?.message }, "db.session_credentials_seal_failed"),
    );

    // E2: skill sub-files (multi-file skill support).
    // No FK on purpose — soft-delete the parent skill, orphan rows cleaned by
    // a periodic job. user_id is denormalized for fast filtering / cross-user safety.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_skill_files (
        id           SERIAL PRIMARY KEY,
        skill_id     INT NOT NULL,
        user_id      TEXT NOT NULL,
        file_path    TEXT NOT NULL,
        content      TEXT NOT NULL,
        is_binary    BOOLEAN DEFAULT FALSE,
        size_bytes   INT NOT NULL,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        updated_at   TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(skill_id, file_path)
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_skill_files_skill ON claw_skill_files(skill_id)");
    await client.query("CREATE INDEX IF NOT EXISTS idx_skill_files_user ON claw_skill_files(user_id)");

    // E3: task pattern aggregation. Replaces single-task-driven auto-create.
    // A pattern is a hash of the tool-sequence + user intent prefix; once it occurs
    // N>=3 times for the same user, we trigger LLM extraction into a skill.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_skill_patterns (
        id                   SERIAL PRIMARY KEY,
        user_id              TEXT NOT NULL,
        pattern_hash         TEXT NOT NULL,
        signature            TEXT NOT NULL,
        occurrences          INT DEFAULT 1,
        first_seen_at        TIMESTAMPTZ DEFAULT NOW(),
        last_seen_at         TIMESTAMPTZ DEFAULT NOW(),
        promoted_to_skill_id INT DEFAULT NULL,
        example_session_ids  JSONB DEFAULT '[]',
        UNIQUE(user_id, pattern_hash)
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_patterns_user ON claw_skill_patterns(user_id, occurrences DESC)");
    await client.query("CREATE INDEX IF NOT EXISTS idx_patterns_pending ON claw_skill_patterns(user_id) WHERE promoted_to_skill_id IS NULL");

    // --- Durable evolution job queue ---
    // exec_complete used to schedule maybeEvolveSkill via setImmediate, which
    // dropped on the floor whenever the API process crashed between the event
    // ack and the LLM call. This table is the durable inbox: every
    // exec_complete enqueues one row (capturing the full event payload), and
    // a background worker (marketplace/evolve-worker.ts) atomically claims pending jobs
    // with FOR UPDATE SKIP LOCKED so multiple API replicas can safely share
    // the queue. Failed jobs are retried up to MAX_ATTEMPTS before being
    // marked permanently failed.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_evolution_jobs (
        id          BIGSERIAL PRIMARY KEY,
        session_id  TEXT NOT NULL,
        user_id     TEXT NOT NULL,
        event_data  JSONB NOT NULL,
        status      TEXT NOT NULL DEFAULT 'pending',
        attempts    INT NOT NULL DEFAULT 0,
        last_error  TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        started_at  TIMESTAMPTZ,
        finished_at TIMESTAMPTZ
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_evolution_jobs_pending ON claw_evolution_jobs(created_at) WHERE status = 'pending'"
    );
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_evolution_jobs_running ON claw_evolution_jobs(started_at) WHERE status = 'running'"
    );

    // --- Scheduled triggers (only when CLAW_TRIGGERS_ENABLED) ---
    // With the flag off nothing here exists, so a deployment that never turns
    // triggers on has the same schema it had before.
    if (CLAW_TRIGGERS_ENABLED) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS claw_triggers (
          trigger_id           TEXT PRIMARY KEY,
          owner_user_id        TEXT NOT NULL,
          name                 TEXT NOT NULL,
          kind                 TEXT NOT NULL DEFAULT 'cron',
          prompt               TEXT NOT NULL,
          schedule             TEXT NOT NULL,
          timezone             TEXT NOT NULL,
          enabled              BOOLEAN NOT NULL DEFAULT TRUE,
          paused_reason        TEXT,
          next_fire_at         TIMESTAMPTZ,
          last_fire_at         TIMESTAMPTZ,
          consecutive_failures INT NOT NULL DEFAULT 0,
          credential_enc       TEXT NOT NULL,
          created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      // When a trigger ends by itself (`until`, `max_runs`), how many runs it has started, and the work item
      // whose worker a firing wakes instead of starting a new session (a trigger made from an item's turn).
      await client.query("ALTER TABLE claw_triggers ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ");
      await client.query("ALTER TABLE claw_triggers ADD COLUMN IF NOT EXISTS max_runs INT");
      await client.query("ALTER TABLE claw_triggers ADD COLUMN IF NOT EXISTS runs INT NOT NULL DEFAULT 0");
      await client.query("ALTER TABLE claw_triggers ADD COLUMN IF NOT EXISTS item_id TEXT");
      // What a firing does (`triggers/store.ts` TRIGGER_ACTIONS): start a run with the prompt, or say the owner's brief.
      await client.query("ALTER TABLE claw_triggers ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT 'run'");
      await client.query("CREATE INDEX IF NOT EXISTS idx_triggers_owner ON claw_triggers(owner_user_id)");
      await client.query("CREATE INDEX IF NOT EXISTS idx_triggers_due ON claw_triggers(next_fire_at) WHERE enabled AND paused_reason IS NULL");
      await client.query(`
        CREATE TABLE IF NOT EXISTS claw_trigger_fires (
          trigger_id  TEXT NOT NULL,
          fire_key    TEXT NOT NULL,
          owner_user_id TEXT NOT NULL,
          session_id  TEXT,
          status      TEXT NOT NULL,
          fired_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          detail      TEXT,
          message_id  TEXT,
          PRIMARY KEY (trigger_id, fire_key)
        )
      `);
      // The turn the trigger started, so the time limit can tell it from a turn the user starts later.
      await client.query("ALTER TABLE claw_trigger_fires ADD COLUMN IF NOT EXISTS message_id TEXT");
      await client.query("CREATE INDEX IF NOT EXISTS idx_trigger_fires_owner ON claw_trigger_fires(owner_user_id, fired_at)");
    }

    // --- Marketplace (ported from the original Python implementation) ---
    await client.query(`
      CREATE TABLE IF NOT EXISTS tools (
        id BIGSERIAL PRIMARY KEY,
        type VARCHAR(50) NOT NULL,
        name VARCHAR(255) NOT NULL,
        version VARCHAR(255) NOT NULL,
        display_name VARCHAR(255),
        description TEXT NOT NULL DEFAULT '',
        tags JSONB NOT NULL DEFAULT '[]',
        icon_url TEXT,
        author VARCHAR(255),
        config JSONB NOT NULL DEFAULT '{}',
        tool_source VARCHAR(50) NOT NULL DEFAULT 'upload',
        tool_source_url TEXT,
        owner_user_id VARCHAR(255),
        is_public BOOLEAN NOT NULL DEFAULT true,
        status VARCHAR(50) NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tools_type ON tools(type)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tools_name ON tools(name)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tools_owner ON tools(owner_user_id)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tools_status ON tools(status)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tools_deleted_at ON tools(deleted_at)",
    ).catch(() => {});
    // One live row per (name, version); many versions per name remain allowed.
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_tools_name_version_active
       ON tools (name, version) WHERE deleted_at IS NULL AND status = 'active'`,
    ).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS plugins (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        version VARCHAR(255) NOT NULL DEFAULT '',
        -- Superseded by images, and no longer read or written. Kept so a
        -- rollback to a build that reads it still finds its data, which is
        -- what the legacy resources column is kept for too.
        image VARCHAR(1024) NOT NULL DEFAULT '',
        images JSONB NOT NULL DEFAULT '[]',
        tools JSONB NOT NULL DEFAULT '[]',
        resource JSONB NOT NULL DEFAULT '{}',
        -- What a launch may override without a new plugin (marketplace/plugin-overrides.ts).
        -- '{}' is nothing, which is what every row written before the column means.
        overridable JSONB NOT NULL DEFAULT '{}',
        owner_user_id VARCHAR(255),
        author VARCHAR(255),
        is_public BOOLEAN NOT NULL DEFAULT true,
        status VARCHAR(50) NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ,
        -- A temporary plugin: soft-deleted by the sweeper after this time
        -- (marketplace/plugin-expiry.ts). NULL is permanent.
        expires_at TIMESTAMPTZ,
        CONSTRAINT plugins_temporary_not_public CHECK (expires_at IS NULL OR is_public = false)
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_plugins_owner ON plugins(owner_user_id)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_plugins_status ON plugins(status)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_plugins_version ON plugins(version)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_plugins_deleted_at ON plugins(deleted_at)",
    ).catch(() => {});
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_plugins_name_version_active
       ON plugins (name, version) WHERE deleted_at IS NULL AND status = 'active'`,
    ).catch(() => {});
    // Idempotent column additions for older DBs that predate these columns.
    await client.query(
      `ALTER TABLE plugins ADD COLUMN IF NOT EXISTS image VARCHAR(1024) NOT NULL DEFAULT ''`,
    ).catch(() => {});
    await client.query(
      `ALTER TABLE plugins ADD COLUMN IF NOT EXISTS resource JSONB NOT NULL DEFAULT '{}'::jsonb`,
    ).catch(() => {});
    // `images` replaces the single `image` column: a plugin now declares one
    // repo per framework, and the dispatch chain takes the first usable one.
    // No backfill from `image`: it defaulted to '' on every row that never set
    // it, and a row that did set it keeps the value for a rollback to read.
    await client.query(
      `ALTER TABLE plugins ADD COLUMN IF NOT EXISTS images JSONB NOT NULL DEFAULT '[]'::jsonb`,
    ).catch(() => {});
    // Anthropic Managed Agents compat (design doc §9.5.1): independent
    // optimistic-lock counter for `agents.update()`. Deliberately NOT
    // `plugins.version` (free-form string used by pluginActiveByNameAndVersion/
    // new-version for picking an active version by name) — the two counters
    // serve different clients and must not be conflated.
    await client.query(
      `ALTER TABLE plugins ADD COLUMN IF NOT EXISTS anthropic_agent_version INT NOT NULL DEFAULT 1`,
    ).catch(() => {});
    await client.query(
      `ALTER TABLE plugins ADD COLUMN IF NOT EXISTS overridable JSONB NOT NULL DEFAULT '{}'::jsonb`,
    ).catch(() => {});
    await client.query(`ALTER TABLE plugins ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`).catch(() => {});
    // Fails harmlessly (duplicate_object) once the constraint exists.
    await client.query(
      `ALTER TABLE plugins ADD CONSTRAINT plugins_temporary_not_public CHECK (expires_at IS NULL OR is_public = false)`,
    ).catch(() => {});
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_plugins_expires_at ON plugins(expires_at)
        WHERE expires_at IS NOT NULL AND deleted_at IS NULL`,
    ).catch(() => {});
    // Schema v2 cleanup: drop legacy V1 array column. No rollback path back
    // to V1 — V2 only uses ``resource`` (object).
    await client.query(`ALTER TABLE plugins DROP COLUMN IF EXISTS resources`).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS resources (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL DEFAULT '',
        type VARCHAR(16) NOT NULL DEFAULT '',
        image VARCHAR(1024) NOT NULL DEFAULT '',
        resource JSONB NOT NULL DEFAULT '{}'::jsonb,
        owner_user_id VARCHAR(255),
        author VARCHAR(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      )
    `);
    // Idempotent column additions for older DBs that predate these columns.
    await client.query(`ALTER TABLE resources ADD COLUMN IF NOT EXISTS type VARCHAR(16) NOT NULL DEFAULT ''`).catch(() => {});
    await client.query(`ALTER TABLE resources ADD COLUMN IF NOT EXISTS resource JSONB NOT NULL DEFAULT '{}'::jsonb`).catch(() => {});
    // Anthropic Managed Agents compat (design doc §9.5.2): `resources` doubles
    // as the backing store for compat Environment rows (type='anthropic_env').
    // `archived_at` is distinct from `deleted_at` so archive (reversible) and
    // delete (permanent) don't collapse into the same operation.
    await client.query(`ALTER TABLE resources ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`).catch(() => {});
    // Schema v2 cleanup: drop legacy V1 columns. No rollback path back to V1.
    // Indexes that reference dropped columns are removed automatically.
    await client.query(`ALTER TABLE resources DROP COLUMN IF EXISTS env`).catch(() => {});
    await client.query(`ALTER TABLE resources DROP COLUMN IF EXISTS version`).catch(() => {});
    await client.query(`ALTER TABLE resources DROP COLUMN IF EXISTS resources`).catch(() => {});
    await client.query(`ALTER TABLE resources DROP COLUMN IF EXISTS timeout`).catch(() => {});
    await client.query(`ALTER TABLE resources DROP COLUMN IF EXISTS labels`).catch(() => {});
    await client.query(`ALTER TABLE resources DROP COLUMN IF EXISTS annotations`).catch(() => {});
    await client.query(`ALTER TABLE resources DROP COLUMN IF EXISTS is_public`).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_resources_owner ON resources(owner_user_id)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_resources_deleted_at ON resources(deleted_at)",
    ).catch(() => {});

    // Bottom rung of the image/resource resolution chain (agent-server-design.md
    // §"metadata > plugin row > default"). Seeded unconditionally, because the
    // row carries two independent things and only one of them is optional.
    //
    // This used to be gated on DEFAULT_SANDBOX_IMAGE being non-empty, on the
    // reasoning that a caller naming an image inline could get by without the
    // row. That is not what happens: cpu/memory bottom out at the same row, so
    // with the chart's shipped `defaultSandbox.image: ""` no row existed, and
    // every sandbox-touching tool failed with "workload resources are missing
    // or invalid" -- including for a request that did name an image. A fresh
    // install could not execute a single tool call until an operator found the
    // chart value. Seeding always means the resources are there either way and
    // an empty image simply leaves the image to the caller, which is what the
    // chart's own documentation already claims it does.
    //
    // Still skipped once any default row exists, so an operator's later edits
    // are not reverted on the next migration.
    await client.query(
      `INSERT INTO resources (name, type, image, resource, author)
       SELECT 'default', 'default', $1, $2::jsonb, 'chart'
       WHERE NOT EXISTS (
         SELECT 1 FROM resources WHERE type = 'default' AND deleted_at IS NULL
       )`,
      [
        (process.env.DEFAULT_SANDBOX_IMAGE || "").trim(),
        JSON.stringify({
          cpu: (process.env.DEFAULT_SANDBOX_CPU || "2").trim(),
          memory: (process.env.DEFAULT_SANDBOX_MEMORY || "4Gi").trim(),
        }),
      ],
    );

    // --- Task DAG core tables (task-design.md §4, §6, §6.3) -----------------
    // Project rule: only base tables + indexes; no FKs / views / triggers /
    // procedures. Cross-row integrity is enforced in admission code instead.

    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_task_dags (
        dag_id          TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        version         TEXT NOT NULL DEFAULT '1.0.0',
        description     TEXT,
        plugin_id       BIGINT,
        trust_level     TEXT NOT NULL DEFAULT 'user',
        input_schema    JSONB NOT NULL DEFAULT '{}'::jsonb,
        nodes           JSONB NOT NULL DEFAULT '[]'::jsonb,
        batch_aggregator JSONB,
        metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
        owner_user_id   TEXT,
        is_public       BOOLEAN NOT NULL DEFAULT true,
        status          TEXT NOT NULL DEFAULT 'active',
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at      TIMESTAMPTZ
      )
    `);
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_task_dags_name_version_active
       ON claw_task_dags(name, version) WHERE deleted_at IS NULL AND status='active'`,
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_task_dags_plugin ON claw_task_dags(plugin_id)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_task_dags_status ON claw_task_dags(status)",
    ).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_batches (
        batch_id        TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL,
        user_id         TEXT,
        dag_id          TEXT,
        size            INT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'running',
        metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at    TIMESTAMPTZ
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_batches_session ON claw_batches(session_id)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_batches_status ON claw_batches(status)",
    ).catch(() => {});

    for (const sql of clawTasksSchemaSql()) await client.query(sql).catch(() => {});
    // What admission counts. It reads the fleet on every chat dispatch -- twice
    // when a ceiling is set -- and filters on the four occupying statuses,
    // which no other index covers, so the planner had nothing to choose but a
    // sequential scan. `claw_tasks` is never pruned, so that scan grows with
    // total history rather than with work in flight. Partial on the same
    // statuses, so the index stays the size of the in-flight set.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_tasks_occupying ON claw_tasks(executor)
         WHERE status IN ('queued','preparing','running','cancelling')`,
    ).catch(() => {});
    // `waiting_external` joined the occupying set, and `CREATE INDEX IF NOT
    // EXISTS` will not alter an existing predicate -- so widening the count
    // without a new index silently returns `loadUsage` to a sequential scan.
    // The old one is retained for this rolling upgrade, as the rule below says.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_tasks_occupying_v2 ON claw_tasks(executor)
         WHERE status IN ('queued','preparing','running','cancelling','waiting_external')`,
    ).catch(() => {});

    // Reclaiming runs whose worker died. Partial for the same reason as the
    // deadline index: terminal rows are almost all of the table.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_tasks_lease ON claw_tasks(lease_expires_at)
       WHERE lease_expires_at IS NOT NULL
         AND status IN ('preparing','running','cancelling')`,
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON claw_tasks(workspace_id) WHERE workspace_id IS NOT NULL",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tasks_session ON claw_tasks(session_id)",
    ).catch(() => {});

    // A hosted application's run: one row per `mode='app'` task, holding what
    // the app runner needs to resume it (the manifest as it was at creation, the
    // MCP token, the grant) so a replacement Brain can pick it up from here.
    //
    // `manifest` is a copy, not a reference: editing the plugin afterwards must
    // not change a run that is already under way. `mcp_token_enc`,
    // `grant_keys_enc` and `override_secrets_enc` are sealed (see
    // crypto/app-run-secrets.ts); nothing in this table is a credential in the
    // clear (an env override its plugin declares secret is a placeholder in
    // `manifest`). `archive` is reserved for the result archive and is not
    // written yet.
    // With APP_RUNS_ENABLED off, a table that cannot be created or indexed (an old
    // database missing a column an index names) must not stop the API: it is
    // logged and skipped, and the schema guard decides what is fatal.
    const appRunsDdl = async (statement: string): Promise<void> => {
      try {
        await client.query(statement);
      } catch (err) {
        if (APP_RUNS_ENABLED) throw err;
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, "db.app_runs_ddl_skipped (APP_RUNS_ENABLED is off)");
      }
    };
    await appRunsDdl(`
      CREATE TABLE IF NOT EXISTS claw_app_runs (
        task_id              TEXT PRIMARY KEY REFERENCES claw_tasks(task_id),
        session_id           TEXT NOT NULL,
        plugin_id            BIGINT NOT NULL,
        manifest             JSONB NOT NULL,
        idempotency_key      TEXT,
        state_dir            TEXT,
        state                TEXT NOT NULL,
        restarts             INT  NOT NULL DEFAULT 0,
        last_exit            JSONB,
        events_cursor        JSONB NOT NULL DEFAULT '{}'::jsonb,
        sandbox_workload_id  TEXT,
        mcp_token_enc        TEXT NOT NULL,
        archive              JSONB,
        grant_id             TEXT,
        grant_keys_enc       TEXT,
        grant_limits         JSONB,
        grant_expires_at     TIMESTAMPTZ,
        grant_revoked_at     TIMESTAMPTZ,
        created_by           TEXT,
        request_hash         TEXT,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Who created the run and a hash of the request, so an Idempotency-Key replay
    // can refuse another user and a different request body.
    // (Errors are logged, not swallowed: a lock timeout here shows up later only as
    // a missing column in the schema guard, with no cause.)
    // The template names the run's grant made available (no secret): a Brain taking the run
    // over injects the same ones.
    await client.query("ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS grant_templates JSONB").catch((err: unknown) => {
      logger.warn({ column: "grant_templates", err: err instanceof Error ? err.message : String(err) }, "db.app_runs_alter_failed");
    });
    for (const col of ["created_by", "request_hash"]) {
      await client.query(`ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS ${col} TEXT`).catch((err: unknown) => {
        logger.warn({ column: col, err: err instanceof Error ? err.message : String(err) }, "db.app_runs_alter_failed");
      });
    }
    // The sealed values of the env overrides the plugin declares secret (`overridable.env.<NAME>.secret`), as one JSON
    // object sealed like `grant_keys_enc`. Null for every run before it and for a run whose launch had none; cleared when
    // the run ends. Additive: a row without it is read as having no override secrets.
    await client.query("ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS override_secrets_enc TEXT").catch((err: unknown) => {
      logger.warn({ column: "override_secrets_enc", err: err instanceof Error ? err.message : String(err) }, "db.app_runs_alter_failed");
    });
    // `digestOf` the run's `manifest` as admitted (protocol/src/code-change.ts). Null for a run admitted before it, which is read
    // as the digest of its stored manifest (tasks/app-run-status.ts).
    await client.query("ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS manifest_digest TEXT").catch((err: unknown) => {
      logger.warn({ column: "manifest_digest", err: err instanceof Error ? err.message : String(err) }, "db.app_runs_alter_failed");
    });
    // The run's sandbox as callers read it (`pending` / `running` / `ended`) and when it
    // entered that state; maintained by every write that moves the run's state
    // (tasks/app-run-status.ts). A row written before these is read from its state.
    for (const [col, type] of [["sandbox_state", "TEXT"], ["sandbox_since", "TIMESTAMPTZ"]] as const) {
      await client.query(`ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS ${col} ${type}`).catch((err: unknown) => {
        logger.warn({ column: col, err: err instanceof Error ? err.message : String(err) }, "db.app_runs_alter_failed");
      });
    }
    // Where a running application's session-level MCP answers (hosted-app design §5.8).
    // The address and the sandbox's session id only: the MCP token stays sealed in
    // claw_app_runs and is opened when a turn is dispatched.
    await appRunsDdl(`
      CREATE TABLE IF NOT EXISTS claw_session_app_mcp (
        session_id           TEXT NOT NULL,
        name                 TEXT NOT NULL,
        app_task_id          TEXT NOT NULL,
        url                  TEXT NOT NULL,
        sandbox_session_id   TEXT NOT NULL,
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (session_id, name)
      )
    `);
    await appRunsDdl("CREATE INDEX IF NOT EXISTS idx_session_app_mcp_task ON claw_session_app_mcp(app_task_id)");
    await appRunsDdl("CREATE INDEX IF NOT EXISTS idx_app_runs_session ON claw_app_runs(session_id)");
    // The durable half of Idempotency-Key for app runs: the response cache
    // expires and can lose a write, this does not. Per session, matching the
    // scope the key has on the route.
    await appRunsDdl(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_app_runs_idempotency
         ON claw_app_runs(session_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
    );
    // The sweeper's backstop scan: non-terminal rows ordered by when their
    // budget runs out. Partial, because rows past their deadline are the rare
    // case and terminal rows are the overwhelming majority of the table.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_tasks_deadline ON claw_tasks(deadline_at)
       WHERE deadline_at IS NOT NULL
         AND status IN ('preparing','running','cancelling')`,
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tasks_dag_root ON claw_tasks(dag_root_task_id)",
    ).catch(() => {});
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_tasks_status_waiting ON claw_tasks(status)
       WHERE status IN ('waiting_deps','waiting_external','queued')`,
    ).catch(() => {});
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_tasks_status_active ON claw_tasks(status)
       WHERE status IN ('preparing','running')`,
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tasks_batch ON claw_tasks(batch_id) WHERE batch_id IS NOT NULL",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_tasks_plugin ON claw_tasks(plugin_id) WHERE plugin_id IS NOT NULL",
    ).catch(() => {});
    await ensureChatTurnClaimIndex(client);
    await ensureConcurrentIndexOrWarn(
      client,
      A2A_EXECUTION_INDEX,
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${A2A_EXECUTION_INDEX}
         ON claw_tasks(session_id, (metadata->>'message_id'))
       WHERE ${A2A_EXECUTION_SQL}`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_task_edges (
        id                BIGSERIAL PRIMARY KEY,
        dag_root_task_id  TEXT NOT NULL,
        from_task_id      TEXT NOT NULL,
        to_task_id        TEXT NOT NULL
      )
    `);
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_edges_from_to
       ON claw_task_edges(from_task_id, to_task_id)`,
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_edges_to ON claw_task_edges(to_task_id)",
    ).catch(() => {});
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_edges_root ON claw_task_edges(dag_root_task_id)",
    ).catch(() => {});

    // A workspace: the files a run works on, as a thing in its own right.
    //
    // Until now a workspace has been a naming convention. The files live under
    // `users/<u>/sessions/<sid>/` and that path is the only record that they
    // exist: nothing says who owns them, whether anything still needs them, or
    // whether two runs are writing them at once. Every consequence of that is a
    // separate-looking problem. The collector has to guess from directory mtime
    // and the absence of a lock, so it dares delete almost nothing. A session
    // deleted while a run is in flight takes the files with it. Two runs sharing
    // a session write the same directory with no one the wiser.
    //
    // The row gives the files an identity, a reference list, a retention lease
    // and a writer version. `storage_prefix` is deliberately the path that is
    // already in use, so creating these rows moves no data and changes no
    // layout -- the first step only records what is already true.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_workspaces (
        workspace_id         TEXT PRIMARY KEY,
        owner_user_id        TEXT NOT NULL,
        name                 TEXT,
        storage_prefix       TEXT NOT NULL,
        version              BIGINT NOT NULL DEFAULT 0,
        writer_run_id        TEXT,
        writer_expires_at    TIMESTAMPTZ,
        retention_expires_at TIMESTAMPTZ,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at           TIMESTAMPTZ
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON claw_workspaces(owner_user_id) WHERE deleted_at IS NULL",
    ).catch(() => {});
    // Collectible workspaces: nothing references them and the retention lease
    // has run out. Partial, because that is the rare state.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_workspaces_retention ON claw_workspaces(retention_expires_at)
       WHERE retention_expires_at IS NOT NULL AND deleted_at IS NULL`,
    ).catch(() => {});

    // Who is using a workspace. Rows rather than a counter, because a counter
    // drifts and cannot be audited: with rows, "is anything using this?" and
    // "what exactly?" are the same query, and a leaked reference names the
    // session or run that leaked it.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_workspace_refs (
        workspace_id TEXT NOT NULL,
        ref_kind     TEXT NOT NULL,
        ref_id       TEXT NOT NULL,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        released_at  TIMESTAMPTZ,
        PRIMARY KEY (workspace_id, ref_kind, ref_id)
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_workspace_refs_live ON claw_workspace_refs(workspace_id)
       WHERE released_at IS NULL`,
    ).catch(() => {});
    // One live reference per (kind, id), which is the rule the whole gate rests
    // on: a session must resolve to one workspace, or two of its runs take
    // different gate keys, overlap, and `rsync --delete` each other's files.
    //
    // The primary key cannot express it. Each concurrent caller mints its own
    // workspace id first, so two racing dispatches for one session insert rows
    // that differ in `workspace_id` and neither conflicts -- the loser was
    // supposed to lose here and instead both won, persistently, because
    // `workspaceForSession` then picks whichever row it finds first.
    //
    // Duplicates are released before the index is built so a cluster that has
    // already split a session can adopt the rule rather than fail to boot with
    // it. Keeping the earliest is arbitrary but stable: both rows describe the
    // same storage prefix, so neither is more correct, and once the loser's
    // reference is released `workspaceForSession` stops being able to find it.
    await client.query(`
      UPDATE claw_workspace_refs r
         SET released_at = NOW()
       WHERE r.released_at IS NULL
         AND EXISTS (
           SELECT 1 FROM claw_workspace_refs k
            WHERE k.ref_kind = r.ref_kind
              AND k.ref_id = r.ref_id
              AND k.released_at IS NULL
              AND (k.created_at, k.workspace_id) < (r.created_at, r.workspace_id)
         )
    `);
    await client.query("DROP INDEX IF EXISTS idx_workspace_refs_ref");
    // Not swallowed, unlike the indexes above: they are there for speed, this
    // one is a constraint, and a deployment running without it looks healthy
    // right up to the point where it loses a user's files.
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_refs_live_ref
         ON claw_workspace_refs(ref_kind, ref_id) WHERE released_at IS NULL`,
    );
    // The same two columns without the predicate, for the question that asks
    // about released references: where do this session's files live, rather than
    // what is it using. The index above cannot answer it -- released rows are
    // the ones it leaves out -- so every caller scans the whole table instead,
    // and the table grows by a row for every session and every run ever
    // dispatched. Three ask it, two of them constantly: a returning session
    // re-adopting its own directory, the collector deciding whether these files
    // may go, and a session delete working out which gate keys its files had.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_workspace_refs_ref_any
         ON claw_workspace_refs(ref_kind, ref_id)`,
    ).catch(() => {});

    // Legacy long-running-job tables (`claw_kernel_*`) are no longer created or
    // referenced by the Claw API. Existing deployments keep those historical
    // rows untouched; a destructive DROP belongs in a separate data-migration PR.

    // Per-user env vars (user-env-vars-design.md v1.5 §4)
    // Encrypted value blob holds AES-256-GCM(version || nonce || ct || tag),
    // base64-encoded. `enc_version` is reserved for future key rotation
    // (v2 algorithm or key swap). One row per (user_id, key_name).
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_user_env_vars (
        user_id        TEXT NOT NULL,
        key_name       TEXT NOT NULL,
        key_value_enc  TEXT NOT NULL,
        enc_version    SMALLINT NOT NULL DEFAULT 1,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, key_name)
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_user_env_user ON claw_user_env_vars(user_id)",
    ).catch(() => {});
    // Snapshot column on pending_messages — caller decrypts user env once at
    // POST /messages time and freezes the plaintext map here so Brain can
    // pull it without re-touching the encrypted store / master key.
    await client.query(
      "ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS user_env JSONB DEFAULT '{}'::jsonb",
    ).catch(() => {});
    await client.query(
      "ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS session_env JSONB DEFAULT '{}'::jsonb",
    ).catch(() => {});
    // The durable run identity of a queued message. Without it a drain retried
    // after its post-publish delete failed opens a second task, which the
    // active-only chat-turn index cannot refuse once the first is terminal.
    await client.query(
      "ALTER TABLE claw_pending_messages ADD COLUMN IF NOT EXISTS dispatch_task_id TEXT",
    ).catch(() => {});

    // System-level env vars (admin-managed, global). Same AES-256-GCM blob
    // format as claw_user_env_vars but WITHOUT user_id — these apply to every
    // sandbox as a fallback layer (see system-env-design.md). One row per
    // key_name; key_name is the primary key.
    await client.query(`
      CREATE TABLE IF NOT EXISTS claw_system_env_vars (
        key_name       TEXT PRIMARY KEY,
        key_value_enc  TEXT NOT NULL,
        enc_version    SMALLINT NOT NULL DEFAULT 1,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Task artifacts (task-artifacts/schema.ts), then code changes and their attempts (code-changes/schema.ts),
    // whose first start on this release moves the attempts' retention to the task artifacts. Always created: a
    // session delete reads them.
    await ensureTaskArtifactSchema(client);
    const moved = await ensureCodeChangeSchema(client, MIGRATION_LOCK_POLICY);
    if (moved > 0) logger.info({ moved }, "db.code_change_retention_moved");

    // Off by default: a deployment that has not opted in gets no new tables.
    if (CLAW_NOTIFICATIONS_ENABLED) await ensureNotificationSchema(client);
    // The notification entry's notices and their recipients (`notifications/service-notices.ts`): only once it is switched on.
    if (notifyEntryEnabled()) await ensureServiceNoticeSchema(client);
    if (CLAW_REMOTE_AGENTS_ENABLED) await ensureRemoteAgentSchema(client);
    if (CLAW_ASSISTANT_ENABLED) await ensureAssistantSchema(client);
    // Model choice for the assistant's items (`assistant/model-choice.ts`): its tables only once it is switched on.
    if (CLAW_ASSISTANT_ENABLED && CLAW_ASSISTANT_MODEL_CHOICE && CLAW_ASSISTANT_MODELS) await ensureModelChoiceSchema(client);
    if (CLAW_GITHUB_REVIEW_ENABLED) await ensureGithubReviewSchema(client);
    // A2A context/task model: a context is found by its caller and id on every
    // send, which the single-column index above does not narrow.
    if (envBool("CLAW_A2A_CONTEXT_TASKS", false)) {
      await client.query(
        `CREATE INDEX IF NOT EXISTS idx_sessions_a2a_context ON claw_sessions(a2a_caller_id, context_id)
          WHERE a2a_caller_id != '' AND context_id != ''`,
      );
      if (envBool("CLAW_A2A_PUSH_ENABLED", false)) await ensureA2aPushSchema(client);
    }

    await assertSchema(client);
    logger.info("db.migrated");
  } finally {
    // Destroyed, not returned to the pool. The session holds an advisory lock
    // and a migration-sized statement_timeout, and ending it drops both --
    // whereas returning it would hand the next caller a connection with a
    // five-minute timeout, and would leave the lock held if the explicit
    // unlock were the thing that failed. One connection per process start is
    // not worth being clever about.
    client.release(true);
  }
}

/**
 * Advisory lock id held by the one replica building {@link buildDeferredIndexes}. Same namespace as the ids
 * above; never reuse it.
 */
export const DEFERRED_INDEX_LOCK_ID = 8_264_179_233_004;

/**
 * The indexes {@link initDb} does not wait for: performance only, built `CONCURRENTLY` over tables that are large
 * in production (`claw_session_events`, `claw_tasks`, `claw_sessions`). Run once after the server listens, in the
 * background (index.ts).
 *
 * Why not in initDb: initDb runs before `listen`, so nothing answers the startup probe while it does. A concurrent
 * build scans its table twice and waits out every older transaction, so on a large table it outlives the probe's
 * window; the pod is killed mid-build, the next one finds the INVALID leftover, drops it and starts again from
 * nothing, and the build never finishes. Here the replica serves while the index is built, and every query these
 * indexes serve works without them, only slower. The indexes a request's correctness needs (the unique ones
 * `assertSchema` checks) stay in initDb.
 *
 * One replica at a time: the others find {@link DEFERRED_INDEX_LOCK_ID} taken and leave it to the holder (a
 * replica that started together with it, or one still building from an earlier start), so no replica drops an
 * index another one is building. A build started outside this process -- by hand, by a release job, by a replica
 * of an older version that still builds in initDb -- does not take that lock, and {@link ensureConcurrentIndex}
 * leaves an index alone while `pg_stat_progress_create_index` shows a build in progress on its table.
 *
 * On its own connection, outside the pools: the hold can last as long as the slowest build, and a pooled client
 * would keep the pool from ending at shutdown. Answers whether this replica ran the builds or another one holds them.
 */
export async function buildDeferredIndexes(): Promise<"built" | "held_elsewhere"> {
  const client = dedicatedClient();
  client.on("error", (err) => logger.warn({ err }, "db.deferred_indexes_connection_lost"));
  await client.connect();
  try {
    // The schema the pools serve (they set it on connect, above); a bare client would build in the default one.
    if (DB_SCHEMA) await client.query(`SET search_path TO "${DB_SCHEMA}"`);
    await client.query(`SET statement_timeout = ${MIGRATION_STATEMENT_TIMEOUT_MS}`);
    const got = (await client.query("SELECT pg_try_advisory_lock($1) AS got", [DEFERRED_INDEX_LOCK_ID])).rows[0]?.got === true;
    if (!got) {
      logger.info("db.deferred_indexes_held_elsewhere");
      return "held_elsewhere";
    }
    try {
      await buildDeferredIndexesOn(client);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [DEFERRED_INDEX_LOCK_ID]).catch(() => {});
    }
    logger.info("db.deferred_indexes_done");
    return "built";
  } finally {
    await client.end().catch(() => {});
  }
}

async function buildDeferredIndexesOn(client: pg.ClientBase): Promise<void> {
  const DEFERRED: ConcurrentIndexOptions = { deferToBuildsElsewhere: true };
    // An application's progress event is forwarded at least once (hosting design
    // 5.7); the consumer stores it once per (session, app run, CloudEvents id).
    //
    // CONCURRENTLY, like idx_events_session_recent below: a plain build takes SHARE
    // on the table the event-consumer writes for every Brain event. And not fatal:
    // a build that fails (a lock or statement timeout) is logged and the API starts
    // without it; a build stopped by repeats already stored deletes the later copies
    // (keeping the earliest) and builds again, so the degraded mode ends; an INVALID
    // leftover of a killed build is dropped before the build. Until the index is valid the
    // consumer's bare `ON CONFLICT DO NOTHING` de-duplicates nothing, so a repeated
    // app event is stored twice, which is the degraded mode and not an outage.
    // A killed or failed build leaves an INVALID index that IF NOT EXISTS then
    // skips; dropping only that leftover lets the next boot retry.
    await buildAppEventIndex(client, DEFERRED);

    // The retention purge's walk over deleted sessions (sessions/retention.ts),
    // in exactly its keyset order, so each page is an index range read from the
    // cursor rather than a scan and sort of every deleted session.
    await ensureConcurrentIndexOrWarn(
      client,
      "idx_sessions_deleted_walk",
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_deleted_walk
         ON claw_sessions(deleted_at, session_id) WHERE deleted_at IS NOT NULL`,
      DEFERRED,
    );

    // Per-session recency lookup. The sweeper's stuck-session reaper asks
    // "has this session emitted an event lately", which without this index is a
    // scan of the whole event table per candidate row.
    //
    // CONCURRENTLY so the first build does not take SHARE and block INSERT:
    // the event-consumer writes this table for every Brain event, and a lock
    // here is a conversation that stops producing tokens. Each statement in
    // this function commits on its own, which is what CONCURRENTLY requires.
    // A killed build leaves an INVALID index that IF NOT EXISTS then skips;
    // dropping only that leftover lets the next boot retry.
    await ensureConcurrentIndexOrWarn(
      client,
      "idx_events_session_recent",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_session_recent ON claw_session_events(session_id, created_at DESC)",
      DEFERRED,
    );

    // The chat notices of saved memories, by memory id: deleting or undoing an entry removes the title from the
    // notices that announced it (memory/service.ts, ERASE_NOTICE_TITLES_SQL). They are a sliver of this table, and
    // without this index that update reads every event -- a sequential scan of the whole table, or of every event
    // of the user's sessions, either of which outlives the request's statement timeout on a large deployment.
    // Text, as `->>` returns it, so that no stored value can make the index expression raise on an insert.
    // CONCURRENTLY and not fatal, for the reasons given above.
    await ensureConcurrentIndexOrWarn(
      client,
      "idx_events_memory_saved",
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_memory_saved
         ON claw_session_events ((data->>'memory_id')) WHERE event = 'memory_saved'`,
      DEFERRED,
    );

    await ensureConcurrentIndexOrWarn(
      client,
      "idx_tasks_platform_facts_pending_v3",
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_platform_facts_pending_v3
         ON claw_tasks(
           platform_facts_next_retry_at ASC NULLS FIRST,
           completed_at ASC,
           task_id ASC
         )
       WHERE status = 'failed'
         AND failure_reason IN (
           'brain_timeout','worker_lost','sandbox_workload_terminal','sandbox_pending_timeout',
           'sandbox_timed_out','sandbox_exited_before_ready','sandbox_gone',
           'sandbox_status_unreadable','sandbox_health_failed','sandbox_bootstrap_failed',
           'sandbox_start_timeout'
         )
         AND platform_facts_resolved_at IS NULL`,
      DEFERRED,
    );
    // The names this one replaced, removed once the replacement is provably
    // there. Safe to remove at all because each version strictly widens the one
    // before: identical key columns in identical order, and a failure-reason
    // `IN` list that only grows (v2 added eight reasons and dropped
    // `sandbox_workload_id IS NOT NULL` from the predicate; v3 adds
    // `sandbox_start_timeout`). Every row an older version indexed is a row v3
    // indexes, and its predicate implies v3's, so a pod still running older code
    // has its narrower scan served by v3 throughout a rolling upgrade rather
    // than falling back to a sequential one.
    //
    // The retention rule below still holds for the indexes it names; what it
    // refuses is an *unguarded* drop, and the guard is what these calls add.
    await dropSupersededIndexWhenReplaced(
      client,
      "idx_tasks_platform_facts_pending",
      "idx_tasks_platform_facts_pending_v3",
    );
    await dropSupersededIndexWhenReplaced(
      client,
      "idx_tasks_platform_facts_pending_v2",
      "idx_tasks_platform_facts_pending_v3",
    );

    // GET /v1/runs?state=terminal&since= -- partial on the three terminal
    // statuses and ordered by the exact keyset cursor. The task id is the stable
    // tiebreaker when one statement completes many rows at the same timestamp.
    await ensureConcurrentIndexOrWarn(
      client,
      "idx_tasks_terminal_completed_task_v2",
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_terminal_completed_task_v2
         ON claw_tasks(completed_at DESC NULLS LAST, task_id DESC)
       WHERE status IN ('completed','failed','cancelled')`,
      DEFERRED,
    );
    // Older variants are intentionally retained during this rolling upgrade.
    // The hazard is specifically an *unguarded* drop: the create above is
    // issued through a wrapper that swallows a raised build, so a drop that
    // merely follows it in program order can run after nothing was built and
    // leave the route with no ordered index.
    //
    // `dropSupersededIndexWhenReplaced` is how a variant here stops being
    // retained -- it reads the replacement back from `pg_index` and drops only
    // against a valid one -- and the platform-facts pair above has been moved
    // onto it. This index and `idx_tasks_occupying` have not: each needs its
    // own check that the newer predicate really does subsume the older, since
    // the guard protects the ordering and not the claim that the replacement
    // covers every row the old index did.
}

/**
 * "Newest version first", in SQL: the first three dot-separated parts compared
 * by their leading digits (a missing or non-numeric part is 0), then the most
 * recently updated, then the highest id. The order `latestRowByVersion`
 * (marketplace/plugins.ts) uses to pick the version an upsert extends, for
 * version parts that fit a JavaScript number.
 */
const versionPart = (n: number) =>
  `COALESCE(NULLIF(substring(split_part(version, '.', ${n}) from '^[0-9]+'), '')::numeric, 0)`;
export const PLUGIN_VERSION_ORDER =
  `${versionPart(1)} DESC, ${versionPart(2)} DESC, ${versionPart(3)} DESC, updated_at DESC, id DESC`;

/** What a plugin listing covers; see `listPluginsRepo`. */
export type PluginListScope = "visible" | "mine" | "public" | "all";
export const PLUGIN_LIST_SCOPES: readonly PluginListScope[] = ["visible", "mine", "public", "all"];

/** Row shapes from tools/plugins/resources (JSONB columns parsed). */
export type JsonObject = Record<string, unknown>;

/** Marketplace persistence layer — ported from the original Python implementation (Postgres only). */
export const MarketplaceDb = {
  async toolGetById(
    id: number,
    includeDeleted = false,
  ): Promise<JsonObject | null> {
    const del = includeDeleted ? "" : " AND deleted_at IS NULL";
    const r = await db.query(`SELECT * FROM tools WHERE id = $1${del}`, [id]);
    return (r.rows[0] as JsonObject) ?? null;
  },

  /**
   * Batch variant of {@link toolGetById}: fetch many tools in a single query
   * to avoid N+1 round-trips (used by ``formatPluginRow`` reference enrichment).
   * Returns rows in arbitrary order; callers should index by ``id``.
   */
  async toolsGetByIds(
    ids: number[],
    includeDeleted = false,
  ): Promise<JsonObject[]> {
    const uniq = Array.from(new Set(ids.filter((n) => Number.isFinite(n))));
    if (!uniq.length) return [];
    const del = includeDeleted ? "" : " AND deleted_at IS NULL";
    const r = await db.query(
      `SELECT * FROM tools WHERE id = ANY($1::bigint[])${del}`,
      [uniq],
    );
    return r.rows as JsonObject[];
  },

  /** Matches ``uq_tools_name_version_active`` (one active row per name+version). */
  async toolActiveByNameAndVersion(name: string, version: string): Promise<JsonObject | null> {
    const r = await db.query(
      `SELECT * FROM tools WHERE name = $1 AND version = $2 AND deleted_at IS NULL AND status = 'active' LIMIT 1`,
      [name, version],
    );
    return (r.rows[0] as JsonObject) ?? null;
  },

  async toolsActiveByName(name: string): Promise<JsonObject[]> {
    const r = await db.query(
      `SELECT * FROM tools WHERE name = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY created_at DESC`,
      [name],
    );
    return r.rows as JsonObject[];
  },

  async pluginsActiveByName(name: string): Promise<JsonObject[]> {
    const r = await db.query(
      `SELECT * FROM plugins WHERE name = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY created_at DESC`,
      [name],
    );
    return r.rows as JsonObject[];
  },

  /**
   * Non-deleted plugins whose ``tools`` JSON array contains an entry with ``id`` equal to ``toolId``
   * (same shape as ``formatPluginRow`` / list-plugins ``tools[].id``).
   */
  async pluginsListReferencingToolId(toolId: number): Promise<JsonObject[]> {
    const r = await db.query(
      `SELECT id, name, version FROM plugins p
       WHERE p.deleted_at IS NULL
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(p.tools, '[]'::jsonb)) AS elem
         WHERE elem ? 'id' AND (elem->>'id')::bigint = $1::bigint
       )
       ORDER BY p.id ASC`,
      [toolId],
    );
    return r.rows as JsonObject[];
  },

  async toolInsert(payload: JsonObject): Promise<JsonObject> {
    const r = await db.query(
      `INSERT INTO tools (
        type, name, version, display_name, description, tags, icon_url, author, config,
        tool_source, tool_source_url, owner_user_id, is_public, status
      ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb,$10,$11,$12,$13,$14)
      RETURNING *`,
      [
        payload.type,
        payload.name,
        payload.version,
        payload.display_name ?? null,
        payload.description ?? "",
        JSON.stringify(payload.tags ?? []),
        payload.icon_url ?? null,
        payload.author ?? null,
        JSON.stringify(payload.config ?? {}),
        payload.tool_source ?? "upload",
        payload.tool_source_url ?? null,
        payload.owner_user_id ?? null,
        payload.is_public ?? true,
        payload.status ?? "active",
      ],
    );
    return r.rows[0] as JsonObject;
  },

  async toolUpdate(id: number, patch: JsonObject): Promise<JsonObject | null> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    let i = 1;
    const add = (col: string, v: unknown) => {
      sets.push(`${col} = $${i++}`);
      vals.push(v);
    };
    if ("type" in patch) add("type", patch.type);
    if ("name" in patch) add("name", patch.name);
    if ("version" in patch) add("version", patch.version);
    if ("display_name" in patch) add("display_name", patch.display_name);
    if ("description" in patch) add("description", patch.description);
    if ("tags" in patch) add("tags", JSON.stringify(patch.tags ?? []));
    if ("icon_url" in patch) add("icon_url", patch.icon_url);
    if ("author" in patch) add("author", patch.author);
    if ("config" in patch) add("config", JSON.stringify(patch.config ?? {}));
    if ("tool_source" in patch) add("tool_source", patch.tool_source);
    if ("tool_source_url" in patch) add("tool_source_url", patch.tool_source_url);
    if ("owner_user_id" in patch) add("owner_user_id", patch.owner_user_id);
    if ("is_public" in patch) add("is_public", patch.is_public);
    if ("status" in patch) add("status", patch.status);
    if ("deleted_at" in patch) add("deleted_at", patch.deleted_at);
    if (!sets.length) {
      const cur = await this.toolGetById(id, true);
      return cur;
    }
    add("updated_at", new Date());
    vals.push(id);
    // `plugins.tools` entries may carry a copy of the tool, read as stored by DAG admission, by script task dispatch (the
    // scope of a step that names none) and by the Anthropic agent view. A session turn's dispatch and `GET /v1/plugins/{id}`
    // read the tool row. One statement, so the row and the copies change together. Only keys an entry already has are rewritten.
    const r = await db.query(
      `WITH t AS (
         UPDATE tools SET ${sets.join(", ")} WHERE id = $${i} AND deleted_at IS NULL RETURNING *
       ), copies AS (
         UPDATE plugins p SET tools = (
           SELECT jsonb_agg(
             CASE WHEN e->>'id' = t.id::text THEN e || (
               SELECT COALESCE(jsonb_object_agg(f.key, f.value), '{}'::jsonb)
               FROM jsonb_each(jsonb_build_object(
                 'name', t.name, 'type', t.type, 'description', t.description, 'config', t.config)) f
               WHERE e ? f.key
             ) ELSE e END ORDER BY n)
           FROM jsonb_array_elements(p.tools) WITH ORDINALITY AS a(e, n)
         )
         FROM t
         WHERE p.deleted_at IS NULL AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.tools) = 'array' THEN p.tools ELSE '[]'::jsonb END) e
           WHERE e->>'id' = t.id::text)
       )
       SELECT * FROM t`,
      vals,
    );
    return (r.rows[0] as JsonObject) ?? null;
  },

  async toolSoftDelete(id: number): Promise<boolean> {
    const r = await db.query(
      `UPDATE tools SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return (r.rowCount ?? 0) > 0;
  },

  async pluginGetById(id: number, includeDeleted = false): Promise<JsonObject | null> {
    const del = includeDeleted ? "" : " AND deleted_at IS NULL";
    const r = await db.query(`SELECT * FROM plugins WHERE id = $1${del}`, [id]);
    return (r.rows[0] as JsonObject) ?? null;
  },

  async pluginActiveByNameAndVersion(name: string, version: string): Promise<JsonObject | null> {
    const r = await db.query(
      `SELECT * FROM plugins WHERE name = $1 AND version = $2 AND deleted_at IS NULL AND status = 'active' LIMIT 1`,
      [name, version],
    );
    return (r.rows[0] as JsonObject) ?? null;
  },

  /**
   * `opts.inheritExpiresAt` is the expiry a new version takes from its source
   * when the request names none; it is not bounded like a requested one.
   */
  async pluginInsert(payload: JsonObject, opts: { inheritExpiresAt?: Date | null } = {}): Promise<JsonObject> {
    const requested = requestedPluginExpiry(payload);
    const expiresAt = requested !== undefined ? requested : (opts.inheritExpiresAt ?? null);
    // A temporary plugin is private unless the request says otherwise, and
    // saying otherwise is refused (the CHECK constraint is the backstop).
    let isPublic = payload.is_public ?? true;
    if (expiresAt) {
      if (payload.is_public === true) throw temporaryPublicError();
      isPublic = false;
    }
    // V2 writes `resource` (object). Legacy `resources` (array) column is
    // intentionally not written here so V1 can keep its data untouched.
    const r = await db.query(
      `INSERT INTO plugins (
        name, description, version, images, tools, resource, owner_user_id, author, is_public, status, overridable, expires_at
      ) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11::jsonb,$12) RETURNING *`,
      [
        payload.name,
        payload.description ?? "",
        payload.version,
        JSON.stringify(payload.images ?? []),
        JSON.stringify(payload.tools ?? []),
        JSON.stringify(payload.resource ?? {}),
        payload.owner_user_id ?? null,
        payload.author ?? null,
        isPublic,
        payload.status ?? "active",
        JSON.stringify(normalizeOverridable(payload.overridable)),
        expiresAt,
      ],
    ).catch((e: unknown) => {
      throw isTemporaryPublicViolation(e) ? temporaryPublicError() : e;
    });
    return r.rows[0] as JsonObject;
  },

  /**
   * `opts.unchanged` names the stored `resource` and/or `overridable` that the caller's checks of this write read and did not
   * change: the row is written only while it still holds them (compared as JSON, so key order does not matter), so a write checked
   * against the other half of the pair cannot land beside a concurrent write that changed it. Null, as for a row that is gone, when
   * it does not.
   */
  async pluginUpdate(
    id: number,
    patch: JsonObject,
    opts: { unchanged?: { resource?: unknown; overridable?: unknown } } = {},
  ): Promise<JsonObject | null> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    let i = 1;
    const add = (col: string, v: unknown) => {
      sets.push(`${col} = $${i++}`);
      vals.push(v);
    };
    if ("name" in patch) add("name", patch.name);
    if ("description" in patch) add("description", patch.description);
    if ("version" in patch) add("version", patch.version);
    if ("images" in patch) add("images", JSON.stringify(patch.images ?? []));
    if ("tools" in patch) add("tools", JSON.stringify(patch.tools ?? []));
    if ("resource" in patch) add("resource", JSON.stringify(patch.resource ?? {}));
    if ("overridable" in patch) add("overridable", JSON.stringify(normalizeOverridable(patch.overridable)));
    const expiry = requestedPluginExpiry(patch);
    if (expiry !== undefined) add("expires_at", expiry);
    if ("owner_user_id" in patch) add("owner_user_id", patch.owner_user_id);
    if ("author" in patch) add("author", patch.author);
    if ("is_public" in patch) add("is_public", patch.is_public);
    if ("status" in patch) add("status", patch.status);
    if ("deleted_at" in patch) add("deleted_at", patch.deleted_at);
    if (!sets.length) return this.pluginGetById(id, true);
    add("updated_at", new Date());
    vals.push(id);
    const idAt = vals.length;
    let unchanged = "";
    for (const col of ["resource", "overridable"] as const) {
      if (opts.unchanged && Object.hasOwn(opts.unchanged, col)) {
        vals.push(JSON.stringify(opts.unchanged[col] ?? {}));
        unchanged += ` AND ${col} = $${vals.length}::jsonb`;
      }
    }
    const r = await db.query(
      `UPDATE plugins SET ${sets.join(", ")} WHERE id = $${idAt} AND deleted_at IS NULL${unchanged} RETURNING *`,
      vals,
    ).catch((e: unknown) => {
      throw isTemporaryPublicViolation(e) ? temporaryPublicError() : e;
    });
    return (r.rows[0] as JsonObject) ?? null;
  },

  async pluginSoftDelete(id: number): Promise<boolean> {
    const r = await db.query(
      `UPDATE plugins SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return (r.rowCount ?? 0) > 0;
  },

  /**
   * Atomic optimistic-lock update for `agents.update()` (design doc §9.5.1,
   * v0.16 §9.5.1 atomicity note). Single `UPDATE ... WHERE anthropic_agent_version
   * = $expected RETURNING ...` — no separate SELECT-then-UPDATE, so concurrent
   * callers with a stale `expected` value cannot both succeed. Returns null on
   * version mismatch (caller maps that to HTTP 409) or missing/deleted row.
   */
  async pluginUpdateWithVersionCheck(
    id: number,
    expectedVersion: number,
    patch: JsonObject,
  ): Promise<JsonObject | null> {
    const sets: string[] = ["anthropic_agent_version = anthropic_agent_version + 1", "updated_at = NOW()"];
    const vals: unknown[] = [];
    let i = 1;
    const add = (col: string, v: unknown) => {
      sets.push(`${col} = $${i++}`);
      vals.push(v);
    };
    if ("name" in patch) add("name", patch.name);
    if ("description" in patch) add("description", patch.description);
    if ("tools" in patch) add("tools", JSON.stringify(patch.tools ?? []));
    if ("resource" in patch) add("resource", JSON.stringify(patch.resource ?? {}));
    vals.push(id, expectedVersion);
    const r = await db.query(
      `UPDATE plugins SET ${sets.join(", ")}
       WHERE id = $${i++} AND anthropic_agent_version = $${i} AND deleted_at IS NULL
       RETURNING *`,
      vals,
    );
    return (r.rows[0] as JsonObject) ?? null;
  },

  async resourceGetById(id: number, includeDeleted = false): Promise<JsonObject | null> {
    const del = includeDeleted ? "" : " AND deleted_at IS NULL";
    const r = await db.query(`SELECT * FROM resources WHERE id = $1${del}`, [id]);
    return (r.rows[0] as JsonObject) ?? null;
  },

  /**
   * Latest live row of the given workload `type` (e.g. 'default', 'cpu', 'gpu').
   * Used by the API/event-consumer fallback chain to resolve the per-task
   * `image` and `resource` payload when neither the request body nor the
   * referenced plugin row supplies them. Operations are responsible for
   * provisioning at least one row with type='default'.
   */
  async resourceFirstByType(type: string): Promise<JsonObject | null> {
    const r = await db.query(
      `SELECT * FROM resources WHERE type = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [type],
    );
    return (r.rows[0] as JsonObject) ?? null;
  },

  async resourceInsert(payload: JsonObject): Promise<JsonObject> {
    // ``type`` is preserved for the default-resource fallback chain in
    // POST /v1/messages (resourceFirstByType('default')).
    const r = await db.query(
      `INSERT INTO resources (
        name, type, image, resource, owner_user_id, author
      ) VALUES ($1,$2,$3,$4::jsonb,$5,$6)
      RETURNING *`,
      [
        payload.name,
        payload.type ?? "",
        payload.image ?? "",
        JSON.stringify(payload.resource ?? {}),
        payload.owner_user_id ?? null,
        payload.author ?? null,
      ],
    );
    return r.rows[0] as JsonObject;
  },

  async resourceUpdate(id: number, patch: JsonObject): Promise<JsonObject | null> {
    const sets: string[] = [];
    const vals: unknown[] = [];
    let i = 1;
    const add = (col: string, v: unknown) => {
      sets.push(`${col} = $${i++}`);
      vals.push(v);
    };
    if ("name" in patch) add("name", patch.name);
    if ("type" in patch) add("type", patch.type);
    if ("image" in patch) add("image", patch.image);
    if ("resource" in patch) add("resource", JSON.stringify(patch.resource ?? {}));
    if ("owner_user_id" in patch) add("owner_user_id", patch.owner_user_id);
    if ("author" in patch) add("author", patch.author);
    if ("deleted_at" in patch) add("deleted_at", patch.deleted_at);
    if ("archived_at" in patch) add("archived_at", patch.archived_at);
    if (!sets.length) return this.resourceGetById(id, true);
    add("updated_at", new Date());
    vals.push(id);
    const r = await db.query(
      `UPDATE resources SET ${sets.join(", ")} WHERE id = $${i} AND deleted_at IS NULL RETURNING *`,
      vals,
    );
    return (r.rows[0] as JsonObject) ?? null;
  },

  async resourceSoftDelete(id: number): Promise<boolean> {
    const r = await db.query(
      `UPDATE resources SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return (r.rowCount ?? 0) > 0;
  },

  /**
   * List tools with visibility filters (subset of list_tools_repository).
   */
  async listToolsRepo(params: {
    toolType?: string;
    status?: string;
    owner?: string;
    tag?: string;
    viewerUserId?: string;
    isAdmin: boolean;
    includeDeleted: boolean;
    nameExact?: string;
    latestPerName: boolean;
    sortField: "created_at" | "updated_at";
    sortOrder: "asc" | "desc";
    offset: number;
    limit: number;
  }): Promise<{ rows: JsonObject[]; total: number }> {
    const conds: string[] = [];
    const args: unknown[] = [];
    let i = 1;
    const p = () => `$${i++}`;

    if (!params.includeDeleted) conds.push("deleted_at IS NULL");
    if (params.toolType) {
      conds.push(`type = ${p()}`);
      args.push(params.toolType);
    }
    if (params.status) {
      conds.push(`status = ${p()}`);
      args.push(params.status);
    }
    if (params.tag?.trim()) {
      conds.push(
        `EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) AS e WHERE strpos(lower(e), lower(${p()})) > 0)`,
      );
      args.push(params.tag.trim());
    }
    if (params.owner === "me" && params.viewerUserId) {
      conds.push(`owner_user_id = ${p()}`);
      args.push(params.viewerUserId);
    } else if (params.owner && params.owner !== "me") {
      conds.push(`owner_user_id = ${p()}`);
      args.push(params.owner);
    }
    if (!params.isAdmin) {
      const uid = params.viewerUserId || "";
      if (uid) {
        conds.push(`(is_public = true OR owner_user_id = ${p()})`);
        args.push(uid);
      } else {
        conds.push("is_public = true");
      }
    }
    if (params.nameExact) {
      conds.push(`name = ${p()}`);
      args.push(params.nameExact);
    }

    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const sortCol = params.sortField === "updated_at" ? "updated_at" : "created_at";
    const ord = params.sortOrder === "asc" ? "ASC" : "DESC";

    const baseFrom = params.latestPerName
      ? `(SELECT DISTINCT ON (name) * FROM tools ${where} ORDER BY name, ${sortCol} DESC, id DESC) t`
      : `(SELECT * FROM tools ${where}) t`;

    const cnt = await db.query(`SELECT COUNT(*)::int AS c FROM ${baseFrom}`, args);
    const total = (cnt.rows[0] as { c: number }).c;

    const off = p();
    const lim = p();
    args.push(params.offset, params.limit);
    const data = await db.query(
      `SELECT * FROM ${baseFrom} ORDER BY ${sortCol} ${ord}, id ${ord} OFFSET ${off} LIMIT ${lim}`,
      args,
    );
    return { rows: data.rows as JsonObject[], total };
  },

  /** Keyword search on name and description (search_tools_keyword). */
  async searchToolsKeyword(
    qtext: string,
    params: {
      toolType?: string;
      limit: number;
      offset: number;
      viewerUserId?: string;
      isAdmin: boolean;
    },
  ): Promise<{ rows: JsonObject[]; total: number }> {
    const term = (qtext || "").trim();
    const conds: string[] = ["deleted_at IS NULL"];
    const args: unknown[] = [];
    let i = 1;
    const p = () => `$${i++}`;
    if (params.toolType) {
      conds.push(`type = ${p()}`);
      args.push(params.toolType);
    }
    if (!params.isAdmin) {
      const uid = params.viewerUserId || "";
      if (uid) {
        conds.push(`(is_public = true OR owner_user_id = ${p()})`);
        args.push(uid);
      } else {
        conds.push("is_public = true");
      }
    }
    if (term) {
      conds.push(
        `(name ILIKE ${p()} OR description ILIKE ${p()})`,
      );
      const like = `%${term}%`;
      args.push(like, like);
    }
    const where = `WHERE ${conds.join(" AND ")}`;
    const cnt = await db.query(
      `SELECT COUNT(*)::int AS c FROM tools ${where}`,
      args,
    );
    const total = (cnt.rows[0] as { c: number }).c;
    const off = p();
    const lim = p();
    args.push(params.offset, params.limit);
    const data = await db.query(
      `SELECT * FROM tools ${where} ORDER BY id DESC OFFSET ${off} LIMIT ${lim}`,
      args,
    );
    return { rows: data.rows as JsonObject[], total };
  },

  async listPluginsRepo(params: {
    status?: string;
    owner?: string;
    viewerUserId?: string;
    isAdmin: boolean;
    /**
     * Which plugins a listing covers (routes/plugins.ts `scope`): `visible` is
     * public plus the viewer's own, `mine` the viewer's own, `public` the public
     * ones, `all` every plugin (admins only; the route refuses anyone else).
     * Absent keeps the older rule: an admin sees everything, anyone else
     * `visible`.
     */
    scope?: PluginListScope;
    includeDeleted: boolean;
    nameExact?: string;
    nameContains?: string;
    latestPerName: boolean;
    sortField: "created_at" | "updated_at";
    sortOrder: "asc" | "desc";
    offset: number;
    limit: number;
  }): Promise<{ rows: JsonObject[]; total: number }> {
    const conds: string[] = [];
    const args: unknown[] = [];
    let i = 1;
    const p = () => `$${i++}`;
    if (!params.includeDeleted) conds.push("deleted_at IS NULL");
    if (params.status) {
      conds.push(`status = ${p()}`);
      args.push(params.status);
    }
    if (params.owner === "me" && params.viewerUserId) {
      conds.push(`owner_user_id = ${p()}`);
      args.push(params.viewerUserId);
    } else if (params.owner && params.owner !== "me") {
      conds.push(`owner_user_id = ${p()}`);
      args.push(params.owner);
    }
    const uid = params.viewerUserId || "";
    const scope: PluginListScope = params.scope ?? (params.isAdmin ? "all" : "visible");
    if (scope === "all" && !params.isAdmin) throw new Error("scope=all is for admins");
    if (scope === "mine") {
      // No viewer means nothing is theirs.
      if (uid) {
        conds.push(`owner_user_id = ${p()}`);
        args.push(uid);
      } else conds.push("false");
    } else if (scope === "public") {
      conds.push("is_public = true");
    } else if (scope === "visible") {
      if (uid) {
        conds.push(`(is_public = true OR owner_user_id = ${p()})`);
        args.push(uid);
      } else conds.push("is_public = true");
    }
    if (params.nameExact?.trim()) {
      conds.push(`name = ${p()}`);
      args.push(params.nameExact.trim());
    } else if (params.nameContains?.trim()) {
      conds.push(`name ILIKE ${p()}`);
      args.push(`%${params.nameContains.trim()}%`);
    }
    // Collapsed, a plugin is one entry: the latest active version of an
    // (owner, name). Names are not owned -- two users may each publish "alpha"
    // -- so a name alone would let one user's higher version replace another's
    // plugin. Without an explicit status filter only active rows compete, so a
    // disabled newer version never hides the one that runs.
    if (params.latestPerName && !params.status) conds.push("status = 'active'");
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const sortCol = params.sortField === "updated_at" ? "updated_at" : "created_at";
    const ord = params.sortOrder === "asc" ? "ASC" : "DESC";
    // `version_count` is counted over the same rows (window functions run
    // before DISTINCT ON): the versions of that (owner, name) this listing
    // covers. A deleted row (admins, include_deleted) sorts after every live
    // one, so it is the entry only when nothing of the plugin is live.
    const baseFrom = params.latestPerName
      ? `(SELECT DISTINCT ON (owner_user_id, name) *,
                 COUNT(*) OVER (PARTITION BY owner_user_id, name)::int AS version_count
           FROM plugins ${where}
          ORDER BY owner_user_id, name, (deleted_at IS NOT NULL), ${PLUGIN_VERSION_ORDER}) t`
      : `(SELECT * FROM plugins ${where}) t`;
    const cnt = await db.query(`SELECT COUNT(*)::int AS c FROM ${baseFrom}`, args);
    const total = (cnt.rows[0] as { c: number }).c;
    const off = p();
    const lim = p();
    args.push(params.offset, params.limit);
    const data = await db.query(
      `SELECT * FROM ${baseFrom} ORDER BY ${sortCol} ${ord}, id ${ord} OFFSET ${off} LIMIT ${lim}`,
      args,
    );
    return { rows: data.rows as JsonObject[], total };
  },

  /**
   * Every version of one plugin -- one (owner, name), since names are not
   * owned -- that the viewer may see, newest first by the version order
   * `upsertPlugin` uses. Deleted rows are left out unless asked for.
   */
  async listPluginVersions(params: {
    name: string;
    ownerUserId: string | null;
    viewerUserId?: string;
    isAdmin: boolean;
    includeDeleted: boolean;
  }): Promise<JsonObject[]> {
    const conds = ["name = $1", "owner_user_id IS NOT DISTINCT FROM $2"];
    const args: unknown[] = [params.name, params.ownerUserId];
    if (!params.includeDeleted) conds.push("deleted_at IS NULL");
    if (!params.isAdmin) {
      if (params.viewerUserId) {
        conds.push("(is_public = true OR owner_user_id = $3)");
        args.push(params.viewerUserId);
      } else conds.push("is_public = true");
    }
    const r = await db.query(
      `SELECT id, name, version, status, is_public, owner_user_id, author, created_at, updated_at, deleted_at, expires_at
         FROM plugins WHERE ${conds.join(" AND ")} ORDER BY ${PLUGIN_VERSION_ORDER}`,
      args,
    );
    return r.rows as JsonObject[];
  },

  async listResourcesRepo(params: {
    includeDeleted: boolean;
    type?: string;
    excludeType?: string;
    ownerUserId?: string;
    isAdmin?: boolean;
    offset: number;
    limit: number;
  }): Promise<{ rows: JsonObject[]; total: number }> {
    const conds: string[] = [];
    const args: unknown[] = [];
    let i = 1;
    const p = () => `$${i++}`;
    if (!params.includeDeleted) conds.push("deleted_at IS NULL");
    if (params.type) {
      conds.push(`type = ${p()}`);
      args.push(params.type);
    } else if (params.excludeType) {
      // Default-exclude compat rows (e.g. Anthropic Environment views, type=
      // 'anthropic_env') from the native resource picker when no explicit
      // `type` was requested — see design doc §9.5.2/§12.
      conds.push(`type IS DISTINCT FROM ${p()}`);
      args.push(params.excludeType);
    }
    // Tenant isolation: when a non-admin viewer is supplied, restrict to rows
    // they own. Admins are exempt; callers that omit ownerUserId (e.g. the
    // native resource picker) are unaffected.
    if (params.ownerUserId && !params.isAdmin) {
      conds.push(`owner_user_id = ${p()}`);
      args.push(params.ownerUserId);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const cnt = await db.query(`SELECT COUNT(*)::int AS c FROM resources ${where}`, args);
    const total = (cnt.rows[0] as { c: number }).c;
    const off = p();
    const lim = p();
    args.push(params.offset, params.limit);
    const data = await db.query(
      `SELECT * FROM resources ${where} ORDER BY created_at DESC OFFSET ${off} LIMIT ${lim}`,
      args,
    );
    return { rows: data.rows as JsonObject[], total };
  },
};
