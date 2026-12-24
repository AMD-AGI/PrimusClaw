// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The code-change routes and how an ended attempt is judged.
 *
 * The routes run against a real PostgreSQL engine (PGlite) with the tables'
 * own DDL, because what they promise is in the statements: one attempt per
 * number, a settle written once, a release only of the hold it names. The
 * session, message, run and cancel routes they call are stand-ins on the same
 * server, answering in the shapes the real ones answer with, so what is
 * asserted is what the code-change routes send them and make of the answers.
 *
 *   A1 an ended attempt's artifacts are hashed into the manifest, verification files as they stream; the outcome follows the contract
 *   A2 the setup record decides a failed base or input, and an attempt never set up is the agent's failure
 *   A3 an artifact over its limit is left out of the manifest and named by the outcome
 *   A4 a platform kill other than the deadline is the sandbox failing
 *   R1 a create starts attempt 1: a bound session, its inputs stored, the change in its config, one message
 *   R2 a replay starts nothing; the same id with another spec is refused
 *   R3 a run that ends is settled on read; artifacts by manifest name; the hold keeps the session; release deletes them
 *   R3c archived-session retention does not take a session whose artifacts are held
 *   E1 the expiry sweep deletes the artifacts of a hold that ran out, keeps its inputs, and leaves a live hold
 *   E2 a hold released before it ran out is not the sweep's
 *   E3 a deletion that fails leaves the hold for the next pass
 *   E4 two passes at once expire each hold once
 *   E5 the sweep settles an ended attempt nobody read, so its hold starts; a running one is left
 *   R4 retry: the same spec only, one at a time, with the inputs carried over, up to max_attempts
 *   R5 cancel stops the running attempt's run, and is a no-op with none running
 *   R6 a run that could not start is taken back, attempt and session, and can be asked for again
 *   R7 another user's change is not found
 *   R8 a start left part way is taken back: given the run its session opened, or deleted with its session
 *   R9 a start whose run was not recorded and whose session could not be deleted keeps the attempt, and its run is found
 *   D1 the DDL runs twice
 */
