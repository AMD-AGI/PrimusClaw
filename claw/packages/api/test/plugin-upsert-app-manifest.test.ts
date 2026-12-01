// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A plugin write runs the app manifest's static checks, so a manifest an app
 * run would refuse (422 app_manifest_invalid) is never stored.
 *
 * The template host mounts and keys used to be checked only when an app run
 * was created: `POST /v1/plugins/upsert` stored a template with
 * `readOnly: false`, its own hostPath `volumes`, `hostPath: /etc` or a `..`
 * segment and answered 201. Whether a mount lies under a directory the
 * sandbox's workspace grants is still checked at app run, because the
 * workspace is only known then.
 *
 * Coverage:
 *   M1 a valid manifest with a read-only host mount is 201 and stored as sent
 *   M2 readOnly false, a template hostPath volume, /etc and a .. segment are each
 *      422 app_manifest_invalid naming the field, and nothing is written
 *   M3 a mount outside any workspace directory is stored (refused at app run)
 *   M4 an in-place upsert of an existing version is refused the same way
 *   M5 POST /v1/plugins, PATCH and new-version refuse it too; a PATCH without
 *      `resource` and a plugin without an app are not checked
 *   S1 a manifest `env` value for a variable the plugin's `overridable` declares secret is refused
 *      at every write that stores both (create, upsert, new version), as a launch refuses it,
 *      and a manifest or a declaration that does not meet it is stored
 *   S2 the two halves are read as the write leaves them: a write that changes one is checked
 *      against the other as stored (in-place upsert, PATCH, PUT, new version), one that changes
 *      neither is not checked
 *   S3 a declaration can still be fixed on a plugin whose stored manifest fails the manifest's own checks
 *   S4 an in-place write that changes one half is made only while the other half is what the check read (the row is written with
 *      `unchanged`): when it is not, PATCH, PUT and an in-place upsert answer 409 and a plugin that is gone still answers 404
 */
