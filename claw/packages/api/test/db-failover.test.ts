// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A database failover in the middle of a turn, against a real Postgres. Skipped without DATABASE_URL, and a skip is
 * not a pass.
 *
 * A switchover demotes the old primary in place: for a moment every connection, the pool's open ones and the new
 * ones the Service still routes there, is on a server that refuses writes (25006), and then new connections reach the
 * new primary while the old ones stay on the replica. That is what `failover()` makes of this file's database: each
 * idle connection of the pool is set read-only for good, as a connection to the demoted server is, and connections
 * opened during the window are read-only too, until `promote()`. A connection to the demoted server also says it is in
 * recovery, and the pool asks every new connection that before handing it out; here a read-only one says so too
 * (`demotedSaysInRecovery`), so a connection opened before `promote()` has landed is turned away as one to the demoted
 * server is, rather than handed out to fail.
 *
 *   F1  a statement Postgres refused as read-only is sent again once, on a new connection, and is stored once
 *   F2  a failed transaction does not hand its read-only connection back, and no transaction after a failover runs on
 *       a connection from before it
 *   F3  the Router's `say` mid-turn, while the database fails over: the message is stored once and the Router told so
 *   F4  a transaction that did not ask to be retried is not, and the next one runs on the new primary
 *
 * The other half of a switchover is the old primary terminating its backends (57P01) under statements in flight. A
 * statement cut off that way may have taken effect, so only one that only reads is sent again; and a transaction
 * cut off before its COMMIT was sent rolled back, so one that asked to be retried is run once more.
 *
 *   F5  a read cut off by the switchover is sent again once and answers; a write cut off the same way is not sent again
 *   F6  a transaction that asked to be retried and was cut off before its COMMIT runs once more and lands once; one that
 *       did not ask fails
 *   F7  a transaction cut off during its COMMIT is not run again, though it asked: the COMMIT may have taken effect
 *   F8  the Router's say whose COMMIT took effect and whose answer the failover lost: the Router is told it was said,
 *       not to say it again, the web client is told, and the message is stored once
 *   F9  the same, while the database cannot be asked: the Router is told the outcome is unknown and not to say it again,
 *       the turn's final words are not delivered on top of the stored message, and the message is announced once the
 *       database answers
 *   F10 a caller that checks a connection out of the advisory-lock pool itself gets one made since the failover, and
 *       one whose server says it is not in recovery
 *   F17 a connection being asked whether its server is in recovery when a failover is noticed elsewhere is not handed
 *       out: it is from before the failover, whatever its server answers
 *   F11 the say cap's notice whose COMMIT took effect and whose answer the failover lost: the web client is told, once,
 *       and the Router hears the user was told
 *   F12 the same while the database cannot be asked: the notice is announced once the database answers, and the next
 *       refusal does not send another
 *   F13 the cap's notice whose COMMIT failed and did not take effect: it is stored and announced shortly after, once
 *   F14 the Router's say whose COMMIT failed and is not found right after, then lands: the Router is told the outcome is
 *       unknown (not to say it again), and the message is announced once it is found
 *   F15 a worker's long answer, said whole by the system with its report, whose report COMMIT took effect and whose answer the
 *       failover lost: the report sent again is a duplicate, and the answer is announced anyway, once
 *   F16 the same answer's report COMMIT rolled back, and the report sent again landed on another replica, which stored and
 *       announced it: this process's background lookup finds it in the session's stream and does not publish it again
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";
import type pg from "pg";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startWorld, type World } from "./support/assistant-world.js";

const skip = postgresSkipReason();