import test, { after, afterEach, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import Fastify, { type FastifyInstance } from "fastify";
import { parseCodeChangeSpec, type CodeChangeSpec } from "@claw/protocol";

import { db } from "../src/infra/db.js";
import type { UserInfo } from "../src/auth/models.js";
import { CODE_CHANGE_SCHEMA_SQL } from "../src/code-changes/schema.js";
import { registerCodeChangeRoutes, type CodeChangeDeps } from "../src/code-changes/routes.js";
import { assessAttempt, attemptRunOf } from "../src/code-changes/settle.js";
import type { ArtifactStore } from "../src/task-artifacts/store.js";
import { sessionHoldsArtifacts } from "../src/code-changes/store.js";
import { retentionPredicate } from "../src/sessions/retention.js";
import { settleUnreadAttempts, sweepExpiredHolds } from "../src/code-changes/expiry.js";

const OWNER: UserInfo = { userId: "u-owner", userName: "u-owner", roles: ["default"], platformKey: "pk", virtualKey: "vk" };
const OTHER: UserInfo = { ...OWNER, userId: "u-other", userName: "u-other" };
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPO = "https://github.com/example-org/example-repo";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const originalQuery = db.query;
let pg: PGlite;
let caller: UserInfo = OWNER;

// --- the stand-ins ---------------------------------------------------------------

let objects: Map<string, Buffer>;
let sessions: number;
let messages: Array<{ sessionId: string; body: Record<string, unknown> }>;
let deletes: string[];
let cancels: string[];
let runs: Map<string, unknown>;
let messageAnswer: { status: number; body: Record<string, unknown> } | null;
let deleteFails: boolean;
let sessionDeleteStatus: number;
/** The keys read whole, rather than hashed as they stream. */
let readWhole: string[];

const memoryStore: ArtifactStore = {
  async get(key, maxBytes) {
    readWhole.push(key);
    const b = objects.get(key);
    if (!b) return null;
    return b.length > maxBytes ? "too_large" : b;
  },
  async digest(key, maxBytes) {
    const b = objects.get(key);
    if (!b) return null;
    return b.length > maxBytes ? "too_large" : { size: b.length, sha256: sha(b) };
  },
  async list(prefix, maxKeys) {
    return [...objects.entries()].filter(([k]) => k.startsWith(prefix)).slice(0, maxKeys).map(([key, b]) => ({ key, size: b.length }));
  },
};

const deps: CodeChangeDeps = {
  store: memoryStore,
  async putInput(key, bytes) { objects.set(key, bytes); },
  async sendArtifact(reply, key, contentType) {
    const b = objects.get(key);
    if (!b) return false;
    await reply.header("content-type", contentType).send(b);
    return true;
  },
  async deleteObjects(keys) {
    if (deleteFails) throw new Error("store unavailable");
    for (const k of keys) objects.delete(k);
  },
  now: () => new Date(),
};

before(async () => {
  pg = await PGlite.create();
  await pg.exec(`CREATE TABLE claw_sessions (
    session_id TEXT PRIMARY KEY, user_id TEXT, config JSONB DEFAULT '{}'::jsonb, deleted_at TIMESTAMPTZ)`);
  for (const sql of CODE_CHANGE_SCHEMA_SQL) await pg.exec(sql);
});
after(async () => { await pg.close(); });

beforeEach(async () => {
  await pg.exec("TRUNCATE claw_sessions; TRUNCATE claw_code_changes; TRUNCATE claw_code_change_attempts");
  caller = OWNER;
  objects = new Map();
  sessions = 0;
  messages = [];
  deletes = [];
  cancels = [];
  runs = new Map();
  messageAnswer = null;
  deleteFails = false;
  sessionDeleteStatus = 200;
  readWhole = [];
  db.query = (async (sql: string, params: unknown[] = []) => {
    const r = await pg.query(sql, params);
    return { rows: r.rows, rowCount: r.rows.length || r.affectedRows || 0 };
  }) as typeof db.query;
});
afterEach(() => { db.query = originalQuery; });

async function app(): Promise<FastifyInstance> {
  const instance = Fastify();
  instance.addHook("preHandler", async (req) => { (req as unknown as { user: UserInfo }).user = caller; });
  instance.post("/v1/sessions", async (req) => {
    const body = req.body as { config?: unknown };
    const id = `s-${++sessions}`;
    await pg.query("INSERT INTO claw_sessions (session_id, user_id, config) VALUES ($1, $2, $3::jsonb)",
      [id, caller.userId, JSON.stringify(body.config ?? {})]);
    return { ok: true, data: { session_id: id, agent_status: "idle" } };
  });
  instance.post<{ Params: { id: string } }>("/v1/sessions/:id/messages", async (req, reply) => {
    messages.push({ sessionId: req.params.id, body: req.body as Record<string, unknown> });
    if (messageAnswer) return reply.status(messageAnswer.status).send(messageAnswer.body);
    return { ok: true, session_id: req.params.id, accepted: true, run_id: `run-${req.params.id}` };
  });
  instance.delete<{ Params: { id: string } }>("/v1/sessions/:id", async (req, reply) => {
    deletes.push(req.params.id);
    if (sessionDeleteStatus !== 200) return reply.status(sessionDeleteStatus).send({ ok: false, error: "teardown_unavailable" });
    await pg.query("DELETE FROM claw_sessions WHERE session_id = $1", [req.params.id]);
    return { ok: true, session_id: req.params.id };
  });
  instance.get<{ Querystring: { session_ids: string } }>("/v1/runs", async (req) => {
    const sid = req.query.session_ids;
    return { runs: runs.has(`run-${sid}`) ? [{ run_id: `run-${sid}`, session_id: sid }] : [], requested: 1 };
  });
  instance.get<{ Params: { runId: string } }>("/v1/runs/:runId", async (req, reply) => {
    const view = runs.get(req.params.runId);
    if (!view) return reply.status(404).send({ ok: false, error: "run_not_found" });
    return view;
  });
  instance.post<{ Params: { taskId: string } }>("/v1/tasks/:taskId/cancel", async (req) => {
    cancels.push(req.params.taskId);
    return { ok: true, cancelled: true };
  });
  await registerCodeChangeRoutes(instance, deps);
  await instance.ready();
  return instance;
}

const running = { phase: "running", terminal: null };
const ended = (cls = "exited", kill = "", failure = "") => ({ phase: "terminal", terminal: { class: cls, kill_reason: kill, failure_reason: failure } });

const NOTES = Buffer.from("# notes\n");
function request(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    change_id: "change-1",
    repo: { url: REPO, commit: COMMIT },
    brief: "Change src/range.ts and write result.json.",
    inputs: [{ path: "brief/notes.md", content_base64: NOTES.toString("base64"), sha256: sha(NOTES) }],
    allowed_paths: ["src/"],
    limits: { max_runtime_sec: 900, max_attempts: 2 },
    ...over,
  };
}

function parsed(over: Record<string, unknown> = {}): { spec: CodeChangeSpec; digest: string } {
  const r = parseCodeChangeSpec(request(over));
  assert.ok(r.ok, r.ok ? "" : r.error);
  return { spec: r.spec, digest: r.spec_digest };
}

