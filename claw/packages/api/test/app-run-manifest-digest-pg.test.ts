// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `app.manifest_digest` of an app run, against a real Postgres whose schema `initDb` built: the digest stored at admission is
 * `digestOf` the manifest stored on the run's row (overrides applied, the run's image as `container.image`, a secret as the
 * run's placeholder), both read routes answer it, it changes with an override or the image and not without one, and a row admitted before the column reads the digest of its
 * stored manifest. Skipped, and printed as skipped, without DATABASE_URL; a skip is not a pass.
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { APP_MANIFEST_SCHEMA, digestOf, validateAppManifest } from "@claw/protocol";
import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const skip = postgresSkipReason();
const OWNER = { userId: "u1", userName: "u1", roles: ["default"], platformKey: "pk-u1", virtualKey: "vk-u1" };
const TOKEN = "kbt_Zk3Qp9Lw7Xv2Nb5Hd8Ts1Ay4Ge6Rj0Uc";
const MANIFEST = {
  schema: APP_MANIFEST_SCHEMA,
  name: "example-app",
  version: "1.0.0",
  container: { image: "registry.example.invalid/app:1" },
  state_dir: "${USER_DATA_PATH}/.claw-apps/${run_id}",
  command: ["sh", "-c", "exec app run"],
  env: { KEEP: "1" },
  env_map: { run_id: "APP_RUN_ID" },
};
const DECL = { env: { NOTE: { pattern: "^[a-z0-9-]+$" }, STORE_TOKEN: { secret: true, maxLength: 64 } } };
const RES = { gpus: 0, workspace: "ws-ok", cpu: 2, memory_gi: 4 };

type Json = Record<string, any>;

