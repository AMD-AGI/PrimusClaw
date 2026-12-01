// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The values of an app run's secret env overrides, on Brain's side: the API keeps
 * them sealed on the run (`override_env` of the internal secrets read), the stored
 * manifest holds a placeholder for each, and the AppRunner puts the value into the
 * application's start environment and into the set it scrubs with.
 *
 * Against the fake world of support/app-runner-world.ts (a fake row, SaFE and EnvD,
 * and a fake clock), and the real HTTP store against a stand-in for the internal
 * route. The API's side, and both together in a real shell, are in the api package
 * (app-run-secret-overrides-pg.test.ts, app-run-secret-overrides-e2e-pg.test.ts).
 *
 * Coverage:
 *   B1 the start environment carries the value where the manifest holds the placeholder, and the plain variables are untouched
 *   B2 the value is in no log line, no command, no stored last_exit and no patch sent to the API, whatever the application writes
 *   B3 a restart starts the application with the value again
 *   B4 a worker that takes the run over scrubs it too, before it launches anything
 *   B5 a failing start does not echo it
 *   B6 an API that does not send the field (older than it) leaves the environment as it was
 *   B7 `buildAppEnv` and `secretValuesOf` take it; the facilities env_map names still come after it
 *   B8 the HTTP store reads `override_env`, and refuses one that is not an object of strings
 *   B9 the scrub the event tailer is given covers it
 *   B10 a placeholder in the manifest with no value served for it is not started with, and is started with once it is served
 *   B11 every request of the HTTP store names the features this Brain understands
 *   B13 only the run's own placeholder is taken for a secret's: the marker's text, another run's placeholder or a plain value is not
 *   B12 a worker that takes the run over through an API that serves no value for a placeholder does not treat its scrub set as complete
 */
import test from "node:test";
import assert from "node:assert/strict";