const out = (sid: string, name: string) => `users/u-owner/sessions/${sid}/.code-changes/out/${name}`;
const setupKey = (sid: string) => `users/u-owner/sessions/${sid}/.code-changes/setup.json`;
const PATCH = "diff --git a/src/range.ts b/src/range.ts\n--- a/src/range.ts\n+++ b/src/range.ts\n@@ -1 +1 @@\n-export const n = 1;\n+export const n = 2;\n";
const SETUP_OK = JSON.stringify({ version: 1, base: "checked_out", inputs: "placed", collected: true, detail: "" });

/** What Brain leaves in the store for an attempt that did its work. */
function collected(sid: string, patch = PATCH, result = "{\"ok\":true}\n"): void {
  objects.set(setupKey(sid), Buffer.from(SETUP_OK));
  objects.set(out(sid, "patch.diff"), Buffer.from(patch));
  objects.set(out(sid, "result.json"), Buffer.from(result));
  objects.set(out(sid, "verification/test.log"), Buffer.from("pass\n"));
}

const assess = (spec: CodeChangeSpec, digest: string, run = ended()) => assessAttempt({
  spec, specDigest: digest, attempt: 1, runId: "run-1", run: attemptRunOf(run)!, sessionPrefix: "users/u-owner/sessions/s-1/",
}, memoryStore);

// --- judging an ended attempt -------------------------------------------------------------

