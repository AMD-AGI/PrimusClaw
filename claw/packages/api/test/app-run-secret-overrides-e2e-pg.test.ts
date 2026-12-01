// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A secret env override, end to end: a run created through the API's task route
 * with the value, driven by Brain's real AppRunner and HTTP store through the
 * API's internal routes, against a real Postgres (skipped without DATABASE_URL,
 * and a skip is not a pass). The application is a real `sh` that writes what it
 * was given to its state directory and writes the value into its own `exit.json`
 * as a careless application would.
 *
 * What it shows, on the path production takes:
 *   - the application is started with the value, from the sealed column, through the
 *     internal secrets route and Brain's store (and started again after a restart, still with it);
 *   - the value is in no table, no task or run read and no stored `last_exit`, although the
 *     application wrote it into `exit.json` and the file is there;
 *   - the sealed column is gone once the run has ended.
 * The API's and the runner's own cases are in app-run-secret-overrides-pg.test.ts and
 * brain/test/app-run-override-secrets.test.ts.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, describe } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { APP_MANIFEST_SCHEMA } from "@claw/protocol";
import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const skip = postgresSkipReason();
const INTERNAL = "internal-test-token-9be41d07c3";
const EPOCH = 3;
const WORKSPACE = "ws-secret-e2e";
const OWNER_KEY = "pk-owner-secret-e2e";
const TOKEN = "kbt_Zk3Qp9Lw7Xv2Nb5Hd8Ts1Ay4Ge6Rj0Uc";
const STORE = "https://store.example.invalid/api";
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** The application: waits for `go`, records its environment per start, and writes an exit that holds the value. */
const APP = [
  "trap '' TERM",
  'while [ ! -f "$APP_STATE_DIR/go" ]; do [ -d "$APP_STATE_DIR" ] || exit 0; sleep 0.1; done',
  'n=$(cat "$APP_STATE_DIR/gen" 2>/dev/null || echo 0); n=$((n+1)); printf %s "$n" > "$APP_STATE_DIR/gen"',
  'printf %s "$KB_STORE_TOKEN" > "$APP_STATE_DIR/token.$n"',
  'printf %s "$KB_STORE_URL" > "$APP_STATE_DIR/url.$n"',
  'if [ "$n" -lt 2 ]; then',
  '  printf \'{"final":false,"returncode":2,"error":"store rejected %s"}\' "$KB_STORE_TOKEN" > "$APP_STATE_DIR/exit.json"',
  "else",
  '  printf \'{"final":true,"returncode":3,"stop_reason":"gave up holding %s","error":"store rejected %s"}\' "$KB_STORE_TOKEN" "$KB_STORE_TOKEN" > "$APP_STATE_DIR/exit.json"',
  "fi",
  "exit 0",
].join("\n");

const MANIFEST = {
  schema: APP_MANIFEST_SCHEMA,
  name: "example-app",
  version: "1.0.0",
  container: {},
  state_dir: "${USER_DATA_PATH}/.claw-apps/${run_id}",
  command: ["sh", "-c", APP],
  env_map: { state_dir: "APP_STATE_DIR" },
  restart: { max_restarts: 2, backoff_sec: [1] },
  stop_grace_sec: 1,
};
const DECL = {
  env: {
    SOURCE_SHA: { pattern: "^[0-9a-f]{40}$" },
    KB_STORE_URL: { pattern: "^https://[a-z0-9.-]+/[a-z0-9/-]*$" },
    KB_STORE_TOKEN: { secret: true, pattern: "^[A-Za-z0-9_-]+$" },
  },
};