describe("app.manifest_digest of an app run", { skip }, () => {
  let h: AdmissionCluster;
  let app: FastifyInstance;
  let pluginId = 0;
  let sessions = 0;
  const q = (text: string, params: unknown[] = []) => h.app.db.db.query(text, params);

  before(async () => {
    assert.deepEqual(validateAppManifest(MANIFEST), [], "the fixture manifest must be valid");
    h = await startAdmissionCluster({ APP_RUNS_ENABLED: "true" });
    const ports = (await import("../src/tasks/app-run.js")).appRunPorts as any;
    ports.enabled = () => true;
    ports.workspaceAccess = async (_a: unknown, ws: string) => (ws === "ws-ok" ? "ok" : "forbidden");
    ports.grant = { issue: async () => undefined };
    pluginId = Number(((await q(
      `INSERT INTO plugins (name, version, resource, overridable, owner_user_id, is_public)
       VALUES ('digest', '1', $1::jsonb, $2::jsonb, 'u1', true) RETURNING id`,
      [JSON.stringify({ app: { manifest: MANIFEST } }), JSON.stringify(DECL)],
    )).rows[0] as { id: string }).id);
    app = Fastify();
    app.addHook("preHandler", async (req) => { (req as any).user = OWNER; });
    const tasks = await import("../src/routes/tasks.js");
    await tasks.registerTaskCreateRoute(app);
    await tasks.registerTaskReadRoutes(app);
    await (await import("../src/runs/routes.js")).registerRunRoutes(app);
    await app.ready();
  });
  after(async () => { await app?.close(); await h?.stop(); });
  beforeEach(async () => {
    await q("DELETE FROM claw_app_runs");
    await q("DELETE FROM claw_tasks");
  });

  const admit = async (env: Record<string, string>, resources: Record<string, unknown> = {}): Promise<{ taskId: string; sessionId: string }> => {
    const sessionId = `s-digest-${++sessions}`;
    await q("INSERT INTO claw_sessions (session_id, name, user_id, mode) VALUES ($1, 't', 'u1', 'claw')", [sessionId]);
    const res = await app.inject({
      method: "POST", url: `/v1/sessions/${sessionId}/tasks`,
      payload: { mode: "app", plugin_id: pluginId, input: { x: 1 }, resources: { ...RES, ...resources }, overrides: { env } },
    });
    assert.equal(res.statusCode, 200, res.body);
    return { taskId: res.json().task_id as string, sessionId };
  };
  const stored = async (taskId: string) =>
    (await q("SELECT manifest, manifest_digest FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as { manifest: Json; manifest_digest: string | null };
  /** The digest both read routes answer, which must agree. */
  const readDigest = async ({ taskId, sessionId }: { taskId: string; sessionId: string }): Promise<string | null> => {
    const task = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}` });
    assert.equal(task.statusCode, 200, task.body);
    const runs = await app.inject({ method: "GET", url: `/v1/runs?session_ids=${sessionId}` });
    assert.equal(runs.statusCode, 200, runs.body);
    const run = (runs.json().runs as Json[]).find((r) => r.run_id === taskId);
    assert.ok(run, "the run is in its session's runs");
    assert.equal(task.json().item.app.manifest_digest, run!.app.manifest_digest, "GET /v1/tasks/:id and GET /v1/runs say the same");
    return run!.app.manifest_digest as string | null;
  };

  test("stored at admission as digestOf the stored manifest, and answered by both read routes", async () => {
    const run = await admit({ NOTE: "first" });
    const row = await stored(run.taskId);
    assert.equal(row.manifest.env.NOTE, "first", "the stored manifest has the override applied");
    assert.match(row.manifest_digest ?? "", /^sha256:[0-9a-f]{64}$/);
    assert.equal(row.manifest_digest, digestOf(row.manifest));
    // Not only the row against itself: the plugin's manifest with the override applied, as a consumer would build it.
    assert.equal(row.manifest_digest, digestOf({ ...MANIFEST, env: { ...MANIFEST.env, NOTE: "first" } }));
    assert.notEqual(row.manifest_digest, digestOf(MANIFEST), "the digest is of the effective manifest, not the plugin's");
    assert.equal(await readDigest(run), row.manifest_digest);
  });

  test("changes when an override changes, and not when it does not", async () => {
    const a = await admit({ NOTE: "first" });
    const b = await admit({ NOTE: "second" });
    const c = await admit({ NOTE: "first" });
    const [da, db, dc] = [await readDigest(a), await readDigest(b), await readDigest(c)];
    assert.notEqual(da, db);
    assert.equal(da, dc);
    assert.equal(db, digestOf((await stored(b.taskId)).manifest));
  });

  test("covers the image the run runs: two runs that differ only in resources.image have different digests", async () => {
    const plain = await admit({ NOTE: "first" });
    const other = await admit({ NOTE: "first" }, { image: "registry.example.invalid/other:2" });
    const row = await stored(other.taskId);
    assert.equal(row.manifest.container.image, "registry.example.invalid/other:2");
    assert.equal(row.manifest_digest, digestOf({ ...MANIFEST, container: { image: "registry.example.invalid/other:2" }, env: { ...MANIFEST.env, NOTE: "first" } }));
    assert.notEqual(await readDigest(other), await readDigest(plain));
    const same = await admit({ NOTE: "first" }, { image: MANIFEST.container.image });
    assert.equal(await readDigest(same), await readDigest(plain), "the manifest's own image given again is the same run");
  });

  test("a secret override is digested as the run's placeholder, never as its value", async () => {
    const run = await admit({ NOTE: "first", STORE_TOKEN: TOKEN });
    const row = await stored(run.taskId);
    assert.equal(row.manifest.env.STORE_TOKEN, `[sealed override secret of ${run.taskId}]`);
    assert.equal(row.manifest_digest, digestOf(row.manifest));
    assert.equal(row.manifest_digest, digestOf({ ...MANIFEST, env: { ...MANIFEST.env, NOTE: "first", STORE_TOKEN: `[sealed override secret of ${run.taskId}]` } }));
    const clear = { ...row.manifest, env: { ...row.manifest.env, STORE_TOKEN: TOKEN } };
    assert.notEqual(row.manifest_digest, digestOf(clear));
    assert.equal(await readDigest(run), row.manifest_digest);
  });

  test("a run admitted before the column reads the digest of its stored manifest, with or without the column", async () => {
    const run = await admit({ NOTE: "first" });
    const want = (await stored(run.taskId)).manifest_digest;
    await q("UPDATE claw_app_runs SET manifest_digest = NULL WHERE task_id = $1", [run.taskId]);
    assert.equal(await readDigest(run), want);
    await q("ALTER TABLE claw_app_runs DROP COLUMN manifest_digest");
    try {
      assert.equal(await readDigest(run), want);
    } finally {
      await q("ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS manifest_digest TEXT");
    }
  });
});