test("A1 an ended attempt's artifacts are hashed into the manifest, and the outcome follows the contract", async () => {
  const { spec, digest } = parsed();
  collected("s-1");
  const a = await assess(spec, digest);
  assert.deepEqual(a.verdict, { outcome: "changed", violations: [], detail: "" });
  assert.deepEqual(a.manifest, {
    version: 1, change_id: "change-1", attempt: 1, run_id: "run-1", spec_digest: digest, base_commit: COMMIT,
    outcome: "changed", violations: [],
    artifacts: [
      { name: "patch.diff", kind: "patch", size: PATCH.length, sha256: sha(PATCH) },
      { name: "result.json", kind: "result", size: 12, sha256: sha("{\"ok\":true}\n") },
      { name: "verification/test.log", kind: "verification", size: 5, sha256: sha("pass\n") },
    ],
  });
  assert.match(a.manifest_digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(readWhole.map((k) => k.slice("users/u-owner/sessions/s-1/.code-changes/".length)),
    ["setup.json", "out/patch.diff", "out/result.json"], "verification files are hashed as they stream, never read whole");

  const review = parsed({ allowed_paths: [] });
  const v = await assess(review.spec, review.digest);
  assert.deepEqual(v.verdict, { outcome: "path_violation", violations: ["src/range.ts"], detail: "1 changed path(s) are not allowed" });
  objects.set(out("s-1", "patch.diff"), Buffer.alloc(0));
  assert.equal((await assess(review.spec, review.digest)).verdict.outcome, "no_change");
  objects.delete(out("s-1", "result.json"));
  assert.equal((await assess(review.spec, review.digest)).verdict.outcome, "result_missing");
  assert.equal((await assess(spec, digest, ended("cancelled", "user"))).verdict.outcome, "cancelled");
  assert.equal((await assess(spec, digest, ended("killed", "deadline"))).verdict.outcome, "deadline");
});

test("A2 the setup record decides a failed base or input; an attempt never set up is the agent's failure", async () => {
  const { spec, digest } = parsed();
  objects.set(setupKey("s-1"), Buffer.from(JSON.stringify({
    version: 1, base: "unavailable", inputs: "not_reached", collected: false, detail: `commit ${COMMIT} could not be checked out (fetch_failed)`,
  })));
  assert.deepEqual((await assess(spec, digest)).verdict, {
    outcome: "base_unavailable", violations: [], detail: `commit ${COMMIT} could not be checked out (fetch_failed)`,
  });
  objects.set(setupKey("s-1"), Buffer.from(JSON.stringify({ version: 1, base: "checked_out", inputs: "failed", collected: false, detail: "input brief/notes.md does not match its digest" })));
  assert.deepEqual((await assess(spec, digest)).verdict, { outcome: "input_failed", violations: [], detail: "input brief/notes.md does not match its digest" });
  objects.delete(setupKey("s-1"));
  assert.deepEqual((await assess(spec, digest)).verdict, {
    outcome: "agent_failed", violations: [], detail: "the attempt ended before its working tree was set up",
  });
  objects.set(setupKey("s-1"), Buffer.from(JSON.stringify({ version: 1, base: "checked_out", inputs: "placed", collected: false, detail: "" })));
  assert.equal((await assess(spec, digest)).verdict.outcome, "artifacts_unavailable");
});

test("A3 an artifact over its limit is left out of the manifest and named by the outcome", async () => {
  const small = parsed({ limits: { max_runtime_sec: 900, max_patch_bytes: 16 } });
  collected("s-1");
  const big = await assess(small.spec, small.digest);
  assert.equal(big.verdict.outcome, "patch_too_large");
  assert.deepEqual(big.manifest.artifacts.map((x) => x.name), ["result.json", "verification/test.log"]);
  const tight = parsed({ limits: { max_runtime_sec: 900, max_artifact_bytes: 16 } });
  const over = await assess(tight.spec, tight.digest);
  assert.equal(over.verdict.outcome, "artifacts_too_large");
  assert.deepEqual(over.manifest.artifacts.map((x) => x.name), ["patch.diff"]);
});

test("A4 a platform kill other than the deadline is the sandbox failing", () => {
  assert.deepEqual(attemptRunOf(ended("killed", "oom")), { status: "failed", kill_reason: "oom", failure_reason: "sandbox_oom" });
  assert.deepEqual(attemptRunOf(ended("killed", "deadline")), { status: "failed", kill_reason: "deadline", failure_reason: "" });
  assert.deepEqual(attemptRunOf(ended("failed", "", "llm_error")), { status: "failed", kill_reason: "", failure_reason: "llm_error" });
  assert.equal(attemptRunOf(running), null);
  assert.equal(attemptRunOf(null), null);
});

// --- the routes -----------------------------------------------------------------------------

async function create(a: FastifyInstance, over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const res = await a.inject({ method: "POST", url: "/v1/code-changes", payload: { code_change: request(over), ...extra } });
  return { status: res.statusCode, body: res.json() as { ok: boolean; error?: string; data?: any } };
}

test("R1 a create starts attempt 1: a bound session, its inputs stored, the change in its config, one message", async () => {
  const a = await app();
  const bad = await create(a, { allowed_paths: ["src/*"] });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "code_change.allowed_paths[0] must be a file or a directory ending in /, not a pattern");
  assert.equal((await create(a, {}, { gpus: 8 })).body.error, "gpus is not supported");

  const r = await create(a, {}, { workspaceId: "ws-a", resource: { gpu: 1 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { digest } = parsed();
  assert.equal(r.body.data.spec_digest, digest);
  assert.equal(r.body.data.attempts.length, 1);
  const at = r.body.data.attempts[0];
  assert.deepEqual([at.attempt, at.session_id, at.run_id, at.state, at.outcome, at.retention], [1, "s-1", "run-s-1", "running", null, null]);
  assert.deepEqual(objects.get("users/u-owner/sessions/s-1/.code-changes/in/brief/notes.md"), NOTES);
  const config = (await pg.query("SELECT config FROM claw_sessions WHERE session_id = 's-1'")).rows[0] as { config: any };
  assert.deepEqual(config.config.repo, { url: REPO });
  assert.equal(config.config.code_change.spec_digest, digest);
  assert.equal(config.config.code_change.attempt, 1);
  assert.equal(config.config.code_change.run_id, "run-s-1", "a later turn of the session is not the attempt's");
  assert.deepEqual(messages, [{
    sessionId: "s-1",
    body: { content: "Change src/range.ts and write result.json.", timeout: 900, workspaceId: "ws-a", resource: { gpu: 1 } },
  }]);
  await a.close();
});

test("R2 a replay starts nothing, and the same id with another spec is refused", async () => {
  const a = await app();
  await create(a);
  const again = await create(a);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.attempts.length, 1);
  assert.equal(sessions, 1);
  const other = await create(a, { brief: "Something else." });
  assert.equal(other.status, 409);
  assert.equal(other.body.error, "change_id_in_use");
  await a.close();
});

test("R3 a run that ends is settled on read; artifacts by manifest name; the hold keeps the session until released, which deletes them", async () => {
  const a = await app();
  await create(a);
  const get = async () => (await a.inject({ method: "GET", url: "/v1/code-changes/change-1" })).json().data;
  runs.set("run-s-1", running);
  assert.equal((await get()).attempts[0].state, "running");
  assert.equal(await sessionHoldsArtifacts("s-1"), true, "an attempt still running has artifacts to come");

  collected("s-1");
  runs.set("run-s-1", ended());
  const at = (await get()).attempts[0];
  assert.equal(at.state, "ended");
  assert.equal(at.outcome, "changed");
  assert.equal(at.retention.state, "held");
  assert.ok(Date.parse(at.retention.hold_until) > Date.now() + 6 * 86400_000);
  // Settled once: what Brain's store holds afterwards does not change the manifest.
  objects.set(out("s-1", "result.json"), Buffer.from("[]"));
  assert.equal((await get()).attempts[0].manifest_digest, at.manifest_digest);
  objects.set(out("s-1", "result.json"), Buffer.from("{\"ok\":true}\n"));

  const patch = await a.inject({ method: "GET", url: "/v1/code-changes/change-1/attempts/1/artifacts/patch.diff" });
  assert.equal(patch.statusCode, 200);
  assert.equal(patch.body, PATCH);
  assert.equal(patch.headers["x-claw-artifact-sha256"], sha(PATCH));
  assert.equal(patch.headers["content-type"], "text/x-diff; charset=utf-8");
  const log = await a.inject({ method: "GET", url: "/v1/code-changes/change-1/attempts/1/artifacts/verification/test.log" });
  assert.equal(log.body, "pass\n");
  const setup = await a.inject({ method: "GET", url: "/v1/code-changes/change-1/attempts/1/artifacts/setup.json" });
  assert.equal(setup.statusCode, 404);
  assert.equal((await a.inject({ method: "GET", url: "/v1/code-changes/change-1/attempts/2/artifacts/patch.diff" })).statusCode, 404);

  assert.equal(await sessionHoldsArtifacts("s-1"), true);
  const release = (digest: string) => a.inject({ method: "POST", url: "/v1/code-changes/change-1/attempts/1/release", payload: { manifest_digest: digest } });
  const wrong = await release(`sha256:${"0".repeat(64)}`);
  assert.equal(wrong.statusCode, 409);
  assert.equal(wrong.json().error, "digest_mismatch");
  deleteFails = true;
  const ok = await release(at.manifest_digest);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().data.retention.state, "released");
  assert.equal(ok.json().data.artifacts_deleted, false, "released even when the store could not delete");
  assert.ok(objects.has(out("s-1", "patch.diff")));
  deleteFails = false;
  const again = await release(at.manifest_digest);
  assert.equal(again.statusCode, 200, "a repeated confirmation is not an error");
  assert.equal(again.json().data.artifacts_deleted, true);
  assert.deepEqual([...objects.keys()].filter((k) => k.includes("/.code-changes/out/")), [], "a release deletes the artifacts");
  assert.ok(objects.has("users/u-owner/sessions/s-1/.code-changes/in/brief/notes.md"), "the inputs stay for a retry");
  const gone = await a.inject({ method: "GET", url: "/v1/code-changes/change-1/attempts/1/artifacts/patch.diff" });
  assert.equal(gone.statusCode, 410);
  assert.equal(gone.json().error, "artifacts_released");
  assert.equal(await sessionHoldsArtifacts("s-1"), false);
  await a.close();
});

test("R3b a hold that ran out is not released, and no longer keeps the session", async () => {
  const a = await app();
  await create(a);
  collected("s-1");
  runs.set("run-s-1", ended());
  const at = (await a.inject({ method: "GET", url: "/v1/code-changes/change-1" })).json().data.attempts[0];
  await pg.query("UPDATE claw_code_change_attempts SET hold_until = NOW() - INTERVAL '1 minute'");
  assert.equal((await a.inject({ method: "GET", url: "/v1/code-changes/change-1" })).json().data.attempts[0].retention.state, "expired");
  const late = await a.inject({ method: "POST", url: "/v1/code-changes/change-1/attempts/1/release", payload: { manifest_digest: at.manifest_digest } });
  assert.equal(late.statusCode, 410);
  assert.equal(late.json().error, "expired");
  assert.equal(await sessionHoldsArtifacts("s-1"), false);
  await a.close();
});

test("R3c archived-session retention does not take a session whose artifacts are held", async () => {
  const r = await PGlite.create();
  await r.exec(`CREATE TABLE claw_sessions (
    session_id TEXT PRIMARY KEY, status TEXT, config JSONB DEFAULT '{}'::jsonb, deleted_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, agent_status TEXT, parent_session_id TEXT)`);
  await r.exec("CREATE TABLE claw_tasks (session_id TEXT, status TEXT)");
  await r.exec("CREATE TABLE claw_pending_messages (session_id TEXT)");
  for (const sql of CODE_CHANGE_SCHEMA_SQL) await r.exec(sql);
  for (const [id, config] of [["s-held", { code_change: {} }], ["s-released", { code_change: {} }], ["s-plain", {}]] as const) {
    await r.query(
      `INSERT INTO claw_sessions (session_id, status, config, archived_at, updated_at)
       VALUES ($1, 'archived', $2::jsonb, NOW() - INTERVAL '30 days', NOW() - INTERVAL '30 days')`,
      [id, JSON.stringify(config)],
    );
  }
  await r.exec(`INSERT INTO claw_code_change_attempts (owner_user_id, change_id, attempt, session_id, run_id, outcome, retention_state, hold_until)
    VALUES ('u', 'c', 1, 's-held', 'run-1', 'changed', 'held', NOW() + INTERVAL '1 day'),
           ('u', 'c', 2, 's-released', 'run-2', 'changed', 'released', NOW() + INTERVAL '1 day')`);
  const eligible = async (codeChanges: boolean) => (await r.query<{ session_id: string }>(
    `SELECT s.session_id FROM claw_sessions s WHERE ${retentionPredicate(1, false, codeChanges)} ORDER BY s.session_id`, [7],
  )).rows.map((x) => x.session_id);
  assert.deepEqual(await eligible(true), ["s-plain", "s-released"]);
  assert.deepEqual(await eligible(false), ["s-held", "s-plain", "s-released"], "without the table the predicate is as before");
  await r.close();
});

/** Two changes, each with one ended attempt held: change-1 in session s-1, change-2 in s-2. */
async function twoHeld(a: FastifyInstance) {
  await create(a);
  await create(a, { change_id: "change-2" });
  for (const sid of ["s-1", "s-2"]) { collected(sid); runs.set(`run-${sid}`, ended()); }
  const view = async (id: string) => (await a.inject({ method: "GET", url: `/v1/code-changes/${id}` })).json().data.attempts[0];
  return { view, first: await view("change-1"), second: await view("change-2") };
}
const outKeys = (sid: string) => [...objects.keys()].filter((k) => k.startsWith(`users/u-owner/sessions/${sid}/.code-changes/out/`));
const inKey = (sid: string) => `users/u-owner/sessions/${sid}/.code-changes/in/brief/notes.md`;

test("E1 the expiry sweep deletes the artifacts of a hold that ran out, keeps its inputs, and leaves a live hold", async () => {
  const a = await app();
  const { view } = await twoHeld(a);
  assert.deepEqual(await sweepExpiredHolds(deps), { found: 0, expired: 0, failed: 0 }, "nothing has run out yet");
  await pg.query("UPDATE claw_code_change_attempts SET hold_until = NOW() - INTERVAL '1 minute' WHERE change_id = 'change-1'");
  assert.equal((await view("change-1")).retention.state, "expired");
  const gone = await a.inject({ method: "GET", url: "/v1/code-changes/change-1/attempts/1/artifacts/patch.diff" });
  assert.equal(gone.statusCode, 410);
  assert.equal(gone.json().error, "artifacts_expired");

  assert.deepEqual(await sweepExpiredHolds(deps), { found: 1, expired: 1, failed: 0 });
  assert.deepEqual(outKeys("s-1"), []);
  assert.ok(objects.has(inKey("s-1")), "the inputs stay with the session");
  assert.equal(outKeys("s-2").length, 3, "a hold that has not run out is not touched");
  const expired = await view("change-1");
  assert.equal(expired.retention.state, "expired");
  assert.equal((await pg.query<{ retention_state: string }>(
    "SELECT retention_state FROM claw_code_change_attempts WHERE change_id = 'change-1'")).rows[0]!.retention_state, "expired");
  assert.equal((await view("change-2")).retention.state, "held");
  assert.equal(await sessionHoldsArtifacts("s-1"), false);
  const late = await a.inject({ method: "POST", url: "/v1/code-changes/change-1/attempts/1/release", payload: { manifest_digest: expired.manifest_digest } });
  assert.equal(late.statusCode, 410);

  assert.deepEqual(await sweepExpiredHolds(deps), { found: 0, expired: 0, failed: 0 }, "a second pass changes nothing");
  await a.close();
});

test("E2 a hold released before it ran out is not the sweep's", async () => {
  const a = await app();
  const { first } = await twoHeld(a);
  const ok = await a.inject({ method: "POST", url: "/v1/code-changes/change-1/attempts/1/release", payload: { manifest_digest: first.manifest_digest } });
  assert.equal(ok.statusCode, 200);
  await pg.query("UPDATE claw_code_change_attempts SET hold_until = NOW() - INTERVAL '1 minute'");
  assert.deepEqual(await sweepExpiredHolds(deps), { found: 1, expired: 1, failed: 0 }, "only change-2, whose hold was never released");
  const states = (await pg.query<{ change_id: string; retention_state: string }>(
    "SELECT change_id, retention_state FROM claw_code_change_attempts ORDER BY change_id")).rows;
  assert.deepEqual(states.map((r) => [r.change_id, r.retention_state]), [["change-1", "released"], ["change-2", "expired"]]);
  await a.close();
});

test("E3 a deletion that fails leaves the hold for the next pass, which deletes it", async () => {
  const a = await app();
  await twoHeld(a);
  await pg.query("UPDATE claw_code_change_attempts SET hold_until = NOW() - INTERVAL '1 minute' WHERE change_id = 'change-1'");
  deleteFails = true;
  assert.deepEqual(await sweepExpiredHolds(deps), { found: 1, expired: 0, failed: 1 });
  assert.equal(outKeys("s-1").length, 3);
  assert.equal((await pg.query<{ retention_state: string }>(
    "SELECT retention_state FROM claw_code_change_attempts WHERE change_id = 'change-1'")).rows[0]!.retention_state, "held");
  deleteFails = false;
  assert.deepEqual(await sweepExpiredHolds(deps), { found: 1, expired: 1, failed: 0 });
  assert.deepEqual(outKeys("s-1"), []);
  await a.close();
});

test("E4 two passes at once, as on two replicas without the lock, delete the same artifacts and expire the hold once", async () => {
  const a = await app();
  await twoHeld(a);
  await pg.query("UPDATE claw_code_change_attempts SET hold_until = NOW() - INTERVAL '1 minute'");
  const [x, y] = await Promise.all([sweepExpiredHolds(deps), sweepExpiredHolds(deps)]);
  assert.equal(x.expired + y.expired, 2);
  assert.equal(x.failed + y.failed, 0);
  assert.deepEqual([...outKeys("s-1"), ...outKeys("s-2")], []);
  await a.close();
});

test("R4 retry: the same spec only, one at a time, with the inputs carried over, up to max_attempts", async () => {
  const a = await app();
  const { digest } = parsed();
  await create(a);
  runs.set("run-s-1", running);
  const retry = (d: string) => a.inject({ method: "POST", url: "/v1/code-changes/change-1/retry", payload: { spec_digest: d } });
  assert.equal((await retry(`sha256:${"1".repeat(64)}`)).json().error, "spec_changed");
  assert.equal((await retry(digest)).json().error, "attempt_running");

  runs.set("run-s-1", ended("failed", "", "llm_error"));
  const second = await retry(digest);
  assert.equal(second.statusCode, 200, second.body);
  const attempts = second.json().data.attempts;
  assert.deepEqual(attempts.map((x: any) => [x.attempt, x.outcome, x.session_id]), [[1, "agent_failed", "s-1"], [2, null, "s-2"]]);
  assert.deepEqual(objects.get("users/u-owner/sessions/s-2/.code-changes/in/brief/notes.md"), NOTES);
  const config = (await pg.query("SELECT config FROM claw_sessions WHERE session_id = 's-2'")).rows[0] as { config: any };
  assert.equal(config.config.code_change.attempt, 2);

  runs.set("run-s-2", ended("cancelled", "user"));
  const third = await retry(digest);
  assert.equal(third.statusCode, 409);
  assert.equal(third.json().error, "attempts_exhausted");
  await a.close();
});

test("R5 cancel stops the running attempt's run, and is a no-op with none running", async () => {
  const a = await app();
  await create(a);
  runs.set("run-s-1", running);
  const first = await a.inject({ method: "POST", url: "/v1/code-changes/change-1/cancel" });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().data.cancelled, true);
  assert.deepEqual(cancels, ["run-s-1"]);
  runs.set("run-s-1", ended("cancelled", "user"));
  const second = await a.inject({ method: "POST", url: "/v1/code-changes/change-1/cancel" });
  assert.equal(second.json().data.cancelled, false);
  assert.equal(second.json().data.attempts[0].outcome, "cancelled");
  assert.deepEqual(cancels, ["run-s-1"]);
  await a.close();
});