describe("database failover", { skip }, () => {
  let w: World;
  let admin: pg.Client;
  let alice: { userId: string; routerSid: string };
  let restoreQuery: (() => void) | undefined;

  before(async () => {
    // The pause before a retry, and between connections that reached the demoted server.
    w = await startWorld({ PG_FAILOVER_RETRY_DELAY_MS: "300" });
    admin = await w.h.connect();
    await w.q("CREATE TABLE IF NOT EXISTS failover_probe (id serial PRIMARY KEY, note text NOT NULL)");
    restoreQuery = await demotedSaysInRecovery();
  });
  after(async () => {
    restoreQuery?.();
    await admin?.query(`ALTER DATABASE "${w.h.cluster.schema}" RESET default_transaction_read_only`).catch(() => {});
    await w?.stop();
  });
  beforeEach(async () => {
    await promote();
    // Each test starts from a pool with nothing left on the read-only server of the one before, fix or no fix.
    const held: pg.PoolClient[] = [];
    while (pool().idleCount > 0) held.push(await pool().connect());
    for (const client of held) client.release(true);
    await w.q("TRUNCATE failover_probe, claw_work_item_events, claw_work_items, claw_assistant_says, claw_pending_messages, claw_tasks, claw_assistants, claw_sessions, claw_notification_outbox, claw_notification_subscriptions CASCADE");
    w.events.length = 0;
    alice = await w.user("alice");
  });

  const pool = () => w.h.app.db.db.pool;

  /**
   * The old primary is demoted: connections opened from now on are read-only, and so, for good, is every connection
   * the pool holds idle (at least `atLeast` of them, opened first if the pool has fewer). Returns their backend pids.
   */
  async function failover(atLeast = 3): Promise<number[]> {
    const held: pg.PoolClient[] = [];
    while (held.length < Math.max(atLeast, pool().idleCount)) held.push(await pool().connect());
    const pids: number[] = [];
    for (const client of held) {
      await client.query("SET SESSION default_transaction_read_only = on");
      pids.push(Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid));
    }
    await admin.query(`ALTER DATABASE "${w.h.cluster.schema}" SET default_transaction_read_only = on`);
    for (const client of held) client.release();
    return pids;
  }

  /** The new primary takes over: connections opened from now on can write. The pool's old ones are still read-only. */
  async function promote(): Promise<void> {
    await admin.query(`ALTER DATABASE "${w.h.cluster.schema}" RESET default_transaction_read_only`);
  }

  const promoteSoon = () => setTimeout(() => { void promote(); }, 50);

  /**
   * This file's demoted server is one database made read-only, which Postgres does not count as recovery, so the pool's
   * question to each new connection -- is your server in recovery -- would be answered no on the demoted server too, and
   * a connection opened before `promote()` landed would be handed out to fail its first write. A real demoted server
   * answers yes. So the question is answered here as that server would: in recovery, or refusing writes. Matched by its
   * text, which F10 pins: a pool that asked differently would fail F10, not quietly skip this. Returns the restore.
   */
  async function demotedSaysInRecovery(): Promise<() => void> {
    const { default: pgModule } = await import("pg");
    const proto = pgModule.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const real = proto.query;
    proto.query = function (this: unknown, ...args: unknown[]) {
      if (args[0] === "SELECT pg_is_in_recovery() AS r") {
        return real.call(this, "SELECT pg_is_in_recovery() OR current_setting('transaction_read_only')::boolean AS r");
      }
      return real.apply(this, args);
    };
    return () => { proto.query = real; };
  }

  /**
   * The old primary going away under a statement in flight: the backend running the statement tagged `tag` is
   * terminated (57P01), as a switchover terminates every backend of the server it demotes. Resolves once it has been.
   * Each such statement sleeps, which tells it from another backend's under the same words (a COMMIT of the app's own work).
   */
  async function terminateWhenRunning(tag: string): Promise<void> {
    for (let i = 0; i < 500; i += 1) {
      const hit = await admin.query(
        `SELECT pg_terminate_backend(pid) AS done FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND state = 'active' AND wait_event = 'PgSleep' AND query LIKE $1`,
        [`%${tag}%`],
      );
      if (hit.rows.some((r) => r.done)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`no statement tagged ${tag} ever ran`);
  }
  const probes = async () => Number((await w.q("SELECT COUNT(*)::int AS n FROM failover_probe"))[0].n);

  test("F1 a statement refused as read-only is sent again once, on a new connection, and stored once", async () => {
    await failover();
    promoteSoon();
    await w.h.app.db.db.query("INSERT INTO failover_probe (note) VALUES ('after the switchover')");
    assert.equal(await probes(), 1);
    // Every later write lands, whichever of the pool's connections it is first handed.
    for (let i = 0; i < 6; i += 1) await w.h.app.db.db.query("INSERT INTO failover_probe (note) VALUES ($1)", [`write ${i}`]);
    assert.equal(await probes(), 7);
  });

  test("F2 no transaction after a failover runs on a connection from before it", async () => {
    const old = await failover(4);
    promoteSoon();
    // The first transaction to meet the read-only server: retried, because it asked to be, on a new connection.
    const first = await w.h.app.db.inTransaction(async (q) => {
      await q("INSERT INTO failover_probe (note) VALUES ('first')");
      return Number((await q("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    }, { retryOnFailover: true });
    assert.ok(!old.includes(first), "the retry ran on a connection opened before the failover");
    // And from then on, every transaction: the pool's old connections are dropped as they come up, not used.
    for (let i = 0; i < 8; i += 1) {
      const pid = await w.h.app.db.inTransaction(async (q) => {
        await q("INSERT INTO failover_probe (note) VALUES ($1)", [`tx ${i}`]);
        return Number((await q("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      });
      assert.ok(!old.includes(pid), `transaction ${i} ran on a read-only connection from before the failover`);
    }
    assert.equal(await probes(), 9);
  });

  test("F3 the Router's say mid-turn, while the database fails over: stored once, and the Router is told it was", async () => {
    const turn = await w.routerTurn(alice);
    await failover();
    promoteSoon();
    const out = await w.mod.tools.say(turn as never, { text: "The build is green." }, w.sayDeps);
    assert.equal(out.ok, true);
    const says = await w.q("SELECT say_id, text, fallback FROM claw_assistant_says");
    assert.deepEqual(says.map((s) => [s.say_id, s.text, s.fallback]), [[out.say_id, "The build is green.", false]]);
    assert.equal(w.events.length, 1, "the web client is told once");
    assert.equal(w.events[0].say_id, out.say_id);
  });

  test("F4 a transaction that did not ask to be retried fails, and the next one runs on the new primary", async () => {
    const old = await failover(2);
    await assert.rejects(
      w.h.app.db.inTransaction(async (q) => { await q("INSERT INTO failover_probe (note) VALUES ('refused')"); }),
      (err: { code?: string }) => err.code === "25006",
    );
    await promote();
    const pid = await w.h.app.db.inTransaction(async (q) => {
      await q("INSERT INTO failover_probe (note) VALUES ('next')");
      return Number((await q("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    });
    assert.ok(!old.includes(pid));
    assert.deepEqual((await w.q("SELECT note FROM failover_probe")).map((r) => r.note), ["next"]);
  });

  test("F5 a read cut off by the switchover is sent again once and answers; a write cut off the same way is not", async () => {
    const { isIdempotentStatement } = w.h.app.db;
    for (const read of ["SELECT 1", "  select updated_at, deleted_at FROM t WHERE id = $1", "WITH x AS (SELECT 1) SELECT * FROM x"]) {
      assert.equal(isIdempotentStatement(read), true, read);
    }
    for (const notOnly of [
      "UPDATE t SET x = 1", "SELECT * FROM t FOR UPDATE", "SELECT nextval('s')", "SELECT pg_advisory_lock(1)",
      "SELECT 1; DELETE FROM t", "WITH x AS (DELETE FROM t RETURNING 1) SELECT * FROM x", "SELECT * INTO t2 FROM t",
    ]) {
      assert.equal(isIdempotentStatement(notOnly), false, notOnly);
    }

    const [read] = await Promise.all([
      w.h.app.db.db.query("SELECT pg_sleep(0.4) AS slept, 'f5-read' AS tag, 42 AS answer"),
      terminateWhenRunning("f5-read"),
    ]);
    assert.equal(read.rows[0].answer, 42);

    await Promise.all([
      assert.rejects(
        w.h.app.db.db.query(
          "WITH w AS (INSERT INTO failover_probe (note) VALUES ('f5-write') RETURNING id) SELECT pg_sleep(0.4), (SELECT COUNT(*) FROM w) AS n",
        ),
        (err: { code?: string; message?: string }) => err.code === "57P01" || /^Connection terminated/.test(err.message ?? ""),
      ),
      terminateWhenRunning("f5-write"),
    ]);
    assert.equal(await probes(), 0, "a statement that may have taken effect is not run again");
  });

  test("F6 a transaction that asked to be retried and was cut off before its COMMIT runs once more and lands once", async () => {
    let runs = 0;
    const cutOff = (tag: string) => async (q: (text: string, params?: unknown[]) => Promise<pg.QueryResult>) => {
      runs += 1;
      await q("INSERT INTO failover_probe (note) VALUES ($1)", [tag]);
      if (runs === 1) await Promise.all([q(`SELECT pg_sleep(0.4), '${tag}-sleep'`), terminateWhenRunning(`${tag}-sleep`)]);
    };
    await w.h.app.db.inTransaction(cutOff("f6-retried"), { retryOnFailover: true });
    assert.equal(runs, 2);
    assert.deepEqual((await w.q("SELECT note FROM failover_probe")).map((r) => r.note), ["f6-retried"], "stored once");

    runs = 0;
    await assert.rejects(w.h.app.db.inTransaction(cutOff("f6-not-asked")), (err: { code?: string; message?: string }) =>
      err.code === "57P01" || /^Connection terminated/.test(err.message ?? ""));
    assert.equal(runs, 1);
    assert.equal(await probes(), 1);
  });

  test("F7 a transaction cut off during its COMMIT is not run again, though it asked", async () => {
    // A deferred trigger that takes a while: the transaction's COMMIT is the statement in flight when the backend goes.
    await w.q("CREATE TABLE IF NOT EXISTS failover_slow_commit (id int)");
    await w.q(`CREATE OR REPLACE FUNCTION failover_slow_commit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_sleep(0.4); RETURN NULL; END $$`);
    await w.q("DROP TRIGGER IF EXISTS failover_slow_commit ON failover_slow_commit");
    await w.q(`CREATE CONSTRAINT TRIGGER failover_slow_commit AFTER INSERT ON failover_slow_commit
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION failover_slow_commit()`);
    let runs = 0;
    await Promise.all([
      assert.rejects(
        w.h.app.db.inTransaction(async (q) => {
          runs += 1;
          await q("INSERT INTO failover_slow_commit VALUES (1)");
        }, { retryOnFailover: true }),
        (err: { code?: string; message?: string }) => err.code === "57P01" || /^Connection terminated/.test(err.message ?? ""),
      ),
      terminateWhenRunning("COMMIT"),
    ]);
    assert.equal(runs, 1, "a COMMIT that may have taken effect is not followed by a second run");
  });

  /**
   * A switchover between a COMMIT taking effect and its answer: the first COMMIT runs, and then the connection is
   * reported gone. `alsoFail` statements fail the same way while `run` lasts.
   */
  async function commitAnswerLost<T>(run: () => Promise<T>, alsoFail: (text: string) => boolean = () => false): Promise<{ out: T; cut: number }> {
    const { default: pgModule } = await import("pg");
    const proto = pgModule.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const real = proto.query;
    const gone = () => Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    let cut = 0;
    proto.query = function (this: unknown, ...args: unknown[]) {
      if (args[0] === "COMMIT" && cut === 0) {
        cut += 1;
        return (real.apply(this, args) as Promise<unknown>).then(() => { throw gone(); });
      }
      if (cut > 0 && typeof args[0] === "string" && alsoFail(args[0])) {
        const callback = args.find((a) => typeof a === "function") as ((err: Error) => void) | undefined;
        if (callback) { setImmediate(() => callback(gone())); return undefined; }
        return Promise.reject(gone());
      }
      return real.apply(this, args);
    };
    try {
      return { out: await run(), cut };
    } finally {
      proto.query = real;
    }
  }

  test("F8 the Router's say whose COMMIT took effect and whose answer the failover lost: told it was said, stored once", async () => {
    const turn = await w.routerTurn(alice);
    const { out, cut } = await commitAnswerLost(() => w.mod.tools.say(turn as never, { text: "The deploy is done." }, w.sayDeps));
    assert.equal(cut, 1, "the COMMIT's answer was lost");
    assert.equal(out.ok, true, "not a fault: the Router would say it again");
    const says = await w.q("SELECT say_id, text FROM claw_assistant_says");
    assert.deepEqual(says.map((s) => [s.say_id, s.text]), [[out.say_id, "The deploy is done."]]);
    assert.deepEqual(w.events.map((e) => e.say_id), [out.say_id], "the web client is told, once");
  });

  test("F9 the same while the database cannot be asked: the outcome is unknown, and the message is not sent twice", async () => {
    const turn = await w.routerTurn(alice);
    await w.q("UPDATE claw_tasks SET prompt = 'Is the deploy done?' WHERE task_id = $1", [turn.task_id]);
    const { out, cut } = await commitAnswerLost(
      () => w.mod.tools.say(turn as never, { text: "The deploy is done." }, w.sayDeps).then(
        () => "said", (err: { code?: string }) => err.code ?? String(err)),
      (text) => /FROM claw_assistant_says WHERE say_id/.test(text),
    );
    assert.equal(cut, 1);
    assert.equal(out, "say_outcome_unknown", "a refusal that says not to say it again, not a fault that asks to");
    // The Router ends the turn with the words, as it is told to: they are not delivered on top of the stored message.
    const ended = await w.mod.routerTurnEnd.deliverUnsaidAnswer(
      { sessionId: alice.routerSid, runIds: [turn.task_id], failed: false, interrupted: false, finalText: "The deploy is done." },
      w.sayDeps,
    );
    assert.equal(ended, "skipped");
    const [stored] = await w.q("SELECT say_id, text FROM claw_assistant_says");
    assert.equal(stored.text, "The deploy is done.");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_says"))[0].n, 1);
    // Looked up again in the background once the database answers, and announced: the web client is told, once.
    const deadline = Date.now() + 5_000;
    while (!w.events.some((e) => e.say_id === stored.say_id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(w.events.map((e) => e.say_id), [stored.say_id]);
  });

  test("F10 a direct lock-pool checkout after a failover gets a connection made since, on a server not in recovery", async () => {
    const lockPool = w.h.app.db.db.lockPool;
    const pidOf = async (client: pg.PoolClient) => Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
    // Connections the lock pool holds idle from before the switchover.
    const held = [await lockPool.connect(), await lockPool.connect(), await lockPool.connect()];
    const old = await Promise.all(held.map(pidOf));
    for (const client of held) client.release();
    w.h.app.db.noteFailover(Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }));

    // While the Service still routes new connections to the demoted server: it is in recovery, twice.
    const { default: pgModule } = await import("pg");
    const proto = pgModule.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const real = proto.query;
    let asked = 0;
    proto.query = function (this: unknown, ...args: unknown[]) {
      if (args[0] === "SELECT pg_is_in_recovery() AS r") {
        asked += 1;
        if (asked <= 2) return Promise.resolve({ rows: [{ r: true }] });
      }
      return real.apply(this, args);
    };
    let client: pg.PoolClient;
    try {
      client = await lockPool.connect();
    } finally {
      proto.query = real;
    }
    try {
      assert.equal(asked, 3, "asked until a connection reached the primary");
      assert.ok(!old.includes(await pidOf(client)), "a connection from before the failover was handed out");
    } finally {
      client.release();
    }
  });

  test("F17 a connection asked about recovery as a failover is noticed elsewhere is not handed out", async () => {
    const { db: dbModule } = w.h.app;
    // The pool holds nothing, so the checkout opens a connection and asks it; another connection meets the failover
    // while that question is out, and the server still answers that it is not in recovery.
    const idle: pg.PoolClient[] = [];
    while (pool().idleCount > 0) idle.push(await pool().connect());
    for (const held of idle) held.release(true);
    const { default: pgModule } = await import("pg");
    const proto = pgModule.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const real = proto.query;
    let asked = 0;
    proto.query = function (this: unknown, ...args: unknown[]) {
      if (args[0] === "SELECT pg_is_in_recovery() AS r" && asked === 0) {
        asked += 1;
        return (real.apply(this, args) as Promise<unknown>).then((answer) => {
          dbModule.noteFailover(Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }));
          return answer;
        });
      }
      return real.apply(this, args);
    };
    let client: pg.PoolClient;
    try {
      client = await pool().connect();
    } finally {
      proto.query = real;
    }
    try {
      assert.equal(asked, 1);
      assert.equal(dbModule.failoverSince(client), undefined, "a connection from before the failover was handed out");
    } finally {
      client.release();
    }
  });

  test("F11 the cap's notice whose COMMIT took effect and whose answer the failover lost: announced, once", async () => {
    // A user of its own: a cap notice's id is the user's and the hour's, and this process remembers what it announced.
    const user = await w.user("f11-user");
    const turn = await w.routerTurn(user);
    const capped = { ...w.sayDeps, maxPerHour: 1 };
    assert.equal((await w.mod.tools.say(turn as never, { text: "First." }, capped)).ok, true);
    w.events.length = 0;
    // At the cap the say's own transaction rolls back, so the first COMMIT is the notice's.
    const { out, cut } = await commitAnswerLost(() => w.mod.tools.say(turn as never, { text: "Second." }, capped).then(
      () => ({ code: "said", message: "" }), (err: { code?: string; message?: string }) => ({ code: err.code, message: err.message ?? "" })));
    assert.equal(cut, 1, "the notice's COMMIT answer was lost");
    assert.equal(out.code, "say_rate_limited");
    assert.match(out.message, /has been told/);
    const notices = await w.q("SELECT say_id, text FROM claw_assistant_says WHERE fallback");
    assert.deepEqual(notices.map((n) => n.text), [w.mod.outbound.sayCapNotice("Second.")]);
    assert.deepEqual(w.events.map((e) => e.say_id), [notices[0].say_id], "the web client is told, once");
  });

  test("F12 the cap's notice whose COMMIT answer was lost while the database cannot be asked: announced later, once", async () => {
    // A user of its own: a cap notice's id is the user's and the hour's, and this process remembers what it announced.
    const user = await w.user("f12-user");
    const turn = await w.routerTurn(user);
    const capped = { ...w.sayDeps, maxPerHour: 1 };
    assert.equal((await w.mod.tools.say(turn as never, { text: "First." }, capped)).ok, true);
    w.events.length = 0;
    const refused = (text: string) => w.mod.tools.say(turn as never, { text }, capped).then(
      () => "said", (err: { code?: string }) => err.code ?? String(err));
    const { out, cut } = await commitAnswerLost(() => refused("Second."), (text) => /FROM claw_assistant_says WHERE say_id/.test(text));
    assert.equal(cut, 1);
    assert.equal(out, "say_rate_limited");
    const [notice] = await w.q("SELECT say_id FROM claw_assistant_says WHERE fallback");
    assert.ok(notice, "the notice is stored");
    const deadline = Date.now() + 5_000;
    while (!w.events.some((e) => e.say_id === notice.say_id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(w.events.map((e) => e.say_id), [notice.say_id], "announced once the database answered");
    assert.equal(await refused("Third."), "say_rate_limited");
    assert.equal(w.events.length, 1, "the next refusal finds the notice and sends no other");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_says WHERE fallback"))[0].n, 1);
  });

  test("F13 the cap's notice whose COMMIT failed without taking effect: stored and announced shortly after, once", async () => {
    // A user of its own: a cap notice's id is the user's and the hour's, and this process remembers what it announced.
    const user = await w.user("f13-user");
    const turn = await w.routerTurn(user);
    const capped = { ...w.sayDeps, maxPerHour: 1 };
    assert.equal((await w.mod.tools.say(turn as never, { text: "First." }, capped)).ok, true);
    w.events.length = 0;
    const refused = (text: string) => w.mod.tools.say(turn as never, { text }, capped).then(
      () => ({ code: "said", message: "" }), (err: { code?: string; message?: string }) => ({ code: err.code, message: err.message ?? "" }));
    // The notice's COMMIT is lost with the connection before it took effect: rolled back, and reported as 57P01.
    const { default: pgModule } = await import("pg");
    const proto = pgModule.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const real = proto.query;
    let cut = 0;
    proto.query = function (this: unknown, ...args: unknown[]) {
      if (args[0] === "COMMIT" && cut === 0) {
        cut += 1;
        return (real.apply(this, ["ROLLBACK"]) as Promise<unknown>).then(() => {
          throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
        });
      }
      return real.apply(this, args);
    };
    let out: { code?: string; message: string };
    try {
      out = await refused("Second.");
    } finally {
      proto.query = real;
    }
    assert.equal(cut, 1);
    assert.equal(out.code, "say_rate_limited");
    assert.doesNotMatch(out.message, /has been told/, "the Router is not told the user heard of it");
    const deadline = Date.now() + 5_000;
    const notices = async () => w.q("SELECT say_id FROM claw_assistant_says WHERE fallback");
    while (!w.events.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const [notice] = await notices();
    assert.ok(notice, "the notice is stored after all");
    assert.deepEqual(w.events.map((e) => e.say_id), [notice.say_id], "and announced, once");
    assert.equal((await refused("Third.")).code, "say_rate_limited");
    assert.equal(w.events.length, 1, "the next refusal finds it and sends no other");
    assert.equal((await notices()).length, 1);
    // The lookup that went on in the background finds the notice too, and does not announce it again.
    await new Promise((r) => setTimeout(r, 15 * 300 + 500));
    assert.equal(w.events.length, 1, "announced once, not again by the background lookup");
  });

  test("F14 a say whose COMMIT failed and is not found at once, then lands: unknown to the Router, announced when found", async () => {
    const turn = await w.routerTurn(alice);
    // The connection goes during the COMMIT, and the server finishes it later: here the COMMIT is rolled back and the
    // same row is written a little later, as the backend that outlived its client would.
    const { default: pgModule } = await import("pg");
    const proto = pgModule.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const real = proto.query;
    let row: unknown[] | undefined;
    let cut = 0;
    proto.query = function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].includes("INSERT INTO claw_assistant_says") && !row) row = args[1] as unknown[];
      if (args[0] === "COMMIT" && cut === 0) {
        cut += 1;
        return (real.apply(this, ["ROLLBACK"]) as Promise<unknown>).then(() => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        });
      }
      return real.apply(this, args);
    };
    let out: { code?: string; message?: string };
    try {
      out = await w.mod.tools.say(turn as never, { text: "The deploy is done." }, w.sayDeps).then(
        () => ({ code: "said" }), (err: { code?: string; message?: string }) => ({ code: err.code, message: err.message }));
    } finally {
      proto.query = real;
    }
    assert.equal(cut, 1);
    assert.equal(out.code, "say_outcome_unknown", "not a fault that asks for the say again");
    assert.ok(row, "the say was being stored");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_says"))[0].n, 0);
    // Past the first background lookup, which finds nothing yet: the commit lands only after it.
    await new Promise((r) => setTimeout(r, 5 * 300 + 500));
    assert.equal(w.events.length, 0);
    await w.q(
      `INSERT INTO claw_assistant_says (say_id, user_id, item_id, item_attention_seq, text, fallback) VALUES ($1, $2, $3, $4, $5, $6)`,
      row,
    );
    const deadline = Date.now() + 8_000;
    while (!w.events.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(w.events.map((e) => e.say_id), [(row as unknown[])[0]], "announced once it was found");
  });

  test("F15 a long answer whose report COMMIT took effect and whose answer was lost: announced anyway, once", async () => {
    const reports = await import("../src/assistant/reports.js");
    const realDeps = reports.reportPorts.sayDeps;
    reports.reportPorts.sayDeps = w.sayDeps;
    try {
      const item = await w.createItem(alice, "List the runs");
      const answer = Array.from({ length: 40 }, (_, i) => `- run ${i + 1}: finished in ${i + 3} minutes`).join("\n");
      assert.ok(reports.answerSentWhole("answer", answer), "an answer the system says whole");
      const turn = await w.workerTurn(item.itemId);
      const { out, cut } = await commitAnswerLost(() => w.mod.tools.report(turn as never, { kind: "answer", summary: answer }).then(
        () => "recorded", (err: { code?: string }) => err.code ?? String(err)));
      assert.equal(cut, 1, "the report's COMMIT answer was lost");
      assert.equal(out, "57P01", "the worker hears that its report failed");
      const stored = await w.q("SELECT say_id::text AS say_id, text FROM claw_assistant_says WHERE item_id = $1", [item.itemId]);
      assert.equal(stored.length, 1, "the COMMIT took effect: the answer is stored for sending");
      assert.ok(String(stored[0].text).endsWith(answer));
      // The worker sends its report again: a duplicate of the one that landed, which announces nothing itself.
      await w.mod.tools.report(turn as never, { kind: "answer", summary: answer });
      const deadline = Date.now() + 8_000;
      while (!w.events.some((e) => e.say_id === stored[0].say_id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.equal(w.events.filter((e) => e.say_id === stored[0].say_id).length, 1, "the web client is told, once");
      assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_says WHERE item_id = $1", [item.itemId]))[0].n, 1);
    } finally {
      reports.reportPorts.sayDeps = realDeps;
    }
  });

  test("F16 a long answer whose report COMMIT rolled back and landed on another replica: not published twice", async () => {
    const reports = await import("../src/assistant/reports.js");
    const { deterministicEventId } = await import("../src/notifications/outbox.js");
    const realDeps = reports.reportPorts.sayDeps;
    reports.reportPorts.sayDeps = w.sayDeps;
    try {
      const item = await w.createItem(alice, "List the runs again");
      const answer = Array.from({ length: 40 }, (_, i) => `- run ${i + 1}: finished in ${i + 3} minutes`).join("\n");
      const turn = await w.workerTurn(item.itemId);
      const seq = Number((await w.q("SELECT attention_seq FROM claw_work_items WHERE item_id = $1", [item.itemId]))[0].attention_seq) + 1;
      // The report's COMMIT is lost with the connection before it took effect: rolled back, and reported as 57P01.
      const { default: pgModule } = await import("pg");
      const proto = pgModule.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
      const real = proto.query;
      let cut = 0;
      proto.query = function (this: unknown, ...args: unknown[]) {
        if (args[0] === "COMMIT" && cut === 0) {
          cut += 1;
          return (real.apply(this, ["ROLLBACK"]) as Promise<unknown>).then(() => {
            throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
          });
        }
        return real.apply(this, args);
      };
      let out: string;
      try {
        out = await w.mod.tools.report(turn as never, { kind: "answer", summary: answer }).then(
          () => "recorded", (err: { code?: string }) => err.code ?? String(err));
      } finally {
        proto.query = real;
      }
      assert.equal(cut, 1);
      assert.equal(out, "57P01");
      assert.equal((await w.q("SELECT * FROM claw_assistant_says WHERE item_id = $1", [item.itemId])).length, 0, "rolled back");
      // Another replica takes the report sent again: it stores the answer under the same id and publishes its event, which the
      // event consumer persists in the session.
      const sayId = deterministicEventId("work_item.needs_you", item.itemId, String(seq));
      await w.q(
        "INSERT INTO claw_assistant_says (say_id, user_id, item_id, item_attention_seq, text, fallback) VALUES ($1, $2, $3, $4, $5, true)",
        [sayId, alice.userId, item.itemId, seq, `#1 "List the runs again": ${answer}`],
      );
      await w.q(
        "INSERT INTO claw_session_events (event_id, session_id, event, data) VALUES ('f16-ev', $1, 'AssistantSay', $2::jsonb)",
        [alice.routerSid, JSON.stringify({ type: "AssistantSay", session_id: alice.routerSid, say_id: sayId })],
      );
      // Past this process's first background lookups, which find the answer stored: it is not published a second time.
      await new Promise((r) => setTimeout(r, 15 * 300 + 500));
      assert.equal(w.events.filter((e) => e.say_id === sayId).length, 0, "the event the other replica published is the only one");
    } finally {
      reports.reportPorts.sayDeps = realDeps;
    }
  });
});
