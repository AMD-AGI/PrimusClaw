// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A secret env override of an app run, against a real Postgres whose schema
 * `initDb` built: the value is sealed with the run and is in no table, no route's
 * answer and no stored hash in the clear.
 *
 * The run is created through the task route production uses, the rows are read
 * from the database, and the routes a caller or a Brain reads are called as they
 * are. Every refusal is paired with the same request admitted, so a path that
 * refuses everything cannot pass. Skipped, and printed as skipped, without
 * DATABASE_URL; a skip is not a pass.
 *
 * Coverage:
 *   S1 the value is in no column of any table (a whole-database sweep), nor in the task read, the internal run read or the answers
 *      to the request; the stored manifest and the task's audit hold the placeholder; the plain variables stay as given
 *   S2 `override_secrets_enc` holds the secret variables only, sealed to the run and the field
 *   S3 the internal secrets read opens them (and is null for a run that has none)
 *   S4 a credential-named variable the plugin does not declare secret is refused with a 400 that does not echo the value
 *   S5 a secret that fails its rule or is too short is a 400 that does not echo it
 *   S6 live-style overrides still pass and are stored as they were
 *   I1 an Idempotency-Key replay of a request with a secret is the same run; another secret value is `idempotency_key_reused`;
 *      the stored hash is the keyed one
 *   E1 the run's end drops the sealed values; a patch that is not the end keeps them
 *   E2 the last_exit the API stores is scrubbed of them
 *   E3 deleting the run's rows leaves no copy
 *   D2 a secret value given again in the input, the resources, an ordinary variable, the plugin's own manifest or the Idempotency-Key is refused (400 secret_override_repeated), and not echoed
 *   R1 a plugin that makes a variable secret between the check and the hold gets the request refused (409 plugin_changed), nothing stored;
 *      one that makes it ordinary is still admitted and sealed
 *   R3 a plugin whose manifest holds a value for a variable it declares secret is refused at launch, with or without the override
 *   R2 the text of the check's marker in a plugin manifest or in a launch's own value is ordinary data: only a run's own placeholder is a secret's
 *   I3 an Idempotency-Key replay is answered when the declaration changed since the run was made, in either direction
 *   G1 a run with sealed override secrets is served only to a Brain that names the `override-secrets` feature; any other run is served to all
 *   M1 a database that predates the column gets it at the next start, and a run written before it reads as having none
 *   M3 a database that lacks the override column, the sandbox columns or both lets a run end, keeping what it has of the two
 *   M2 a database that still lacks it (the ALTER failed with app runs off, which the schema guard only warns about) serves an existing
 *      run's secrets and lets it move to its end
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { APP_MANIFEST_SCHEMA, validateAppManifest } from "@claw/protocol";
import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const skip = postgresSkipReason();
const INTERNAL = "internal-test-token-77aa31c0d2";
const TOKEN = "kbt_Zk3Qp9Lw7Xv2Nb5Hd8Ts1Ay4Ge6Rj0Uc";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const STORE = "https://store.example.invalid/api";
const OWNER = { userId: "u1", userName: "u1", roles: ["default"], platformKey: "pk-u1", virtualKey: "vk-u1" };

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
const GOOD_RES = { gpus: 0, workspace: "ws-ok", cpu: 2, memory_gi: 4 };

const DECL = {
  env: {
    SOURCE_SHA: { pattern: "^[0-9a-f]{40}$" },
    KB_STORE_URL: { pattern: "^https://[a-z0-9.-]+/[a-z0-9/-]*$" },
    KB_STORE_TOKEN: { secret: true, maxLength: 64 },
  },
};
/** The variables a plugin that already ran on the platform declares: none of them is a credential. */
const LIVE_DECL = {
  env: {
    CLAUDE_MODEL: { pattern: "^[A-Za-z0-9._:/-]+$" },
    HYPERLOOM_SOURCE_SHA: { pattern: "^[0-9a-f]{40}$" },
    HYPERLOOM_ACTIVE_IMAGE_REF: { pattern: "^[a-z0-9][a-z0-9._/:@-]{0,254}$" },
    HYPERLOOM_ACTIVE_IMAGE_DIGEST: { pattern: "^sha256:[0-9a-f]{64}$" },
  },
};
/** A variable that is not named like a credential, declared ordinary and then secret, for the cases where the declaration changes under a request. */
const ACCESS_ORDINARY = { env: { STORE_ACCESS: { pattern: "^[A-Za-z0-9_-]+$" } } };
const ACCESS_SECRET = { env: { STORE_ACCESS: { secret: true, maxLength: 64 } } };
/** A plugin written before `secret` existed that declares a credential-named variable as an ordinary one. */
const UNFLAGGED_DECL = {
  env: {
    SERVICE_TOKEN: {},
    // Names a credential is written under with no boundary in them, declared as ordinary variables.
    SERVICEAUTH: {}, DATABASEURL: {}, SERVICEKEY: {},
    KB_STORE_URL: { pattern: "^https://[a-z0-9.-]+/[a-z0-9/-]*$" },
  },
};