test("R6 a run that could not start is taken back, attempt and session, and can be asked for again", async () => {
  const a = await app();
  messageAnswer = { status: 429, body: { ok: false, error: "admission_rejected" } };
  const refused = await create(a);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error, "run_not_started");
  assert.deepEqual(deletes, ["s-1"]);
  assert.equal((await pg.query("SELECT 1 FROM claw_code_change_attempts")).rows.length, 0);
  messageAnswer = null;
  const again = await create(a);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.attempts[0].session_id, "s-2");
  await a.close();
});

test("R7 another user's change is not found", async () => {
  const a = await app();
  await create(a);
  caller = OTHER;
  for (const [method, url] of [
    ["GET", "/v1/code-changes/change-1"],
    ["POST", "/v1/code-changes/change-1/cancel"],
    ["GET", "/v1/code-changes/change-1/attempts/1/artifacts/patch.diff"],
  ] as const) {
    const res = await a.inject({ method, url });
    assert.equal(res.statusCode, 404, url);
    assert.equal(res.json().error, "code_change_not_found");
  }
  await a.close();
});

test("R8 a start left part way is taken back: given the run its session opened, or deleted with its session", async () => {
  const a = await app();
  await create(a);
  const abandon = (age: string) => pg.query(
    `UPDATE claw_code_change_attempts SET run_id = NULL, created_at = NOW() - INTERVAL '${age}'`);
  await abandon("1 minute");
  const starting = await a.inject({ method: "POST", url: "/v1/code-changes/change-1/cancel" });
  assert.equal(starting.statusCode, 409, "a start still within its time is left to it");
  assert.equal(starting.json().error, "attempt_starting");
  assert.equal(await sessionHoldsArtifacts("s-1"), false, "an attempt with no run holds no session");

  await abandon("20 minutes");
  runs.set("run-s-1", running);
  const found = await create(a);
  assert.equal(found.status, 200);
  assert.equal(found.body.data.attempts[0].run_id, "run-s-1", "the run its session opened is the attempt's");
  assert.equal(found.body.data.attempts[0].state, "running");
  assert.equal(sessions, 1);
  assert.deepEqual(deletes, []);

  await abandon("20 minutes");
  runs.clear();
  const cancelled = await a.inject({ method: "POST", url: "/v1/code-changes/change-1/cancel" });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().data.cancelled, false);
  assert.deepEqual(cancelled.json().data.attempts, []);
  assert.deepEqual(deletes, ["s-1"]);
  const again = await create(a);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.attempts[0].session_id, "s-2");
  assert.equal(again.body.data.attempts[0].run_id, "run-s-2");
  await a.close();
});