const captured: string[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
  captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
  return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

const { AppRunner } = await import("../src/apps/app-runner.js");
const { httpAppRunStore } = await import("../src/apps/app-run-store.js");
const { buildAppEnv, secretValuesOf } = await import("../src/apps/app-env.js");
const W = await import("./support/app-runner-world.js");
const { World, MANIFEST, RUN_ID, TOKEN } = W;

import type { AppManifestV1 } from "@claw/protocol";
import { appSecretOverridePlaceholder, validateAppManifest } from "@claw/protocol";
import type { AppRunnerSeams } from "../src/apps/app-runner.js";

const PLATFORM_KEY = "ak-platform-key-0123456789";
const STORE_URL = "https://store.example.invalid/api";
const KB_TOKEN = "kbt_Zk3Qp9Lw7Xv2Nb5Hd8Ts1Ay4Ge6Rj0Uc";
const OTHER = "kbt_Qp0Ls9Mx3Vc7Bn1Hd4Tf6Ay2Ge8Rj5Uk";

/** The manifest the API stores for a launch that overrode a plain variable and a secret one: a placeholder stands for the secret. */
const SECRET_MANIFEST: AppManifestV1 = { ...MANIFEST, env: { ...MANIFEST.env, KB_STORE_URL: STORE_URL, KB_STORE_TOKEN: appSecretOverridePlaceholder(RUN_ID) } };

test("the fixture manifest is valid, or every case below is vacuous", () => {
  assert.deepEqual(validateAppManifest(SECRET_MANIFEST), []);
});

function harness(overrideEnv: Record<string, string> | null = { KB_STORE_TOKEN: KB_TOKEN }, seams?: AppRunnerSeams) {
  const world = new World(SECRET_MANIFEST);
  world.overrideEnv = overrideEnv;
  const runner = () => new AppRunner(RUN_ID, PLATFORM_KEY, {
    store: world.store, sandbox: world.sandbox, seams, now: world.now, sleep: world.sleep, tickMs: 5000,
  });
  return { world, runner: runner(), newRunner: runner };
}
type H = ReturnType<typeof harness>;

async function until(h: H, state: string, max = 12) {
  for (let i = 0; i < max && h.world.rec.state !== state; i++) await h.runner.reconcile();
  assert.equal(h.world.rec.state, state, `never reached ${state}`);
}
async function toRunning(h: H) {
  await until(h, "running");
  assert.equal(h.world.starts.length, 1);
  return h.world.rec.sandbox_workload_id!;
}

// B1
test("B1 the start environment carries the secret's value in place of the manifest's placeholder", async () => {
  const h = harness();
  await until(h, "running");
  const env = h.world.starts[0]!.env;
  assert.equal(env.KB_STORE_TOKEN, KB_TOKEN);
  assert.equal(env.KB_STORE_URL, STORE_URL, "a plain override is as the manifest has it");
  assert.equal(env.STATIC, "1");
  assert.equal(env.OVERRIDE_ME, "from-manifest");
  assert.equal(env.APP_MCP_TOKEN, TOKEN, "the run's own credentials are as before");
  assert.ok(!Object.values(env).includes(appSecretOverridePlaceholder(RUN_ID)), "no placeholder reaches the application");
  // A run with no secret override has no placeholder in its manifest and starts as it always did.
  const none = new World(MANIFEST);
  const runner = new AppRunner(RUN_ID, PLATFORM_KEY, { store: none.store, sandbox: none.sandbox, now: none.now, sleep: none.sleep, tickMs: 5000 });
  for (let i = 0; i < 6 && none.rec.state !== "running"; i++) await runner.reconcile();
  assert.equal(none.rec.state, "running");
  assert.equal(none.starts[0]!.env.KB_STORE_TOKEN, undefined);
  assert.equal(none.starts[0]!.env.STATIC, "1");
});

// B2
test("B2 the value is in no log line, command, stored last_exit or patch, whatever the application writes", async () => {
  captured.length = 0;
  const h = harness();
  const wl = await toRunning(h);
  h.world.appExits(wl, { final: true, returncode: 3, stop_reason: `crashed holding ${KB_TOKEN}`, error: `store said 401 for ${KB_TOKEN}` });
  await until(h, "ended");
  const text = captured.join("");
  assert.ok(text.includes("app_run.transition"), "the capture works, or this proves nothing");
  assert.equal(text.includes(KB_TOKEN), false, "the value reached a log line");
  for (const e of h.world.execs) assert.equal(e.command.includes(KB_TOKEN), false, "the value is in a command string");
  assert.equal(JSON.stringify(h.world.rec.last_exit).includes(KB_TOKEN), false, "the value is in last_exit");
  assert.equal(JSON.stringify(h.world.patches).includes(KB_TOKEN), false, "the value was sent to the API");
  assert.equal(h.world.starts[0]!.env.KB_STORE_TOKEN, KB_TOKEN);
  assert.match(h.world.rec.last_exit?.stop_reason ?? "", /crashed holding \[redacted\]/);
  assert.match(h.world.rec.last_exit?.error ?? "", /store said 401 for \[redacted\]/);
});

// B3
test("B3 a restart starts the application with the value again", async () => {
  const h = harness();
  const wl = await toRunning(h);
  h.world.appExits(wl, { final: false, returncode: 2 });
  await h.runner.reconcile();
  assert.equal(h.world.rec.state, "restarting");
  h.world.overrideEnv = { KB_STORE_TOKEN: OTHER };
  h.world.clock += 10_000; // backoff_sec[0]
  await h.runner.reconcile();
  assert.equal(h.world.rec.state, "starting");
  await h.runner.reconcile();
  assert.equal(h.world.starts.length, 2, "the application was started again");
  assert.equal(h.world.starts[0]!.env.KB_STORE_TOKEN, KB_TOKEN);
  assert.equal(h.world.starts[1]!.env.KB_STORE_TOKEN, OTHER, "read from the API at each start, not kept from the first");
  assert.equal(h.world.starts[1]!.env.KB_STORE_URL, STORE_URL);
});

// B4
test("B4 a worker that takes over a running run scrubs the value from what it stores", async () => {
  const h = harness();
  const wl = await toRunning(h);
  const takeover = h.newRunner(); // it has never launched anything: its scrub set comes from the API's secrets read
  h.world.appExits(wl, { final: false, returncode: 2, error: `crashed with the token ${KB_TOKEN} in the message` });
  await takeover.reconcile();
  assert.equal(h.world.rec.state, "restarting");
  assert.ok(!JSON.stringify(h.world.rec.last_exit).includes(KB_TOKEN), "the value is not stored");
  assert.match(String(h.world.rec.last_exit?.error), /\[redacted\]/);
});

// B5
test("B5 a failing start does not echo the value", async () => {
  captured.length = 0;
  const h = harness();
  await until(h, "starting");
  const orig = h.world.sandbox.exec;
  h.world.sandbox.exec = async (inst, cmd, t, o) => {
    if (cmd.includes("setsid")) return { exitCode: 1, stdout: "", stderr: `boom ${KB_TOKEN}` };
    return orig(inst, cmd, t, o);
  };
  for (let i = 0; i < 3; i++) await h.runner.reconcile();
  const text = captured.join("");
  assert.ok(text.includes("app_run.start_failed"));
  assert.equal(text.includes(KB_TOKEN), false);
});

// B6
test("B6 an API that does not send the field leaves the environment of a run with no secret override as it was", async () => {
  const world = new World(MANIFEST);
  world.store.secrets = async () => ({ mcp_token: TOKEN, grant_keys: { measurement: W.KEY_M } });
  const runner = new AppRunner(RUN_ID, PLATFORM_KEY, { store: world.store, sandbox: world.sandbox, now: world.now, sleep: world.sleep, tickMs: 5000 });
  for (let i = 0; i < 6 && world.rec.state !== "running"; i++) await runner.reconcile();
  assert.equal(world.rec.state, "running");
  assert.equal(world.starts[0]!.env.APP_MCP_TOKEN, TOKEN);
  assert.equal(world.starts[0]!.env.KB_STORE_TOKEN, undefined);
  assert.equal(world.starts[0]!.env.OVERRIDE_ME, "from-manifest");
});

// B7
test("B7 buildAppEnv and secretValuesOf take the override values; the facilities env_map names still come after them", () => {
  const base = { runId: "r", sessionId: "s", createdAt: "t", stateDir: "/d", mcpToken: TOKEN, grantKeys: {}, grantLimits: null, nodeName: null };
  const manifest: AppManifestV1 = { ...SECRET_MANIFEST, env_map: { run_id: "APP_RUN_ID", mcp_token: "OVERRIDDEN_BY_FACILITY" } };
  const env = buildAppEnv({ ...base, manifest, overrideEnv: { KB_STORE_TOKEN: KB_TOKEN, OVERRIDDEN_BY_FACILITY: "from-override" } });
  assert.equal(env.KB_STORE_TOKEN, KB_TOKEN);
  assert.equal(env.OVERRIDDEN_BY_FACILITY, TOKEN, "a facility's name is the platform's last word");
  assert.equal(env.KB_STORE_URL, STORE_URL);
  assert.equal(buildAppEnv({ ...base, manifest }).KB_STORE_TOKEN, appSecretOverridePlaceholder(RUN_ID));
  assert.deepEqual(
    secretValuesOf({ mcpToken: TOKEN, grantKeys: { measurement: W.KEY_M }, overrideEnv: { A_NAME: KB_TOKEN, B_NAME: OTHER }, platformKey: PLATFORM_KEY }).sort(),
    [TOKEN, W.KEY_M, KB_TOKEN, OTHER, PLATFORM_KEY].sort(),
  );
  assert.deepEqual(secretValuesOf({ mcpToken: TOKEN, grantKeys: {} }), [TOKEN]);
});

// B8
test("B8 the HTTP store reads override_env, and refuses one that is not an object of strings", async () => {
  const answer = (body: unknown) => httpAppRunStore({
    baseUrl: () => "http://api.invalid", headers: () => ({}), brainId: "brain-A", claimCount: 1,
    fetch: (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
  }).secrets("run-1");
  const base = { ok: true, mcp_token: TOKEN, grant_keys: null };
  assert.deepEqual(await answer({ ...base, override_env: { KB_STORE_TOKEN: KB_TOKEN } }), { mcp_token: TOKEN, grant_keys: null, override_env: { KB_STORE_TOKEN: KB_TOKEN } });
  assert.equal((await answer({ ...base, override_env: null })).override_env, null);
  assert.equal((await answer(base)).override_env, null, "a field an older API does not send is none");
  for (const bad of [{ A_NAME: 1 }, ["x"], "x", 7, { A_NAME: KB_TOKEN, B_NAME: null }]) {
    await assert.rejects(answer({ ...base, override_env: bad }), /unreadable override_env/, JSON.stringify(bad));
  }
});

// B9
test("B9 the scrub the event tailer is given covers the value", async () => {
  const seen: Array<((t: string) => string) | undefined> = [];
  const h = harness({ KB_STORE_TOKEN: KB_TOKEN }, { tailEvents: async (ctx) => { seen.push(ctx.scrub); } });
  await toRunning(h);
  await h.runner.reconcile();
  const scrub = seen.at(-1);
  assert.ok(scrub, "armed once the secrets are known");
  assert.equal(scrub(`{"msg":"401 for ${KB_TOKEN}"}`), '{"msg":"401 for [redacted]"}');
  // A worker that takes the run over arms it from the API's secrets read as well.
  const taken = h.newRunner();
  seen.length = 0;
  await taken.reconcile();
  assert.equal(seen.at(-1)?.(`x ${KB_TOKEN} y`), "x [redacted] y");
});

// B10
test("B10 a placeholder with no value served for it is not started with, and the next tick that has it starts", async () => {
  const h = harness();
  await until(h, "starting");
  // An API replica of an older release answers the secrets read without the field.
  const served = h.world.store.secrets;
  h.world.store.secrets = async () => ({ mcp_token: TOKEN, grant_keys: { measurement: W.KEY_M } });
  await assert.rejects(h.runner.reconcile(), (e: unknown) => e instanceof Error && e.message === "no value served for the secret override(s) KB_STORE_TOKEN");
  assert.equal(h.world.starts.length, 0, "nothing was started with the placeholder");
  assert.equal(h.world.rec.restarts, 0, "and nothing was counted against the restart budget");
  assert.equal(h.world.rec.state, "starting");
  // The same answer with the field present but without this variable.
  h.world.store.secrets = async () => ({ mcp_token: TOKEN, grant_keys: null, override_env: { OTHER_NAME: KB_TOKEN } });
  await assert.rejects(h.runner.reconcile(), /no value served for the secret override\(s\) KB_STORE_TOKEN/);
  assert.equal(h.world.starts.length, 0);
  // A name that is also a property of every object is not served by that.
  const inherited = new World({ ...SECRET_MANIFEST, env: { ...SECRET_MANIFEST.env, constructor: appSecretOverridePlaceholder(RUN_ID) } });
  inherited.overrideEnv = { KB_STORE_TOKEN: KB_TOKEN };
  const r = new AppRunner(RUN_ID, PLATFORM_KEY, { store: inherited.store, sandbox: inherited.sandbox, now: inherited.now, sleep: inherited.sleep, tickMs: 5000 });
  await r.reconcile();
  await assert.rejects(r.reconcile(), /no value served for the secret override\(s\) constructor/);
  assert.equal(inherited.starts.length, 0);
  // Served again, it starts with the value.
  h.world.store.secrets = served;
  await h.runner.reconcile();
  assert.equal(h.world.starts.length, 1);
  assert.equal(h.world.starts[0]!.env.KB_STORE_TOKEN, KB_TOKEN);
});

// B11
test("B11 every request of the HTTP store names the features this Brain understands", async () => {
  const seen: Array<Record<string, string>> = [];
  const store = (headers?: (hasBody: boolean) => Record<string, string>) => httpAppRunStore({
    baseUrl: () => "http://api.invalid", brainId: "brain-A", claimCount: 1, ...(headers ? { headers } : {}),
    fetch: (async (_url: string, init: RequestInit) => {
      seen.push({ ...(init.headers as Record<string, string>) });
      return new Response(JSON.stringify({ ok: true, mcp_token: TOKEN, grant_keys: null, run: { run_id: "run-1" } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch,
  });
  const custom = store((hasBody) => ({ authorization: "Bearer internal", ...(hasBody ? { "content-type": "application/json" } : {}) }));
  await custom.load("run-1");
  await custom.secrets("run-1");
  await custom.patch("run-1", { restarts: 1 });
  await custom.putMcp("run-1", { url: "http://mcp.invalid", sandbox_session_id: "s" });
  await custom.deleteMcp("run-1");
  assert.equal(seen.length, 5);
  for (const h of seen) assert.equal(h["x-claw-app-run-features"], "override-secrets", JSON.stringify(Object.keys(h)));
  assert.equal(seen[0]!.authorization, "Bearer internal", "what the caller's headers say is still sent");
  // The default headers (the claim's) carry it too.
  seen.length = 0;
  await store().load("run-1");
  assert.equal(seen[0]!["x-claw-app-run-features"], "override-secrets");
});

// B12
test("B12 a takeover through an API that serves no value for a placeholder hands out no scrub and stores no text of the application", async () => {
  const seen: Array<((t: string) => string) | undefined> = [];
  const h = harness({ KB_STORE_TOKEN: KB_TOKEN }, { tailEvents: async (ctx) => { seen.push(ctx.scrub); } });
  const wl = await toRunning(h);
  const takeover = h.newRunner(); // it has never launched anything: its scrub set comes only from the API's secrets read
  h.world.store.secrets = async () => ({ mcp_token: TOKEN, grant_keys: { measurement: W.KEY_M }, override_env: null });
  h.world.appExits(wl, { final: false, returncode: 2, error: `store said 401 for ${KB_TOKEN}`, stop_reason: `holding ${KB_TOKEN}` });
  seen.length = 0;
  await takeover.reconcile().catch(() => undefined);
  const stored = JSON.stringify(h.world.rec.last_exit ?? {});
  assert.ok(!stored.includes(KB_TOKEN), "the token is stored");
  assert.ok(seen.every((scrub) => scrub === undefined), "a scrub that lacks the token was handed to the event tailer");
});

// B13
test("B13 only the run's own placeholder is taken for a secret's: the marker's text, another run's placeholder and a plain value are data", async () => {
  const manifest: AppManifestV1 = {
    ...MANIFEST,
    env: {
      ...MANIFEST.env,
      FROM_A_RUN_BEFORE: "[sealed override secret]", // the text the API's check uses, which a manifest may hold as a value
      OF_ANOTHER_RUN: appSecretOverridePlaceholder("run-2"),
      PLAIN: "a value",
    },
  };
  const world = new World(manifest);
  const runner = new AppRunner(RUN_ID, PLATFORM_KEY, { store: world.store, sandbox: world.sandbox, now: world.now, sleep: world.sleep, tickMs: 5000 });
  for (let i = 0; i < 6 && world.rec.state !== "running"; i++) await runner.reconcile();
  assert.equal(world.rec.state, "running", "the run starts: none of them is its own placeholder");
  assert.equal(world.starts[0]!.env.FROM_A_RUN_BEFORE, "[sealed override secret]");
  assert.equal(world.starts[0]!.env.OF_ANOTHER_RUN, appSecretOverridePlaceholder("run-2"));
  assert.equal(world.starts[0]!.env.PLAIN, "a value");
});