/** `sh -c command` with `env` and PATH only: the sandbox's environment. */
function sh(command: string, cwd: string, env: Record<string, string>) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
    execFile("sh", ["-c", command], { cwd, env: { PATH: process.env.PATH ?? "", ...env }, timeout: 20_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

describe("a secret env override through the API and Brain's runner", { skip }, () => {
  let h: AdmissionCluster;
  let app: FastifyInstance;
  let base = "";
  const dirs: string[] = [];
  const q = (text: string, params: unknown[] = []) => h.app.db.db.query(text, params);
  let brain: {
    AppRunner: typeof import("../../brain/src/apps/app-runner.js")["AppRunner"];
    httpAppRunStore: typeof import("../../brain/src/apps/app-run-store.js")["httpAppRunStore"];
  };

  before(async () => {
    process.env.CLAW_DEPLOY_MODE = "safe";
    process.env.AUTH_INTERNAL_TOKEN = INTERNAL;
    h = await startAdmissionCluster({ APP_RUNS_ENABLED: "true" });
    const ports = (await import("../src/tasks/app-run.js")).appRunPorts as any;
    ports.workspaceAccess = async () => "ok";
    ports.grant = { issue: async () => undefined };
    app = Fastify();
    app.addHook("preHandler", async (req) => {
      if (req.url.startsWith("/v1/internal/")) return;
      (req as any).user = { userId: "u1", userName: "u1", roles: ["default"], platformKey: OWNER_KEY, virtualKey: "vk" };
    });
    const tasks = await import("../src/routes/tasks.js");
    await tasks.registerTaskCreateRoute(app);
    await tasks.registerTaskReadRoutes(app);
    await (await import("../src/routes/internal-apps.js")).registerInternalAppRoutes(app);
    await (await import("../src/runs/routes.js")).registerRunRoutes(app);
    base = await app.listen({ host: "127.0.0.1", port: 0 });
    await q("INSERT INTO claw_sessions (session_id, name, user_id, mode) VALUES ('s-secret-e2e', 't', 'u1', 'claw')");
    brain = {
      AppRunner: (await import("../../brain/src/apps/app-runner.js")).AppRunner,
      httpAppRunStore: (await import("../../brain/src/apps/app-run-store.js")).httpAppRunStore,
    };
  });
  after(async () => {
    await app?.close();
    await h?.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  async function tablesHolding(needle: string): Promise<string[]> {
    const tables = (await q("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1"))
      .rows.map((r: { table_name: string }) => r.table_name);
    const found: string[] = [];
    for (const t of tables) {
      const r = await q(`SELECT COUNT(*)::int AS n FROM "${t}" x WHERE x::text LIKE '%' || $1 || '%'`, [needle]);
      if (Number((r.rows[0] as { n: number }).n) > 0) found.push(t);
    }
    return found;
  }

  test("the application gets the value at every start, and the value stays out of everything the platform stores or shows", async () => {
    const plugin = Number(((await q(
      `INSERT INTO plugins (name, version, resource, overridable, owner_user_id, is_public)
       VALUES ('p-secret-e2e', '1', $1::jsonb, $2::jsonb, 'u1', true) RETURNING id`,
      [JSON.stringify({ app: { manifest: MANIFEST } }), JSON.stringify(DECL)],
    )).rows[0] as { id: string }).id);
    const created = await app.inject({
      method: "POST", url: "/v1/sessions/s-secret-e2e/tasks",
      payload: {
        mode: "app", plugin_id: plugin, input: { note: "x" },
        resources: { image: "registry.example.invalid/app:1", gpus: 0, workspace: WORKSPACE, cpu: 4, memory_gi: 16 },
        overrides: { env: { KB_STORE_URL: STORE, KB_STORE_TOKEN: TOKEN, SOURCE_SHA: SHA } },
      },
    });
    assert.equal(created.statusCode, 200, created.body);
    const taskId = created.json().task_id as string;
    // What a claim leaves on the row, and what the task reads once a Brain accepted it.
    await q(
      `UPDATE claw_tasks SET lease_owner = 'brain-A', lease_expires_at = NOW() + interval '1 hour', claim_count = $2,
              status = 'running', started_at = NOW() WHERE task_id = $1`,
      [taskId, EPOCH],
    );
    assert.ok((await q("SELECT override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0].override_secrets_enc, "sealed at creation");

    // Brain's store and runner as `createAppRunner` wires them, over HTTP to the internal routes; the sandbox is a real shell.
    const store = brain.httpAppRunStore({
      baseUrl: () => base,
      headers: (hasBody) => ({ authorization: `Bearer ${INTERNAL}`, ...(hasBody ? { "content-type": "application/json" } : {}) }),
      brainId: "brain-A",
      claimCount: EPOCH,
    });
    const udp = mkdtempSync(join(tmpdir(), "claw-secret-e2e-"));
    dirs.push(udp);
    writeFileSync(join(udp, "placeholder"), "");
    const inst = { provider: "safe-workload", id: "wl-e2e", sandboxName: "wl-e2e", namespace: WORKSPACE, handsBaseUrl: "", platformKey: OWNER_KEY } as never;
    const sandbox = {
      ensure: async (run: { runId: string }) => {
        await store.patch(run.runId, { sandbox_workload_id: "wl-e2e" });
        return { instance: inst, workloadId: "wl-e2e", created: true };
      },
      reader: async () => { throw new Error("no reader sandbox in this test"); },
      instance: () => inst,
      status: async () => ({ running: true, healthy: true, state: "running" }),
      exec: async (_i: unknown, command: string, _t: string, opts?: { env?: Record<string, string> }) =>
        sh(command, udp, { USER_DATA_PATH: udp, ...(opts?.env ?? {}) }),
      stop: async () => undefined,
      liveIds: async () => ["wl-e2e"],
      nodeName: async () => "node-a1",
    };
    const runner = new brain.AppRunner(taskId, OWNER_KEY, { store, sandbox: sandbox as never, tickMs: 100, claimCount: EPOCH });
    const done = runner.run(AbortSignal.timeout(60_000));
    // The state directory is made by the runner; `go` is dropped there once it exists.
    const go = setInterval(async () => {
      const dir = ((await q("SELECT state_dir FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as { state_dir: string | null })?.state_dir;
      if (dir) { try { writeFileSync(join(dir, "go"), ""); } catch { /* not made yet */ } }
    }, 50);
    const result = await done.finally(() => clearInterval(go));
    assert.equal(result.kind, "ended");

    // The application was given the value at the first start and again at the restart; the plain override came too.
    const dir = ((await q("SELECT state_dir FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as { state_dir: string }).state_dir;
    assert.equal(readFileSync(join(dir, "gen"), "utf8"), "2", "the application was started twice");
    for (const n of [1, 2]) {
      assert.equal(readFileSync(join(dir, `token.${n}`), "utf8"), TOKEN, `start ${n} got the value`);
      assert.equal(readFileSync(join(dir, `url.${n}`), "utf8"), STORE, `start ${n} got the plain override`);
    }
    // The application did write the value into its exit record; the platform did not keep it.
    assert.ok(readFileSync(join(dir, "exit.json"), "utf8").includes(TOKEN), "the fixture application leaks the value, or this proves nothing");
    const row = (await q("SELECT last_exit, override_secrets_enc, manifest FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as any;
    assert.equal(row.last_exit.final, true);
    assert.match(row.last_exit.error, /store rejected \[redacted\]/);
    assert.match(row.last_exit.stop_reason, /gave up holding \[redacted\]/);
    assert.equal(row.manifest.env.KB_STORE_TOKEN, `[sealed override secret of ${taskId}]`);
    assert.equal(row.override_secrets_enc, null, "the sealed values are dropped when the run ends");
    assert.deepEqual(await tablesHolding(TOKEN), [], "a table holds the value");
    assert.deepEqual(await tablesHolding(TOKEN.slice(4, 24)), [], "a table holds a part of the value");

    const read = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}` });
    assert.equal(read.statusCode, 200, read.body);
    assert.ok(!read.body.includes(TOKEN), "the task read carries the value");
    assert.ok(JSON.stringify(read.json().item.app).includes("[redacted]"), "the outcome shows where the value was, and not the value");
    const runs = await app.inject({ method: "GET", url: "/v1/runs?session_ids=s-secret-e2e" });
    assert.equal(runs.statusCode, 200, runs.body);
    assert.ok(!runs.body.includes(TOKEN), "the runs read carries the value");
    const internalRow = await app.inject({ method: "GET", url: `/v1/internal/app-runs/${taskId}`, headers: { authorization: `Bearer ${INTERNAL}` } });
    assert.equal(internalRow.statusCode, 200, internalRow.body);
    assert.ok(!internalRow.body.includes(TOKEN), "the internal run route carries the value");
  });
});