test("E5 the sweep settles an ended attempt nobody read, so its hold starts; a running one is left", async () => {
  const a = await app();
  await create(a);
  await create(a, { change_id: "change-2" });
  collected("s-1");
  const views = new Map<string, unknown>([["run-s-1", { run_id: "run-s-1", ...ended() }], ["run-s-2", { run_id: "run-s-2", ...running }]]);
  const readRuns = async (ids: string[]) => ids.filter((id) => views.has(id)).map((id) => views.get(id) as { run_id: string });
  assert.equal(await settleUnreadAttempts(deps, undefined, readRuns), 1);
  const rows = (await pg.query<{ change_id: string; outcome: string | null; retention_state: string | null }>(
    "SELECT change_id, outcome, retention_state FROM claw_code_change_attempts ORDER BY change_id")).rows;
  assert.deepEqual(rows, [
    { change_id: "change-1", outcome: "changed", retention_state: "held" },
    { change_id: "change-2", outcome: null, retention_state: null },
  ]);
  assert.equal(await settleUnreadAttempts(deps, undefined, readRuns), 0, "a settled attempt is not settled again");
  await a.close();
});

test("R9 a start whose run was not recorded and whose session could not be deleted keeps the attempt, and its run is found", async () => {
  const a = await app();
  const query = db.query;
  db.query = (async (sql: string, params: unknown[] = []) => {
    if (/UPDATE claw_code_change_attempts SET run_id/.test(sql)) throw new Error("connection lost");
    return query(sql, params);
  }) as typeof db.query;
  sessionDeleteStatus = 503;
  const lost = await create(a);
  db.query = query;
  sessionDeleteStatus = 200;
  assert.equal(lost.status, 503);
  assert.equal(lost.body.error, "attempt_start_unconfirmed");
  assert.deepEqual((await pg.query("SELECT attempt, session_id, run_id FROM claw_code_change_attempts")).rows,
    [{ attempt: 1, session_id: "s-1", run_id: null }], "the attempt keeps the session its run may be in");
  const replay = await create(a);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.attempts[0].state, "starting", "a replay starts nothing while the start may still hold a run");
  assert.equal(sessions, 1);

  await pg.query("UPDATE claw_code_change_attempts SET created_at = NOW() - INTERVAL '20 minutes'");
  runs.set("run-s-1", running);
  const found = await create(a);
  assert.equal(found.body.data.attempts[0].run_id, "run-s-1");
  assert.equal(sessions, 1);
  await a.close();
});

test("D1 the DDL runs twice", async () => {
  for (const sql of CODE_CHANGE_SCHEMA_SQL) await pg.exec(sql);
});