import test, { after, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";

import { MarketplaceDb, type JsonObject } from "../src/infra/db.js";
import { registerPluginRoutes } from "../src/routes/plugins.js";
import type { UserInfo } from "../src/auth/models.js";

const OWNER: UserInfo = { userId: "owner-user", userName: "owner", roles: [], platformKey: "", virtualKey: "" };
const IMAGE = "registry.example.invalid/probe@sha256:" + "0".repeat(64);

function template(over: JsonObject = {}): JsonObject {
  return {
    name: "probe",
    fromImage: IMAGE,
    resources: { requests: { cpu: "1", memory: "8Gi" }, limits: { cpu: "1", memory: "8Gi" } },
    workspaceStorage: "off",
    host_mounts: [{ hostPath: "/shared/team/jit-cache", readOnly: true }],
    ...over,
  };
}

function manifest(t: JsonObject = template()): JsonObject {
  return {
    schema: "claw.app-manifest/v1",
    name: "mount-probe",
    version: "0.1.0",
    container: { image: IMAGE, resources: { cpu: "2", memory: "8Gi" } },
    state_dir: "${USER_DATA_PATH}/.claw-apps/${run_id}",
    command: ["python3", "-c", "print(1)"],
    env_map: { run_id: "APP_RUN_ID", sandbox_templates: "APP_SANDBOX_TEMPLATES", sandbox_keys: { measurement: "APP_SANDBOX_KEY" } },
    sandbox_templates: [t],
    sandbox_roles: { measurement: ["probe"] },
  };
}

const resourceOf = (m: JsonObject): JsonObject => ({ app: { manifest: m } });

/** The probes of the registration evidence, each with the field its refusal names. */
const REFUSED: Array<[string, JsonObject, string]> = [
  ["readOnly false", template({ host_mounts: [{ hostPath: "/shared/team/jit-cache", readOnly: false }] }),
    "sandbox_templates[0].host_mounts[0].readOnly"],
  ["a template hostPath volume", template({ volumes: [{ name: "x", hostPath: { path: "/shared/team/jit-cache" } }] }),
    "sandbox_templates[0].volumes[0]"],
  ["hostPath /etc", template({ host_mounts: [{ hostPath: "/etc", readOnly: true }] }),
    "sandbox_templates[0].host_mounts[0].hostPath"],
  ["a .. segment", template({ host_mounts: [{ hostPath: "/shared/team/../team/jit-cache", readOnly: true }] }),
    "sandbox_templates[0].host_mounts[0].hostPath"],
  ["the workspace's storage left on", Object.fromEntries(Object.entries(template()).filter(([k]) => k !== "workspaceStorage")),
    "sandbox_templates[0].workspaceStorage"],
];

function pluginRow(over: JsonObject = {}): JsonObject {
  return {
    id: 7, name: "mount-probe", version: "1.0.0", description: "", images: [], tools: [], resource: resourceOf(manifest()),
    owner_user_id: OWNER.userId, author: "owner", is_public: false, status: "active",
    created_at: new Date(0), updated_at: new Date(0), ...over,
  };
}

/** A manifest that sets `env` values (a default for a variable, as a plugin author writes one). */
const manifestEnv = (env: Record<string, string>): JsonObject => ({ ...manifest(), env });
const STORE_TOKEN_DEFAULT = "kbt_default_in_the_manifest_01";
const ORDINARY = { env: { STORE_TOKEN: { maxLength: 64 } } };
const SECRET = { env: { STORE_TOKEN: { secret: true, maxLength: 64 } } };
const SECRET_ISSUE = {
  path: "env.STORE_TOKEN",
  reason: "the plugin declares this variable secret, so its manifest cannot hold a value for it: a launch gives it",
};

/** Stored plugins: a default for a variable declared ordinary (9), a declaration that is secret and no default (10), a manifest that fails its own checks (11). */
const STORED: Record<string, JsonObject> = {
  "keeps-default": pluginRow({ id: 9, name: "keeps-default", resource: resourceOf(manifestEnv({ STORE_TOKEN: STORE_TOKEN_DEFAULT })), overridable: ORDINARY }),
  "declares-secret": pluginRow({ id: 10, name: "declares-secret", resource: resourceOf(manifestEnv({ KEEP: "1" })), overridable: SECRET }),
  "bad-manifest": pluginRow({
    id: 11, name: "bad-manifest", overridable: ORDINARY,
    resource: resourceOf(manifest(template({ host_mounts: [{ hostPath: "/shared/team/jit-cache", readOnly: false }] }))),
  }),
};

describe("plugin writes check the app manifest before storing it", () => {
  let app: FastifyInstance;
  const writes: Array<{ op: string; payload: JsonObject; unchanged?: unknown }> = [];
  /** Plays a concurrent write: while set, a row that is written under a guard has changed since the check, and is not written. */
  let guardedRowChanged = false;
  const saved: Partial<typeof MarketplaceDb> = {};
  const stub = <K extends keyof typeof MarketplaceDb>(k: K, f: unknown) => {
    if (!(k in saved)) (saved as Record<string, unknown>)[k] = MarketplaceDb[k];
    (MarketplaceDb as Record<string, unknown>)[k] = f;
  };

  before(async () => {
    stub("pluginsActiveByName", async (name: string) => (name === "mount-probe" ? [pluginRow()] : STORED[name] ? [STORED[name]] : []));
    stub("pluginUpdate", async (id: number, patch: JsonObject, opts?: { unchanged?: unknown }) => {
      if (guardedRowChanged && opts?.unchanged) return null;
      writes.push({ op: "update", payload: patch, unchanged: opts?.unchanged });
      return pluginRow({ id, ...patch });
    });
    stub("pluginInsert", async (payload: JsonObject) => {
      writes.push({ op: "insert", payload });
      return pluginRow({ ...payload, id: 8 });
    });
    stub("pluginGetById", async (id: number) => (id === 7 ? pluginRow() : Object.values(STORED).find((r) => r.id === id) ?? null));
    app = Fastify();
    app.addHook("onRequest", async (req) => { (req as unknown as { user: unknown }).user = OWNER; });
    await registerPluginRoutes(app);
    await app.ready();
  });
  after(async () => {
    Object.assign(MarketplaceDb, saved);
    await app?.close();
  });
  beforeEach(() => { writes.length = 0; guardedRowChanged = false; });

  const upsert = (name: string, version: string, m: JsonObject) => app.inject({
    method: "POST", url: "/v1/plugins/upsert", payload: { name, version, resource: resourceOf(m) },
  });

  function assertRefused(res: { statusCode: number; body: string; json: () => JsonObject }, field: string): void {
    assert.equal(res.statusCode, 422, res.body);
    const body = res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, "app_manifest_invalid");
    const paths = (body.issues as Array<{ path: string }>).map((i) => i.path);
    assert.ok(paths.includes(field), `expected an issue at ${field}, got ${JSON.stringify(paths)}`);
    assert.deepEqual(writes, [], "nothing is written");
  }

  // M1
  test("stores a valid manifest with a read-only host mount", async () => {
    const res = await upsert("fresh-probe", "0.1.0", manifest());
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].payload.resource, resourceOf(manifest()));
  });

  // M2
  for (const [what, t, field] of REFUSED) {
    test(`refuses ${what} at upsert with 422`, async () => {
      assertRefused(await upsert("fresh-probe", "0.1.0", manifest(t)), field);
    });
  }

  // M3
  test("stores a mount outside the workspace: that is refused at app run", async () => {
    const t = template({ host_mounts: [{ hostPath: "/data/hosting-probe", readOnly: true }] });
    const res = await upsert("fresh-probe", "0.1.0", manifest(t));
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(writes.length, 1);
  });

  // M4
  test("refuses an in-place upsert and a new version of an existing plugin", async () => {
    const [, t, field] = REFUSED[0];
    assertRefused(await upsert("mount-probe", "1.0.0", manifest(t)), field);
    assertRefused(await upsert("mount-probe", "2.0.0", manifest(t)), field);
  });

  // M5
  test("refuses it on POST /v1/plugins, PATCH and new-version", async () => {
    const [, t, field] = REFUSED[2];
    const resource = resourceOf(manifest(t));
    assertRefused(await app.inject({
      method: "POST", url: "/v1/plugins", payload: { name: "fresh-probe", version: "0.1.0", resource },
    }), field);
    assertRefused(await app.inject({ method: "PATCH", url: "/v1/plugins/7", payload: { resource } }), field);
    assertRefused(await app.inject({ method: "PUT", url: "/v1/plugins/7", payload: { resource } }), field);
    assertRefused(await app.inject({
      method: "POST", url: "/v1/plugins/7/new-version", payload: { name: "mount-probe", version: "3.0.0", resource },
    }), field);
  });

  test("does not check a PATCH without resource or a plugin without an app", async () => {
    const patched = await app.inject({ method: "PATCH", url: "/v1/plugins/7", payload: { description: "x" } });
    assert.equal(patched.statusCode, 200, patched.body);
    const noApp = await app.inject({
      method: "POST", url: "/v1/plugins/upsert", payload: { name: "tools-only", version: "1.0.0", resource: { mcp: {} } },
    });
    assert.equal(noApp.statusCode, 201, noApp.body);
    const appWithoutManifest = await app.inject({
      method: "POST", url: "/v1/plugins/upsert", payload: { name: "tools-only", version: "1.0.0", resource: { app: {} } },
    });
    assert.equal(appWithoutManifest.statusCode, 422, appWithoutManifest.body);
  });
  // S1
  describe("a manifest value for a variable the declaration marks secret", () => {
    const refusedWithIssue = (res: { statusCode: number; body: string; json: () => JsonObject }) => {
      assert.equal(res.statusCode, 422, res.body);
      const body = res.json();
      assert.equal(body.error, "app_manifest_invalid");
      assert.deepEqual(body.issues, [SECRET_ISSUE]);
      assert.ok(!res.body.includes(STORE_TOKEN_DEFAULT), "the refusal does not repeat the value");
      assert.deepEqual(writes, [], "nothing is written");
    };
    const stored = (res: { statusCode: number; body: string }, code: number = 201) => {
      assert.equal(res.statusCode, code, res.body);
      assert.equal(writes.length, 1, "the write went through");
    };
    const withEnv = { resource: resourceOf(manifestEnv({ STORE_TOKEN: STORE_TOKEN_DEFAULT })) };
    const withoutEnv = { resource: resourceOf(manifestEnv({ KEEP: "1" })) };

    test("is refused at create and at the upsert of a new plugin, and stored once it does not meet it", async () => {
      const upsert = (payload: JsonObject) => app.inject({ method: "POST", url: "/v1/plugins/upsert", payload: { name: "fresh-secret", version: "0.1.0", ...payload } });
      const create = (payload: JsonObject) => app.inject({ method: "POST", url: "/v1/plugins", payload: { name: "fresh-secret", version: "0.1.0", ...payload } });
      refusedWithIssue(await upsert({ ...withEnv, overridable: SECRET }));
      refusedWithIssue(await create({ ...withEnv, overridable: SECRET }));
      // The same plugin without the value, with the variable declared ordinary, or with another variable's value is stored.
      stored(await upsert({ ...withoutEnv, overridable: SECRET }));
      writes.length = 0;
      stored(await create({ ...withoutEnv, overridable: SECRET }));
      writes.length = 0;
      stored(await upsert({ ...withEnv, overridable: ORDINARY }));
      writes.length = 0;
      stored(await create({ ...withEnv }));
      writes.length = 0;
      stored(await upsert({ resource: resourceOf(manifestEnv({ OTHER: "x" })), overridable: SECRET }));
      writes.length = 0;
      // A secret declaration on a plugin that has no app has no manifest to hold a value.
      stored(await upsert({ resource: { mcp: {} }, overridable: SECRET }));
    });

    // S2
    test("is refused when a write changes one half and the stored other half meets it", async () => {
      const upsert = (name: string, version: string, payload: JsonObject) => app.inject({ method: "POST", url: "/v1/plugins/upsert", payload: { name, version, ...payload } });
      // In place: the declaration alone is made secret over a manifest that holds a value; the manifest alone gets a value for a secret.
      refusedWithIssue(await upsert("keeps-default", "1.0.0", { overridable: SECRET }));
      refusedWithIssue(await upsert("declares-secret", "1.0.0", withEnv));
      // A new version of the stored plugin is the same pair.
      refusedWithIssue(await upsert("keeps-default", "2.0.0", { overridable: SECRET }));
      refusedWithIssue(await upsert("declares-secret", "2.0.0", withEnv));
      // Both changed together, the pair is fine; a write that names neither is not checked.
      stored(await upsert("keeps-default", "1.0.0", { overridable: SECRET, ...withoutEnv }), 200);
      writes.length = 0;
      stored(await upsert("declares-secret", "1.0.0", { description: "again" }), 200);
      writes.length = 0;
      stored(await upsert("declares-secret", "1.0.0", { overridable: SECRET }), 200);
      writes.length = 0;
      stored(await upsert("keeps-default", "3.0.0", { overridable: SECRET, ...withoutEnv }));
    });

    test("is refused on PATCH, PUT and new-version by the same rule", async () => {
      for (const method of ["PATCH", "PUT"] as const) {
        refusedWithIssue(await app.inject({ method, url: "/v1/plugins/9", payload: { overridable: SECRET } }));
        refusedWithIssue(await app.inject({ method, url: "/v1/plugins/10", payload: withEnv }));
        refusedWithIssue(await app.inject({ method, url: "/v1/plugins/10", payload: { ...withEnv, overridable: SECRET } }));
        stored(await app.inject({ method, url: "/v1/plugins/9", payload: { overridable: SECRET, ...withoutEnv } }), 200);
        writes.length = 0;
        stored(await app.inject({ method, url: "/v1/plugins/10", payload: { overridable: ORDINARY, ...withEnv } }), 200);
        writes.length = 0;
        stored(await app.inject({ method, url: "/v1/plugins/9", payload: { description: "x" } }), 200);
        writes.length = 0;
        stored(await app.inject({ method, url: "/v1/plugins/10", payload: { overridable: SECRET } }), 200);
        writes.length = 0;
      }
      const newVersion = (id: number, name: string, payload: JsonObject) => app.inject({
        method: "POST", url: `/v1/plugins/${id}/new-version`, payload: { name, version: "4.0.0", ...payload },
      });
      refusedWithIssue(await newVersion(9, "keeps-default", { overridable: SECRET }));
      refusedWithIssue(await newVersion(10, "declares-secret", withEnv));
      stored(await newVersion(9, "keeps-default", { overridable: SECRET, ...withoutEnv }));
      writes.length = 0;
      stored(await newVersion(10, "declares-secret", {}));
    });

    // S4
    test("is written only while the other half is what the check read", async () => {
      const guardOf = () => writes.map((w) => w.unchanged);
      // One half changed: the row must still hold the other as it was read. Both, or neither of them: no guard is needed.
      for (const method of ["PATCH", "PUT"] as const) {
        stored(await app.inject({ method, url: "/v1/plugins/9", payload: { overridable: SECRET, ...withoutEnv } }), 200);
        assert.deepEqual(guardOf(), [undefined], "both halves named: nothing of the row is read, so nothing is guarded");
        writes.length = 0;
        stored(await app.inject({ method, url: "/v1/plugins/9", payload: { description: "x" } }), 200);
        assert.deepEqual(guardOf(), [undefined], "neither named: nothing is checked, nothing is guarded");
        writes.length = 0;
      }
      await app.inject({ method: "PATCH", url: "/v1/plugins/9", payload: { overridable: ORDINARY } });
      await app.inject({ method: "PATCH", url: "/v1/plugins/10", payload: withoutEnv });
      await app.inject({ method: "POST", url: "/v1/plugins/upsert", payload: { name: "keeps-default", version: "1.0.0", overridable: ORDINARY } });
      assert.deepEqual(guardOf(), [
        { resource: STORED["keeps-default"]!.resource },
        { overridable: STORED["declares-secret"]!.overridable },
        { resource: STORED["keeps-default"]!.resource },
      ]);
      writes.length = 0;

      // The half the check read has changed since: the write is not made, and it is a conflict, not a refusal of the plugin.
      guardedRowChanged = true;
      for (const method of ["PATCH", "PUT"] as const) {
        const res = await app.inject({ method, url: "/v1/plugins/9", payload: { overridable: ORDINARY } });
        assert.equal(res.statusCode, 409, res.body);
        assert.equal(res.json().error, "conflict");
        const resourceOnly = await app.inject({ method, url: "/v1/plugins/10", payload: withoutEnv });
        assert.equal(resourceOnly.statusCode, 409, resourceOnly.body);
      }
      const upsert = await app.inject({ method: "POST", url: "/v1/plugins/upsert", payload: { name: "keeps-default", version: "1.0.0", overridable: ORDINARY } });
      assert.equal(upsert.statusCode, 409, upsert.body);
      assert.equal(upsert.json().error, "conflict");
      assert.deepEqual(writes, [], "nothing is written");
      // A write that is not guarded is not held up by it.
      stored(await app.inject({ method: "PATCH", url: "/v1/plugins/9", payload: { description: "x" } }), 200);
      writes.length = 0;
      stored(await app.inject({ method: "PATCH", url: "/v1/plugins/9", payload: { overridable: ORDINARY, ...withEnv } }), 200);
    });

    // S3
    test("does not stop a declaration from being fixed on a plugin whose stored manifest fails the manifest's own checks", async () => {
      for (const method of ["PATCH", "PUT"] as const) {
        stored(await app.inject({ method, url: "/v1/plugins/11", payload: { overridable: SECRET } }), 200);
        writes.length = 0;
      }
      // The manifest's own refusal is unchanged when its resource is sent.
      const res = await app.inject({ method: "PATCH", url: "/v1/plugins/11", payload: { resource: STORED["bad-manifest"]!.resource, overridable: SECRET } });
      assert.equal(res.statusCode, 422, res.body);
      assert.deepEqual(writes, []);
      // A manifest that fails its checks and holds a value for a secret reports both.
      const both = await app.inject({
        method: "POST", url: "/v1/plugins",
        payload: { name: "both", version: "1", overridable: SECRET, resource: resourceOf({ ...manifestEnv({ STORE_TOKEN: STORE_TOKEN_DEFAULT }), sandbox_templates: [template({ host_mounts: [{ hostPath: "/etc", readOnly: true }] })] }) },
      });
      assert.equal(both.statusCode, 422, both.body);
    });
  });
});