describe("a secret env override of an app run", { skip }, () => {
  let h: AdmissionCluster;
  let app: FastifyInstance;
  let secrets: typeof import("../src/crypto/app-run-secrets.js");
  let state: typeof import("../src/tasks/app-run-state.js");
  let appRun: typeof import("../src/tasks/app-run.js");
  let secretPlugin = 0, unflaggedPlugin = 0, livePlugin = 0, racePlugin = 0, reservedPlugin = 0, noteModelPlugin = 0, twoPlugin = 0, holdsPlugin = 0, defaultedPlugin = 0, defaultFlipPlugin = 0;
  let sessions = 0;
  const q = (text: string, params: unknown[] = []) => h.app.db.db.query(text, params);
  const count = async (table: string) =>
    Number(((await q(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0] as { n: number }).n);

  before(async () => {
    assert.deepEqual(validateAppManifest(MANIFEST), [], "the fixture manifest must be valid, or every refusal below is vacuous");
    process.env.CLAW_DEPLOY_MODE = "safe";
    process.env.AUTH_INTERNAL_TOKEN = INTERNAL;
    h = await startAdmissionCluster({ APP_RUNS_ENABLED: "true", APP_GRANT_ISSUE_TIMEOUT_MS: "1000", APP_GRANT_REVOKE_RETRY_MS: "1000" });
    secrets = await import("../src/crypto/app-run-secrets.js");
    state = await import("../src/tasks/app-run-state.js");
    appRun = await import("../src/tasks/app-run.js");
    const ports = appRun.appRunPorts as any;
    ports.enabled = () => true;
    ports.workspaceAccess = async (_a: unknown, ws: string) => (ws === "ws-ok" ? "ok" : "forbidden");
    ports.grant = { issue: async () => undefined };
    const add = async (name: string, overridable: unknown) =>
      Number(((await q(
        `INSERT INTO plugins (name, version, resource, overridable, owner_user_id, is_public)
         VALUES ($1, '1', $2::jsonb, $3::jsonb, 'u1', true) RETURNING id`,
        [name, JSON.stringify({ app: { manifest: MANIFEST } }), JSON.stringify(overridable)],
      )).rows[0] as { id: string }).id);
    secretPlugin = await add("secret", DECL);
    unflaggedPlugin = await add("unflagged", UNFLAGGED_DECL);
    livePlugin = await add("live", LIVE_DECL);
    racePlugin = await add("race", ACCESS_ORDINARY);
    noteModelPlugin = await add("note-model", { env: { NOTE: {} }, model: { env: ["APP_MODEL"] } });
    twoPlugin = await add("two", { env: { NOTE: {}, STORE_TOKEN: { secret: true } } });
    // A plugin whose manifest holds a default for an ordinary variable, which its owner then makes secret under a request.
    defaultFlipPlugin = Number(((await q(
      `INSERT INTO plugins (name, version, resource, overridable, owner_user_id, is_public)
       VALUES ('default-flip', '1', $1::jsonb, $2::jsonb, 'u1', true) RETURNING id`,
      [JSON.stringify({ app: { manifest: { ...MANIFEST, env: { ...MANIFEST.env, STORE_ACCESS: "a-default-that-is-no-secret-yet" } } } }), JSON.stringify(ACCESS_ORDINARY)],
    )).rows[0] as { id: string }).id);
    // A plugin that declares a variable secret and keeps a value for it in its own manifest.
    defaultedPlugin = Number(((await q(
      `INSERT INTO plugins (name, version, resource, overridable, owner_user_id, is_public)
       VALUES ('defaulted', '1', $1::jsonb, $2::jsonb, 'u1', true) RETURNING id`,
      [JSON.stringify({ app: { manifest: { ...MANIFEST, env: { ...MANIFEST.env, KB_STORE_TOKEN: "kbt_default_in_the_manifest_01" } } } }), JSON.stringify(DECL)],
    )).rows[0] as { id: string }).id);
    // A plugin whose own manifest already holds the credential a launch will give again.
    holdsPlugin = Number(((await q(
      `INSERT INTO plugins (name, version, resource, overridable, owner_user_id, is_public)
       VALUES ('holds', '1', $1::jsonb, $2::jsonb, 'u1', true) RETURNING id`,
      [JSON.stringify({ app: { manifest: { ...MANIFEST, env: { ...MANIFEST.env, NOTE: 'kbt_Qz8"Lw3Hd7Ts1Ay4Ge6' } } } }), JSON.stringify({ env: { STORE_TOKEN: { secret: true } } })],
    )).rows[0] as { id: string }).id);
    reservedPlugin = Number(((await q(
      `INSERT INTO plugins (name, version, resource, overridable, owner_user_id, is_public)
       VALUES ('marker-text', '1', $1::jsonb, $2::jsonb, 'u1', true) RETURNING id`,
      [JSON.stringify({ app: { manifest: { ...MANIFEST, env: { ...MANIFEST.env, LITERAL: "[sealed override secret]" } } } }), JSON.stringify(DECL)],
    )).rows[0] as { id: string }).id);
    app = Fastify();
    app.addHook("preHandler", async (req) => {
      if (req.url.startsWith("/v1/internal/")) return;
      (req as any).user = OWNER;
    });
    const tasks = await import("../src/routes/tasks.js");
    await tasks.registerTaskCreateRoute(app);
    await tasks.registerTaskReadRoutes(app);
    await (await import("../src/routes/internal-apps.js")).registerInternalAppRoutes(app);
    await app.ready();
  });
  after(async () => { await app?.close(); await h?.stop(); });
  beforeEach(async () => {
    await q("DELETE FROM claw_app_runs");
    await q("DELETE FROM claw_tasks");
  });

  const newSession = async (): Promise<string> => {
    const id = `s-secret-${++sessions}`;
    await q("INSERT INTO claw_sessions (session_id, name, user_id, mode) VALUES ($1, 't', 'u1', 'claw')", [id]);
    return id;
  };
  const create = async (overrides: unknown, over: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const sessionId = (over.session_id as string | undefined) ?? await newSession();
    return app.inject({
      method: "POST", url: `/v1/sessions/${sessionId}/tasks`, headers,
      payload: { mode: "app", plugin_id: secretPlugin, input: { x: 1 }, resources: GOOD_RES, overrides, ...over, session_id: undefined } as object,
    });
  };
  /** As Brain's store reads them: with the header that names what it understands. */
  const internal = (method: "GET", url: string, features = "override-secrets") =>
    app.inject({ method, url, headers: { authorization: `Bearer ${INTERNAL}`, "x-claw-app-run-features": features } });
  /** As a Brain built before the header reads them. */
  const internalWithoutHeader = (url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${INTERNAL}` } });
  const GOOD = { KB_STORE_URL: STORE, KB_STORE_TOKEN: TOKEN, SOURCE_SHA: SHA };

  /** Every row of every table in the database, as text, that holds `needle`: `table` names. */
  async function tablesHolding(needle: string): Promise<string[]> {
    const tables = (await q("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1"))
      .rows.map((r: { table_name: string }) => r.table_name);
    assert.ok(tables.includes("claw_app_runs") && tables.includes("claw_tasks"), "the sweep looks at the tables that matter");
    const found: string[] = [];
    for (const t of tables) {
      const r = await q(`SELECT COUNT(*)::int AS n FROM "${t}" x WHERE x::text LIKE '%' || $1 || '%'`, [needle]);
      if (Number((r.rows[0] as { n: number }).n) > 0) found.push(t);
    }
    return found;
  }

  // S1
  test("the value is in no table in the clear, nor in a read of the run, nor in an answer to the request", async () => {
    const res = await create({ env: GOOD });
    assert.equal(res.statusCode, 200, res.body);
    const taskId = res.json().task_id as string;
    assert.ok(!res.body.includes(TOKEN));

    const task = (await q("SELECT metadata FROM claw_tasks WHERE task_id = $1", [taskId])).rows[0] as any;
    // The check's marker is replaced, by name, with this run's own placeholder before anything is stored.
    const placeholder = `[sealed override secret of ${taskId}]`;
    assert.deepEqual(task.metadata.plugin_overrides.values.env, { KB_STORE_URL: STORE, KB_STORE_TOKEN: placeholder, SOURCE_SHA: SHA });
    const run = (await q("SELECT manifest, request_hash FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as any;
    assert.deepEqual(run.manifest.env, { KEEP: "1", KB_STORE_URL: STORE, KB_STORE_TOKEN: placeholder, SOURCE_SHA: SHA });
    assert.deepEqual(validateAppManifest(run.manifest), [], "the stored manifest is still a valid manifest");

    // Both tables, as text, and then every table there is.
    for (const table of ["claw_tasks", "claw_app_runs"]) {
      const row = (await q(`SELECT row_to_json(t)::text AS j FROM ${table} t WHERE t.task_id = $1`, [taskId])).rows[0] as { j: string };
      assert.ok(row.j.length > 100 && !row.j.includes(TOKEN), `${table} holds the value`);
    }
    assert.deepEqual(await tablesHolding(TOKEN), [], "a table holds the value in the clear");
    assert.deepEqual(await tablesHolding(TOKEN.slice(4, 24)), [], "a table holds a part of the value");
    // The same sweep finds a value that is there: a non-secret override is stored, so this is not a sweep that cannot hit.
    assert.deepEqual((await tablesHolding(STORE)).sort(), ["claw_app_runs", "claw_tasks"].sort());

    const read = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}` });
    assert.equal(read.statusCode, 200, read.body);
    assert.ok(!read.body.includes(TOKEN), "GET /v1/tasks/:id carries the value");
    const row = await internal("GET", `/v1/internal/app-runs/${taskId}`);
    assert.equal(row.statusCode, 200, row.body);
    assert.ok(!row.body.includes(TOKEN), "the internal run route carries the value");
    assert.equal(row.json().run.manifest.env.KB_STORE_TOKEN, placeholder);
    assert.equal(row.json().run.manifest.env.KB_STORE_URL, STORE);
  });

  // S2, S3
  test("the sealed column holds the secret variables only, bound to the run and the field; the internal secrets read opens them", async () => {
    const taskId = (await create({ env: GOOD })).json().task_id as string;
    const { override_secrets_enc: sealed } = (await q("SELECT override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as { override_secrets_enc: string };
    assert.ok(typeof sealed === "string" && sealed.length > 0 && !sealed.includes(TOKEN));
    assert.deepEqual(JSON.parse(secrets.openAppRunSecret(sealed, taskId, "override_secrets")), { KB_STORE_TOKEN: TOKEN });
    assert.throws(() => secrets.openAppRunSecret(sealed, "ktsk_OTHER", "override_secrets"), "another run's id opens it");
    assert.throws(() => secrets.openAppRunSecret(sealed, taskId, "grant_keys"), "another field opens it");
    assert.throws(() => secrets.openAppRunSecret(sealed, taskId, "mcp_token"), "another field opens it");

    const read = await internal("GET", `/v1/internal/app-runs/${taskId}/secrets`);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json().override_env, { KB_STORE_TOKEN: TOKEN });
    assert.equal(typeof read.json().mcp_token, "string");

    // A run whose launch had no secret has none, and says so.
    const plain = (await create({ env: { SOURCE_SHA: SHA, KB_STORE_URL: STORE } })).json().task_id as string;
    assert.equal(((await q("SELECT override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [plain])).rows[0] as any).override_secrets_enc, null);
    assert.equal((await internal("GET", `/v1/internal/app-runs/${plain}/secrets`)).json().override_env, null);
    const bare = (await create(undefined)).json().task_id as string;
    assert.equal((await internal("GET", `/v1/internal/app-runs/${bare}/secrets`)).json().override_env, null);
  });

  // S4
  test("a credential-named variable the plugin does not declare secret is refused, and the answer does not echo the value", async () => {
    const value = "svc_Kd82Hs0Qw71Lp5Zx";
    const before = { tasks: await count("claw_tasks"), runs: await count("claw_app_runs") };
    const refused = await create({ env: { SERVICE_TOKEN: value } }, { plugin_id: unflaggedPlugin });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error, "plugin_overrides_invalid");
    assert.equal(refused.json().problems.length, 1);
    assert.equal(refused.json().problems[0].field, "overrides.env.SERVICE_TOKEN");
    assert.match(refused.json().problems[0].reason, /looks like a credential.*"secret": true/);
    assert.ok(!refused.body.includes(value));
    assert.deepEqual({ tasks: await count("claw_tasks"), runs: await count("claw_app_runs") }, before, "nothing was written");
    assert.deepEqual(await tablesHolding(value), []);
    // The same refusal for the names a credential is written under without a boundary in them, which the word rules read as one word.
    for (const name of ["SERVICEAUTH", "DATABASEURL", "SERVICEKEY"]) {
      const glued = await create({ env: { [name]: `postgres://app:${value}@db.example.invalid/app` } }, { plugin_id: unflaggedPlugin });
      assert.equal(glued.statusCode, 400, `${name}: ${glued.body}`);
      assert.equal(glued.json().problems[0].field, `overrides.env.${name}`);
      assert.ok(!glued.body.includes(value));
    }
    assert.deepEqual({ tasks: await count("claw_tasks"), runs: await count("claw_app_runs") }, before, "nothing was written");
    // A URL that carries a credential is one whatever its variable is called: refused as an ordinary variable's value.
    const uri = "mongodb://app:Hs82Kd01Qw71Lp5Zx@db.example.invalid/app";
    const asUri = await create({ env: { NOTE: uri } }, { plugin_id: noteModelPlugin });
    assert.equal(asUri.statusCode, 400, asUri.body);
    assert.equal(asUri.json().problems[0].field, "overrides.env.NOTE");
    assert.ok(!asUri.body.includes("Hs82Kd01Qw71Lp5Zx"));
    assert.deepEqual({ tasks: await count("claw_tasks"), runs: await count("claw_app_runs") }, before, "nothing was written");
    // The same plugin's ordinary variable is fine, and the same value on a variable declared secret is fine.
    const plain = await create({ env: { KB_STORE_URL: STORE } }, { plugin_id: unflaggedPlugin });
    assert.equal(plain.statusCode, 200, plain.body);
    const flagged = await create({ env: { KB_STORE_TOKEN: value } });
    assert.equal(flagged.statusCode, 200, flagged.body);
  });

  // S5
  test("a secret that fails its rule or is too short is refused, and the answer does not echo it", async () => {
    for (const bad of ["y".repeat(65), "short-7", "Ab3-xYz"]) {
      const res = await create({ env: { KB_STORE_TOKEN: bad } });
      assert.equal(res.statusCode, 400, `${bad}: ${res.body}`);
      assert.equal(res.json().error, "plugin_overrides_invalid");
      assert.ok(!res.body.includes(bad), `the answer echoes ${bad}`);
    }
    assert.equal(await count("claw_app_runs"), 0);
    assert.equal((await create({ env: { KB_STORE_TOKEN: "Ab3-xYz9" } })).statusCode, 200, "eight characters is enough");
  });

  // S6
  test("overrides of the kind a live plugin takes still pass, and are stored as they were", async () => {
    const env = {
      CLAUDE_MODEL: "claude-model-a",
      HYPERLOOM_SOURCE_SHA: SHA,
      HYPERLOOM_ACTIVE_IMAGE_REF: "registry.example.invalid/fw@sha256:" + "ab".repeat(32),
      HYPERLOOM_ACTIVE_IMAGE_DIGEST: "sha256:" + "ab".repeat(32),
    };
    const res = await create({ env }, { plugin_id: livePlugin });
    assert.equal(res.statusCode, 200, res.body);
    const taskId = res.json().task_id as string;
    const run = (await q("SELECT manifest, override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as any;
    assert.deepEqual(run.manifest.env, { KEEP: "1", ...env });
    assert.equal(run.override_secrets_enc, null, "nothing to seal");
    const task = (await q("SELECT metadata FROM claw_tasks WHERE task_id = $1", [taskId])).rows[0] as any;
    assert.deepEqual(task.metadata.plugin_overrides.values, { env });
    // And a credential-named one on that plugin is refused as undeclared: the rule narrows, it does not widen.
    const res2 = await create({ env: { KB_STORE_TOKEN: TOKEN } }, { plugin_id: livePlugin });
    assert.equal(res2.statusCode, 400, res2.body);
  });

  // I1
  test("a replay with the same secret is the same run, another secret is a different request, and the stored hash is the keyed one", async () => {
    const sessionId = await newSession();
    const headers = { "idempotency-key": "k-secret-1" };
    const a = await create({ env: GOOD }, { session_id: sessionId }, headers);
    assert.equal(a.statusCode, 200, a.body);
    const b = await create({ env: GOOD }, { session_id: sessionId }, headers);
    assert.equal(b.statusCode, 200, b.body);
    assert.equal(b.json().task_id, a.json().task_id, "the replay is the run the key made");
    const other = await create({ env: { ...GOOD, KB_STORE_TOKEN: `${TOKEN}-other` } }, { session_id: sessionId }, headers);
    assert.equal(other.statusCode, 422, other.body);
    assert.equal(other.json().error, "idempotency_key_reused");
    assert.equal(await count("claw_app_runs"), 1);

    const body = { plugin_id: secretPlugin, input: { x: 1 }, resources: GOOD_RES, overrides: { env: GOOD } };
    const stored = ((await q("SELECT request_hash FROM claw_app_runs WHERE task_id = $1", [a.json().task_id])).rows[0] as { request_hash: string }).request_hash;
    assert.equal(stored, appRun.appRunRequestHash(body, new Set(["KB_STORE_TOKEN"])));
    assert.notEqual(stored, appRun.appRunRequestHash(body), "not the plain hash of the request, which a guess of the value could be tested against");
    assert.deepEqual([...await appRun.secretEnvOverrideNames(body)], ["KB_STORE_TOKEN"]);
    assert.deepEqual([...await appRun.secretEnvOverrideNames({ ...body, plugin_id: unflaggedPlugin })], [], "read from the plugin's declaration");
    assert.deepEqual([...await appRun.secretEnvOverrideNames({ ...body, plugin_id: 999999 })], [], "a plugin that is not there declares nothing");
    assert.deepEqual([...await appRun.secretEnvOverrideNames({ plugin_id: secretPlugin, overrides: { model: "m" } })], []);
  });

  // D2
  test("a secret value given again in the input, the resources or an ordinary variable is refused, and not echoed", async () => {
    const secret = 'kbt_Qz8"Lw3Hd7Ts1Ay4Ge6';   // a quote in it: the JSON of the request writes it escaped
    const before = { tasks: await count("claw_tasks"), runs: await count("claw_app_runs") };
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["the input", { input: { note: `use ${secret} for the store` } }, { env: { STORE_TOKEN: secret } }],
      ["the input, nested", { input: { a: { b: [{ c: secret }] } } }, { env: { STORE_TOKEN: secret } }],
      ["the resources", { resources: { ...GOOD_RES, workspace: `ws-${secret}` } }, { env: { STORE_TOKEN: secret } }],
      ["an ordinary variable", {}, { env: { STORE_TOKEN: secret, NOTE: `the token is ${secret}` } }],
    ];
    cases.push(["the plugin's own manifest", { plugin_id: holdsPlugin }, { env: { STORE_TOKEN: secret } }]);
    for (const [where, over, overrides] of cases) {
      const res = await create(overrides, { plugin_id: twoPlugin, ...over });
      assert.equal(res.statusCode, 400, `${where}: ${res.body}`);
      assert.deepEqual({ error: res.json().error, variables: res.json().variables }, { error: "secret_override_repeated", variables: ["STORE_TOKEN"] }, where);
      assert.ok(!res.body.includes(secret), `${where}: the answer echoes the value`);
    }
    // The Idempotency-Key is kept on the run's row, in the clear: it cannot be the secret either.
    const keyed = await create({ env: { STORE_TOKEN: "kbt-key-Hs82Kd01Qw71" } }, { plugin_id: twoPlugin }, { "idempotency-key": "kbt-key-Hs82Kd01Qw71" });
    assert.equal(keyed.statusCode, 400, keyed.body);
    assert.deepEqual({ error: keyed.json().error, variables: keyed.json().variables }, { error: "secret_override_repeated", variables: ["STORE_TOKEN"] });
    assert.deepEqual({ tasks: await count("claw_tasks"), runs: await count("claw_app_runs") }, before, "nothing was written");
    assert.deepEqual(await tablesHolding("kbt-key-Hs82Kd01Qw71"), []);
    // (The plugin that holds the credential in its own manifest is the fixture's: the plugins table has it.)
    assert.deepEqual((await tablesHolding("kbt_Qz8")).filter((table) => table !== "plugins"), []);
    // Given once, it is admitted, and a different value in the input is no repetition.
    const once = await create({ env: { STORE_TOKEN: secret, NOTE: "an ordinary note" } }, { plugin_id: twoPlugin, input: { note: "unrelated" } });
    assert.equal(once.statusCode, 200, once.body);
    assert.deepEqual((await state.readAppRunSecrets(once.json().task_id))?.override_env, { STORE_TOKEN: secret });
    assert.deepEqual((await tablesHolding("kbt_Qz8")).filter((table) => table !== "plugins"), []);
  });

  const setDeclaration = (pluginId: number, declaration: unknown) =>
    q("UPDATE plugins SET overridable = $2::jsonb WHERE id = $1", [pluginId, JSON.stringify(declaration)]);

  // R1
  test("a plugin that makes a variable secret between the check and the hold has the request refused; one that makes it ordinary does not", async () => {
    const value = "acc_Hs82Kd01Qw71Lp5Zx";
    const ports = appRun.appRunPorts as any;
    const grant = ports.grant;
    try {
      // The grant is issued after the check and before the hold: the plugin's owner edits the declaration there.
      await setDeclaration(racePlugin, ACCESS_ORDINARY);
      ports.grant = { issue: async () => { await setDeclaration(racePlugin, ACCESS_SECRET); return undefined; } };
      const before = { tasks: await count("claw_tasks"), runs: await count("claw_app_runs") };
      const refused = await create({ env: { STORE_ACCESS: value } }, { plugin_id: racePlugin });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.deepEqual({ error: refused.json().error, variables: refused.json().variables }, { error: "plugin_changed", variables: ["STORE_ACCESS"] });
      assert.ok(!refused.body.includes(value));
      assert.deepEqual({ tasks: await count("claw_tasks"), runs: await count("claw_app_runs") }, before, "nothing was written");
      assert.deepEqual(await tablesHolding(value), [], "the value is in a table");
      // Made again against the declaration as it is now, it is admitted and sealed.
      ports.grant = { issue: async () => undefined };
      const again = await create({ env: { STORE_ACCESS: value } }, { plugin_id: racePlugin });
      assert.equal(again.statusCode, 200, again.body);
      assert.deepEqual((await state.readAppRunSecrets(again.json().task_id))?.override_env, { STORE_ACCESS: value });
      assert.deepEqual(await tablesHolding(value), [], "only the sealed copy, which is not the value, is stored");

      // A default of the plugin's own manifest is held to the same: made secret after the check, a launch that does not override it is refused too.
      await setDeclaration(defaultFlipPlugin, ACCESS_ORDINARY);
      ports.grant = { issue: async () => { await setDeclaration(defaultFlipPlugin, ACCESS_SECRET); return undefined; } };
      const countsBefore = { tasks: await count("claw_tasks"), runs: await count("claw_app_runs") };
      const defaultRefused = await create(undefined, { plugin_id: defaultFlipPlugin });
      assert.equal(defaultRefused.statusCode, 409, defaultRefused.body);
      assert.deepEqual({ error: defaultRefused.json().error, variables: defaultRefused.json().variables }, { error: "plugin_changed", variables: ["STORE_ACCESS"] });
      assert.deepEqual({ tasks: await count("claw_tasks"), runs: await count("claw_app_runs") }, countsBefore, "nothing was written");
      await setDeclaration(defaultFlipPlugin, ACCESS_ORDINARY);

      // The other way: secret when checked, ordinary at the hold. What was sealed stays sealed, under the keyed hash.
      await setDeclaration(racePlugin, ACCESS_SECRET);
      ports.grant = { issue: async () => { await setDeclaration(racePlugin, ACCESS_ORDINARY); return undefined; } };
      const body = { plugin_id: racePlugin, input: { x: 1 }, resources: GOOD_RES, overrides: { env: { STORE_ACCESS: value } } };
      const kept = await create({ env: { STORE_ACCESS: value } }, { plugin_id: racePlugin });
      assert.equal(kept.statusCode, 200, kept.body);
      const row = (await q("SELECT request_hash, override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [kept.json().task_id])).rows[0] as any;
      assert.ok(row.override_secrets_enc);
      assert.equal(row.request_hash, appRun.appRunRequestHash(body, new Set(["STORE_ACCESS"])));
      assert.deepEqual(await tablesHolding(value), []);
    } finally {
      ports.grant = grant;
      await setDeclaration(racePlugin, ACCESS_ORDINARY);
      await setDeclaration(defaultFlipPlugin, ACCESS_ORDINARY);
    }
  });

  // R3
  test("a plugin whose manifest holds a value for a variable it declares secret is refused at launch, with or without the override", async () => {
    const before = { tasks: await count("claw_tasks"), runs: await count("claw_app_runs") };
    for (const overrides of [undefined, { env: GOOD }]) {
      const res = await create(overrides, { plugin_id: defaultedPlugin });
      assert.equal(res.statusCode, 422, res.body);
      assert.equal(res.json().error, "app_manifest_invalid");
      assert.deepEqual(res.json().issues, [{
        path: "env.KB_STORE_TOKEN",
        reason: "the plugin declares this variable secret, so its manifest cannot hold a value for it: a launch gives it",
      }]);
      assert.ok(!res.body.includes("kbt_default_in_the_manifest_01"));
    }
    assert.deepEqual({ tasks: await count("claw_tasks"), runs: await count("claw_app_runs") }, before, "nothing was written");
    // The same declaration with a manifest that holds no value for it is admitted.
    assert.equal((await create({ env: GOOD })).statusCode, 200);
  });

  // R2
  test("the marker's text in a plugin manifest or in a launch's own value is ordinary data; only a run's own placeholder is a secret's", async () => {
    const text = "[sealed override secret]";
    // A plugin manifest that holds the text as a value is admitted, and the text stays what it was: the run's own placeholder is
    // another text, the one that names the run, and only that is a secret's.
    const sessionId = await newSession();
    const res = await create({ env: GOOD }, { session_id: sessionId, plugin_id: reservedPlugin }, { "idempotency-key": "k-marker" });
    assert.equal(res.statusCode, 200, res.body);
    const taskId = res.json().task_id as string;
    const manifest = ((await q("SELECT manifest FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as any).manifest;
    assert.equal(manifest.env.LITERAL, text);
    assert.equal(manifest.env.KB_STORE_TOKEN, `[sealed override secret of ${taskId}]`);
    const found = await appRun.findAppRunByIdempotencyKey(sessionId, "k-marker");
    assert.deepEqual(found?.secretNames, ["KB_STORE_TOKEN"], "the secrets of the run are the variables that hold its own placeholder");

    // A launch's own value of that text, for an ordinary variable or as the model, is ordinary data too.
    const note = await create({ env: { NOTE: text } }, { plugin_id: noteModelPlugin });
    assert.equal(note.statusCode, 200, note.body);
    const model = await create({ model: text }, { plugin_id: noteModelPlugin });
    assert.equal(model.statusCode, 200, model.body);
    const noted = ((await q("SELECT manifest, override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [model.json().task_id])).rows[0] as any);
    assert.equal(noted.manifest.env.APP_MODEL, text);
    assert.equal(noted.override_secrets_enc, null, "nothing was sealed for it");
  });

  // I3
  test("a replay is answered when the declaration changed since the run was made, in either direction", async () => {
    const value = "acc_Hs82Kd01Qw71Lp5Zx";
    const sessionId = await newSession();
    const headers = { "idempotency-key": "k-flip" };
    try {
      // Made while the variable is secret, replayed once it is ordinary.
      await setDeclaration(racePlugin, ACCESS_SECRET);
      const made = await create({ env: { STORE_ACCESS: value } }, { session_id: sessionId, plugin_id: racePlugin }, headers);
      assert.equal(made.statusCode, 200, made.body);
      await setDeclaration(racePlugin, ACCESS_ORDINARY);
      const replayed = await create({ env: { STORE_ACCESS: value } }, { session_id: sessionId, plugin_id: racePlugin }, headers);
      assert.equal(replayed.statusCode, 200, replayed.body);
      assert.equal(replayed.json().task_id, made.json().task_id);
      // Still another request under that key.
      const other = await create({ env: { STORE_ACCESS: `${value}x` } }, { session_id: sessionId, plugin_id: racePlugin }, headers);
      assert.equal(other.statusCode, 422, other.body);

      // Made while it is ordinary, replayed once it is secret.
      const second = await newSession();
      const headers2 = { "idempotency-key": "k-flip-2" };
      const made2 = await create({ env: { STORE_ACCESS: value } }, { session_id: second, plugin_id: racePlugin }, headers2);
      assert.equal(made2.statusCode, 200, made2.body);
      await setDeclaration(racePlugin, ACCESS_SECRET);
      const replayed2 = await create({ env: { STORE_ACCESS: value } }, { session_id: second, plugin_id: racePlugin }, headers2);
      assert.equal(replayed2.statusCode, 200, replayed2.body);
      assert.equal(replayed2.json().task_id, made2.json().task_id);
      const other2 = await create({ env: { STORE_ACCESS: `${value}y` } }, { session_id: second, plugin_id: racePlugin }, headers2);
      assert.equal(other2.statusCode, 422, other2.body);
    } finally {
      await setDeclaration(racePlugin, ACCESS_ORDINARY);
    }
  });

  // G1
  test("a run with sealed override secrets is served only to a Brain that names the feature; any other run is served to every Brain", async () => {
    const taskId = (await create({ env: GOOD })).json().task_id as string;
    const plain = (await create({ env: { SOURCE_SHA: SHA } })).json().task_id as string;
    for (const suffix of ["", "/secrets"]) {
      const old = await internalWithoutHeader(`/v1/internal/app-runs/${taskId}${suffix}`);
      assert.equal(old.statusCode, 409, `${suffix}: ${old.body}`);
      assert.deepEqual(old.json(), { ok: false, error: "override_secrets_unsupported" });
      const other = await internal("GET", `/v1/internal/app-runs/${taskId}${suffix}`, "some-other-feature");
      assert.equal(other.statusCode, 409, `${suffix}: names only another feature: ${other.body}`);
      const some = await internal("GET", `/v1/internal/app-runs/${taskId}${suffix}`, "some-other-feature, override-secrets");
      assert.equal(some.statusCode, 200, `${suffix}: ${some.body}`);
      const named = await internal("GET", `/v1/internal/app-runs/${taskId}${suffix}`);
      assert.equal(named.statusCode, 200, `${suffix}: ${named.body}`);
      // A run with nothing sealed is served to a Brain that names nothing, as it always was.
      const unaffected = await internalWithoutHeader(`/v1/internal/app-runs/${plain}${suffix}`);
      assert.equal(unaffected.statusCode, 200, `${suffix}: ${unaffected.body}`);
    }
    assert.equal((await internalWithoutHeader("/v1/internal/app-runs/ktsk_NOT_THERE")).statusCode, 404, "an unknown run is still not found");
    // Once the run has ended nothing is sealed, so whichever Brain reads its end gets it.
    const fence = await held(taskId);
    assert.ok((await state.patchAppRun(taskId, fence, { state: "ended" })).ok);
    assert.equal((await internalWithoutHeader(`/v1/internal/app-runs/${taskId}`)).statusCode, 200);
  });

  // I2
  test("the hash stored with a run is the one of the declaration this admission sealed under, whatever the route read before", async () => {
    const body = { plugin_id: secretPlugin, input: { x: 1 }, resources: GOOD_RES, overrides: { env: GOOD } };
    const keyed = appRun.appRunRequestHash(body, new Set(["KB_STORE_TOKEN"]));
    const plain = appRun.appRunRequestHash(body);
    assert.notEqual(keyed, plain);
    const admit = async (b: typeof body, requestHash: string) => {
      const out = await appRun.admitAppRun({ sessionId: await newSession(), user: OWNER, auth: {}, body: b, idemKey: null, requestHash });
      assert.equal(out.statusCode, 200, JSON.stringify(out.response));
      return ((await q("SELECT request_hash, override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [out.response.task_id])).rows[0]) as
        { request_hash: string; override_secrets_enc: string | null };
    };
    // The route read the declaration before the plugin made the variable secret: it hashed the plain request. The value is
    // sealed, so what is stored is the keyed hash, not the plain one that holds the value.
    const flipped = await admit(body, plain);
    assert.ok(flipped.override_secrets_enc !== null);
    assert.equal(flipped.request_hash, keyed);
    assert.deepEqual(await tablesHolding(plain), [], "the plain hash of the request, which a guess of the value could be tested against, is stored");
    // And the other way round: the variable is no longer secret, nothing is sealed, and the hash is the plain one a replay computes.
    const ordinary = { plugin_id: livePlugin, input: { x: 1 }, resources: GOOD_RES, overrides: { env: { CLAUDE_MODEL: "claude-model-a" } } };
    const stale = appRun.appRunRequestHash(ordinary, new Set(["CLAUDE_MODEL"]));
    const settled = await admit(ordinary as never, stale);
    assert.equal(settled.override_secrets_enc, null);
    assert.equal(settled.request_hash, appRun.appRunRequestHash(ordinary));
    // A request with no env override keeps the hash the route computed.
    const bare = { plugin_id: secretPlugin, input: { x: 2 }, resources: GOOD_RES };
    assert.equal((await admit(bare as never, "route-hash-of-a-request-without-env")).request_hash, "route-hash-of-a-request-without-env");
  });

  /** A run held by a Brain, as a claim leaves it, and the fence to write as it. */
  async function held(taskId: string) {
    await q(
      `UPDATE claw_tasks SET lease_owner = 'brain-A', lease_expires_at = NOW() + interval '1 hour', claim_count = 3,
              status = 'running', started_at = NOW() WHERE task_id = $1`,
      [taskId],
    );
    return { brainId: "brain-A", claimCount: 3 };
  }
  const sealedOf = async (taskId: string) =>
    ((await q("SELECT override_secrets_enc FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as { override_secrets_enc: string | null }).override_secrets_enc;

  // E1
  test("a run that ends drops the sealed values, and a write that is not its end keeps them", async () => {
    const taskId = (await create({ env: GOOD })).json().task_id as string;
    const fence = await held(taskId);
    assert.ok((await sealedOf(taskId)) !== null);
    for (const next of ["starting", "running", "restarting", "finishing"] as const) {
      const out = await state.patchAppRun(taskId, fence, { state: next });
      assert.ok(out.ok, `${next}: ${JSON.stringify(out)}`);
      assert.ok((await sealedOf(taskId)) !== null, `${next} dropped them`);
      assert.deepEqual((await state.readAppRunSecrets(taskId))?.override_env, { KB_STORE_TOKEN: TOKEN });
    }
    const out = await state.patchAppRun(taskId, fence, { state: "ended", last_exit: { at: "2026-01-01T00:00:00.000Z", cause: "exit", final: true } });
    assert.ok(out.ok, JSON.stringify(out));
    assert.equal(await sealedOf(taskId), null);
    assert.equal((await state.readAppRunSecrets(taskId))?.override_env, null);
    assert.deepEqual(await tablesHolding(TOKEN), []);
  });

  // E2
  test("the last_exit the API stores is scrubbed of the sealed values", async () => {
    const taskId = (await create({ env: GOOD })).json().task_id as string;
    const fence = await held(taskId);
    const out = await state.patchAppRun(taskId, fence, {
      state: "starting",
      last_exit: { at: "2026-01-01T00:00:00.000Z", cause: "exit", final: false, returncode: 2, error: `rejected the token ${TOKEN} twice`, stop_reason: `${TOKEN}` },
    });
    assert.ok(out.ok, JSON.stringify(out));
    const row = (await q("SELECT last_exit FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as any;
    assert.equal(row.last_exit.error, "rejected the token [redacted] twice");
    assert.equal(row.last_exit.stop_reason, "[redacted]");
    assert.deepEqual(await tablesHolding(TOKEN), []);
  });

  // E3
  test("deleting the run's rows leaves no copy of the sealed values", async () => {
    const taskId = (await create({ env: GOOD })).json().task_id as string;
    const sealed = await sealedOf(taskId);
    assert.ok(sealed);
    assert.deepEqual(await tablesHolding(sealed), ["claw_app_runs"], "the sweep finds the sealed copy while the run exists");
    await q("DELETE FROM claw_app_runs WHERE task_id = $1", [taskId]);
    await q("DELETE FROM claw_tasks WHERE task_id = $1", [taskId]);
    assert.deepEqual(await tablesHolding(sealed), []);
    assert.deepEqual(await tablesHolding(TOKEN), []);
    assert.equal(await state.readAppRunSecrets(taskId), null);
  });

  // M1
  test("a database that predates the column gets it at the next start, and a run written before it reads as having no secrets", async () => {
    const taskId = (await create({ env: { SOURCE_SHA: SHA } })).json().task_id as string;
    await q("ALTER TABLE claw_app_runs DROP COLUMN override_secrets_enc");
    const columns = async () => (await q(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'claw_app_runs'",
    )).rows.map((r: { column_name: string }) => r.column_name);
    assert.ok(!(await columns()).includes("override_secrets_enc"));
    await h.app.db.initDb();
    assert.ok((await columns()).includes("override_secrets_enc"));
    assert.equal((await state.readAppRunSecrets(taskId))?.override_env, null);
    // The run still moves, and a new run with a secret is sealed.
    const fence = await held(taskId);
    assert.ok((await state.patchAppRun(taskId, fence, { state: "starting" })).ok);
    const again = await create({ env: GOOD });
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual((await state.readAppRunSecrets(again.json().task_id))?.override_env, { KB_STORE_TOKEN: TOKEN });
  });

  // M2
  test("a database that still lacks the column serves an existing run's secrets and lets it move to its end", async () => {
    const taskId = (await create({ env: { SOURCE_SHA: SHA } })).json().task_id as string;
    const fence = await held(taskId);
    await q("ALTER TABLE claw_app_runs DROP COLUMN override_secrets_enc");
    try {
      const read = await internal("GET", `/v1/internal/app-runs/${taskId}/secrets`);
      assert.equal(read.statusCode, 200, read.body);
      assert.equal(typeof read.json().mcp_token, "string");
      assert.equal(read.json().override_env, null);
      // Nor is a Brain that names nothing held back by a column that is not there.
      assert.equal((await internalWithoutHeader(`/v1/internal/app-runs/${taskId}`)).statusCode, 200);
      assert.equal((await state.readAppRunSecrets(taskId))?.override_env, null);
      assert.ok((await state.patchAppRun(taskId, fence, { state: "starting" })).ok);
      const out = await state.patchAppRun(taskId, fence, { state: "ended", last_exit: { at: "2026-01-01T00:00:00.000Z", cause: "exit", final: true } });
      assert.ok(out.ok, JSON.stringify(out));
      assert.equal(((await q("SELECT state FROM claw_app_runs WHERE task_id = $1", [taskId])).rows[0] as { state: string }).state, "ended");
    } finally {
      await q("ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS override_secrets_enc TEXT");
    }
  });

  // M3
  test("a database that lacks the override column, the sandbox columns or both lets a run end, keeping what it has of the two", async () => {
    const columns = async () => (await q(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'claw_app_runs'",
    )).rows.map((r: { column_name: string }) => r.column_name);
    const restore = () => q(
      `ALTER TABLE claw_app_runs ADD COLUMN IF NOT EXISTS override_secrets_enc TEXT,
         ADD COLUMN IF NOT EXISTS sandbox_state TEXT, ADD COLUMN IF NOT EXISTS sandbox_since TIMESTAMPTZ`,
    );
    const cases: Array<[string, string[]]> = [
      ["the override column", ["override_secrets_enc"]],
      ["the sandbox columns", ["sandbox_state", "sandbox_since"]],
      ["both", ["override_secrets_enc", "sandbox_state", "sandbox_since"]],
    ];
    for (const [what, missing] of cases) {
      const taskId = (await create({ env: GOOD })).json().task_id as string;
      const fence = await held(taskId);
      try {
        for (const column of missing) await q(`ALTER TABLE claw_app_runs DROP COLUMN ${column}`);
        const now = await columns();
        for (const column of missing) assert.ok(!now.includes(column), `${what}: ${column} is still there`);
        assert.ok((await state.patchAppRun(taskId, fence, { state: "starting" })).ok, what);
        const out = await state.patchAppRun(taskId, fence, { state: "ended", last_exit: { at: "2026-01-01T00:00:00.000Z", cause: "exit", final: true } });
        assert.ok(out.ok, `${what}: ${JSON.stringify(out)}`);
        const select = ["state", ...(now.includes("sandbox_state") ? ["sandbox_state"] : []), ...(now.includes("override_secrets_enc") ? ["override_secrets_enc"] : [])];
        const row = (await q(`SELECT ${select.join(", ")} FROM claw_app_runs WHERE task_id = $1`, [taskId])).rows[0] as Record<string, string | null>;
        assert.equal(row.state, "ended", what);
        // What the database has, the end keeps: the sandbox state moves with it, and the sealed values go.
        if (now.includes("sandbox_state")) assert.equal(row.sandbox_state, "ended", `${what}: the sandbox state did not move`);
        if (now.includes("override_secrets_enc")) assert.equal(row.override_secrets_enc, null, `${what}: the sealed values stayed`);
      } finally {
        await restore();
      }
    }
  });
});
