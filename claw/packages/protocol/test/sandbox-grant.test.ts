// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The grant client: the attestation verifies, a replay without keys is discarded,
 * and an unknown revoke is success.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import {
  GRANT_AUDIENCE, GRANT_ISSUER, GRANT_KID, GRANT_KINDS, GrantCapsMissingError, GrantHttpError, GrantKeysMissingError, GrantSigner,
  SandboxGrantClient, buildSandboxGrant, grantWorkspaces, loadGrantSigner, type SandboxGrantMaterial,
} from "../src/sandbox-grant.js";
import { appGrantTemplates } from "../src/app-resources.js";
import { APP_MANIFEST_SCHEMA, validateAppManifest, type AppManifestV1 } from "../src/app-manifest.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const signer = loadGrantSigner(pem);
const NOW = new Date("2026-10-27T00:00:00.000Z");

const material = (): SandboxGrantMaterial => ({
  grantId: "gr-01arz3ndektsv4rrffq69g5fav",
  appRunId: "task-1",
  sessionId: "sess-1",
  userId: "user-1",
  userName: "ada",
  platformKey: "pk-1",
  workspaces: ["ws-b", "ws-a"],
  limits: { max_sandboxes: 4, max_gpus: 8, gpu_hours: 10, max_runtime_sec: 3600 },
  templates: [{ name: "runner", per_gpu_count: [1, 8], image: "img:1", data_plane: { mode: "sealed" } }],
  roles: { measurement: ["runner"], subrun: ["runner"] },
});

/** The grant caps the material sends, as the service echoes them. */
const CAPS = { maxSandboxes: 4, maxGpus: 8 };

function client(handler: (req: { method: string; url: string; body: unknown }) => { status: number; json?: unknown } | Promise<{ status: number; json?: unknown }>): SandboxGrantClient {
  const fetchImpl: typeof fetch = async (url, init) => {
    const answered = await handler({
      method: init?.method ?? "GET",
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(answered.json === undefined ? null : JSON.stringify(answered.json), { status: answered.status });
  };
  return new SandboxGrantClient({ signer, token: () => "tok", fetch: fetchImpl, now: () => NOW, baseUrl: "http://grant.local/internal/v1/grants" });
}

test("maxGpusPerSandbox covers override GPU counts and the largest cluster GPU total", () => {
  const m = material();
  m.templates = [
    { name: "runner", per_gpu_count: [1, 8], image: "img:1" },
    { name: "tuned", per_gpu_count: [1], image: "img:1", overrides: { resources: { gpuCounts: [0, 4, 12] } } },
    { name: "ray", per_gpu_count: [1], image: "img:1", cluster: { kind: "RayJob", roles: [
      { name: "head", replicas: 1, gpus: 8, cpu: "8", memory: "32Gi" },
      { name: "worker", replicas: 16, gpus: 8, gpuCounts: [4, 16], cpu: "8", memory: "32Gi" },
    ] } },
  ];
  m.roles = { measurement: ["runner", "tuned", "ray"] };
  assert.equal(buildSandboxGrant(m, NOW).claims.maxGpusPerSandbox, 8 * 1 + 16 * 16);
  m.templates = [m.templates[0], { name: "small", per_gpu_count: [1], image: "img:1", cluster: { kind: "RayJob", roles: [
    { name: "worker", replicas: 1, maxReplicas: 6, gpus: 2, cpu: "8", memory: "32Gi" },
  ] } }];
  m.roles = { measurement: ["runner", "small"] };
  assert.equal(buildSandboxGrant(m, NOW).claims.maxGpusPerSandbox, 12);
  m.templates = m.templates.slice(0, 1).concat([{ name: "tuned", per_gpu_count: [1], image: "img:1", overrides: { resources: { gpuCounts: [0, 4, 12] } } }]);
  m.roles = { measurement: ["runner", "tuned"] };
  assert.equal(buildSandboxGrant(m, NOW).claims.maxGpusPerSandbox, 12);
});

test("the attestation is ES256 and matches the issue body", () => {
  const built = buildSandboxGrant(material(), NOW);
  const token = signer.sign(built.claims, NOW);
  const [h, p, s] = token.split(".");
  const header = JSON.parse(Buffer.from(h!, "base64url").toString());
  const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
  assert.equal(header.kid, GRANT_KID);
  assert.equal(header.alg, "ES256");
  assert.equal(payload.iss, GRANT_ISSUER);
  assert.equal(payload.aud, GRANT_AUDIENCE);
  assert.equal(payload.jti, material().grantId);
  assert.equal(payload.sub, "user-1");
  // Kept in the order given: the first is where a grant sandbox goes by default.
  assert.deepEqual(payload.workspaces, ["ws-b", "ws-a"]);
  assert.deepEqual(payload.kinds, [...GRANT_KINDS]);
  assert.equal(payload.maxGpusPerSandbox, 8);
  assert.equal(payload.exp, NOW.getTime() / 1000 + 3600);
  const verify = createVerify("SHA256");
  verify.update(`${h}.${p}`);
  verify.end();
  assert.equal(verify.verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url")), true);
  assert.equal((built.body.expiresAt as string), new Date(NOW.getTime() + 3600 * 1000).toISOString());
  const roles = built.body.roles as Record<string, { maxSandboxes: number; maxGpus: number }>;
  assert.equal(roles.measurement.maxSandboxes, 4);
  assert.equal(roles.measurement.maxGpus, 8);
  assert.equal(roles.subrun.maxSandboxes, 4);
  assert.equal(roles.subrun.maxGpus, 8);
  assert.equal(roles.dev, undefined);
  assert.equal(built.body.maxSandboxes, 4);
  assert.equal(built.body.maxGpus, 8);
  const tpl = (built.body.templates as Array<{ spec: { data_plane: { mode: string } } }>)[0]!;
  assert.equal(tpl.spec.data_plane.mode, "sealed");
});

test("a template's resources and gpu.sharedMemory reach Agent Sandbox unchanged", () => {
  // The fields are Agent Sandbox's: the manifest accepts them, appGrantTemplates
  // and the grant body carry them through as the template spec, and nothing in
  // Claw reads, drops or rewrites them.
  const manifest: AppManifestV1 = {
    schema: APP_MANIFEST_SCHEMA, name: "measure", version: "1.0.0", container: { image: "img:1" },
    state_dir: "/state/${run_id}", command: ["run"],
    sandbox_templates: [
      { name: "ds-tp2", per_gpu_count: [2], fromImage: "img:1", resources: { requests: { cpu: "16", memory: "448Gi" } } },
      { name: "kimi-tp8", per_gpu_count: [8], fromImage: "img:1",
        resources: { requests: { cpu: "32", memory: "1792Gi" }, limits: { cpu: "32", memory: "1792Gi", "ephemeral-storage": "1Ti" } },
        gpu: { sharedMemory: "512Gi" } },
    ],
    sandbox_roles: { measurement: ["ds-tp2", "kimi-tp8"] },
  };
  assert.deepEqual(validateAppManifest(manifest), []);
  const templates = appGrantTemplates(manifest, { image: "img:1", sandboxWorkspace: "ws-a" });
  const built = buildSandboxGrant({ ...material(), templates, roles: manifest.sandbox_roles }, NOW);
  const wire = JSON.parse(JSON.stringify(built.body.templates)) as Array<{ name: string; perGpuCount: number[]; spec: Record<string, unknown> }>;
  assert.deepEqual(wire, [
    { name: "ds-tp2", perGpuCount: [2],
      spec: { fromImage: "img:1", resources: { requests: { cpu: "16", memory: "448Gi" } }, image: "img:1", workspace: "ws-a" } },
    { name: "kimi-tp8", perGpuCount: [8],
      spec: { fromImage: "img:1",
        resources: { requests: { cpu: "32", memory: "1792Gi" }, limits: { cpu: "32", memory: "1792Gi", "ephemeral-storage": "1Ti" } },
        gpu: { sharedMemory: "512Gi" }, image: "img:1", workspace: "ws-a" } },
  ]);
});

test("a role that is not declared is not issued", () => {
  assert.throws(() => buildSandboxGrant({ ...material(), roles: {} }, NOW), /no sandbox role/);
  assert.throws(() => buildSandboxGrant({ ...material(), platformKey: "" }, NOW), /platform key/);
});

test("201 returns the keys", async () => {
  const c = client(async (req) => {
    assert.equal(req.method, "POST");
    assert.equal((req.body as { attestation: string }).attestation.split(".").length, 3);
    return { status: 201, json: { grantId: material().grantId, keys: { measurement: "e2b_a", subrun: "e2b_b" }, ...CAPS } };
  });
  const issued = await c.issue(material());
  assert.equal(issued.keys.measurement, "e2b_a");
  assert.equal(issued.keys.subrun, "e2b_b");
});

test("keys without the sent caps revoke that id and fail", async () => {
  for (const answered of [{}, { maxSandboxes: 4 }, { maxSandboxes: 4, maxGpus: 2 }]) {
    const calls: string[] = [];
    const c = client(async (req) => {
      calls.push(req.method);
      if (req.method === "POST") return { status: 201, json: { keys: { measurement: "e2b_a" }, ...answered } };
      return { status: 200 };
    });
    await assert.rejects(() => c.issue(material()), (err: unknown) => err instanceof GrantCapsMissingError);
    assert.deepEqual(calls, ["POST", "DELETE"]);
  }
});

test("200 without keys revokes that id and fails", async () => {
  const calls: string[] = [];
  const c = client(async (req) => {
    calls.push(req.method);
    if (req.method === "POST") return { status: 200, json: { grantId: material().grantId } };
    assert.equal(req.method, "DELETE");
    assert.ok(req.url.endsWith(encodeURIComponent(material().grantId)));
    return { status: 200, json: { grantId: material().grantId } };
  });
  await assert.rejects(() => c.issue(material()), (err: unknown) => err instanceof GrantKeysMissingError);
  assert.deepEqual(calls, ["POST", "DELETE"]);
});

test("a lost response is retried once, and a second 200 without keys still revokes", async () => {
  let posts = 0;
  const methods: string[] = [];
  const c = client(async (req) => {
    methods.push(req.method);
    if (req.method === "POST") {
      posts += 1;
      if (posts === 1) throw new Error("socket hang up");
      return { status: 200, json: { grantId: material().grantId } };
    }
    return { status: 404 };
  });
  await assert.rejects(() => c.issue(material()), (err: unknown) => err instanceof GrantKeysMissingError);
  assert.equal(posts, 2);
  assert.deepEqual(methods, ["POST", "POST", "DELETE"]);
});

test("revoke of an unknown id succeeds, and extend sends a later exp", async () => {
  const seen: Array<{ method: string; exp?: number }> = [];
  const c = client(async (req) => {
    const token = (req.body as { attestation?: string } | undefined)?.attestation;
    const exp = token ? JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).exp as number : undefined;
    seen.push({ method: req.method, exp });
    if (req.method === "DELETE") return { status: 404 };
    if (req.method === "GET") return { status: 200, json: { state: "active", grantId: material().grantId } };
    return { status: 200, json: { expiresAt: "2026-10-27T02:00:00.000Z" } };
  });
  await c.revoke(material().grantId);
  assert.equal(await c.inspect(material().grantId), "active");
  const extended = await c.extend(material(), new Date("2026-10-27T02:00:00.000Z"));
  assert.equal(extended.expiresAt, "2026-10-27T02:00:00.000Z");
  assert.equal(seen.find((s) => s.method === "PATCH")!.exp, Date.parse("2026-10-27T02:00:00.000Z") / 1000);
  await assert.rejects(() => c.extend(material(), NOW), (err: unknown) => err instanceof GrantHttpError);
});

test("GET 404 is missing and a revoked copy stays revoked", async () => {
  const c = client(async (req) => {
    assert.equal(req.method, "GET");
    return req.url.endsWith("gone")
      ? { status: 404 }
      : { status: 200, json: { state: "revoked" } };
  });
  assert.equal(await c.inspect("gone"), "missing");
  assert.equal(await c.inspect("revoked"), "revoked");
});

test("a single declared role keeps the whole budget", () => {
  const built = buildSandboxGrant({ ...material(), roles: { measurement: ["runner"] } }, NOW);
  const roles = built.body.roles as Record<string, { maxSandboxes: number; maxGpus: number }>;
  assert.equal(roles.measurement.maxSandboxes, 4);
  assert.equal(roles.measurement.maxGpus, 8);
  assert.equal(roles.subrun, undefined);
  assert.equal(built.body.maxSandboxes, 4);
  assert.equal(built.body.maxGpus, 8);
});

test("every declared role shares the grant caps", () => {
  const built = buildSandboxGrant({
    ...material(),
    roles: { measurement: ["runner"], subrun: ["runner"], dev: ["runner"] },
  }, NOW);
  const roles = built.body.roles as Record<string, { maxSandboxes: number; maxGpus: number }>;
  for (const role of ["measurement", "subrun", "dev"]) {
    assert.equal(roles[role]!.maxSandboxes, 4, role);
    assert.equal(roles[role]!.maxGpus, 8, role);
  }
  assert.equal(built.body.maxSandboxes, 4);
  assert.equal(built.body.maxGpus, 8);
});

test("reissue of a 200 without keys revokes and posts once more", async () => {
  const methods: string[] = [];
  let posts = 0;
  const c = client(async (req) => {
    methods.push(req.method);
    if (req.method === "POST") {
      posts += 1;
      if (posts === 1) return { status: 200, json: { grantId: material().grantId } };
      return { status: 201, json: { keys: { measurement: "e2b_a", subrun: "e2b_b" }, ...CAPS } };
    }
    assert.equal(req.method, "DELETE");
    return { status: 200 };
  });
  const issued = await c.issue(material(), undefined, "reissue");
  assert.equal(issued.keys.measurement, "e2b_a");
  assert.deepEqual(methods, ["POST", "DELETE", "POST"]);
});

test("a second reissue without keys does not revoke again", async () => {
  const methods: string[] = [];
  const c = client(async (req) => {
    methods.push(req.method);
    if (req.method === "POST") return { status: 200, json: { grantId: material().grantId } };
    return { status: 200 };
  });
  await assert.rejects(() => c.issue(material(), undefined, "reissue"), (err: unknown) => err instanceof GrantKeysMissingError);
  assert.deepEqual(methods, ["POST", "DELETE", "POST"]);
});

test("a client is not opened without an explicit grant url", async () => {
  const { openSandboxGrantClient } = await import("../src/sandbox-grant.js");
  const prevKey = process.env.GRANT_SIGNING_KEY;
  const prevUrl = process.env.AGENT_SANDBOX_GRANT_URL;
  process.env.GRANT_SIGNING_KEY = pem;
  delete process.env.AGENT_SANDBOX_GRANT_URL;
  try {
    assert.equal(openSandboxGrantClient(), null);
    process.env.AGENT_SANDBOX_GRANT_URL = "http://grant.local/internal/v1/grants";
    assert.ok(openSandboxGrantClient());
  } finally {
    if (prevKey === undefined) delete process.env.GRANT_SIGNING_KEY;
    else process.env.GRANT_SIGNING_KEY = prevKey;
    if (prevUrl === undefined) delete process.env.AGENT_SANDBOX_GRANT_URL;
    else process.env.AGENT_SANDBOX_GRANT_URL = prevUrl;
  }
});

test("the signer rejects a non-EC key", () => {
  assert.throws(() => new GrantSigner(publicKey), /EC private key/);
});

test("issue returns the template names the response carries, and none when it carries none", async () => {
  const withNames = client(() => ({ status: 200, json: { keys: { measurement: "k" }, ...CAPS, templates: { measurement: ["r-runner-g1", "r-runner-g8"] } } }));
  assert.deepEqual((await withNames.issue(material())).templates, { measurement: ["r-runner-g1", "r-runner-g8"] });
  const without = client(() => ({ status: 200, json: { keys: { measurement: "k" }, ...CAPS } }));
  assert.equal((await without.issue(material())).templates, undefined);
});

// An app in pool-gpu, sandbox_workspace and the template in
// pool-gpu-2. The grant listed ["pool-gpu", "pool-gpu-2"] (sorted) and Agent
// Sandbox put both measurement sandboxes in the first one.
const hostedManifest = (templateWorkspace?: string): AppManifestV1 => ({
  schema: APP_MANIFEST_SCHEMA, name: "hosted", version: "1.0.0",
  container: {}, state_dir: "/state", command: ["run"],
  sandbox_templates: [{ name: "measurement", per_gpu_count: [1, 8], ...(templateWorkspace ? { workspace: templateWorkspace } : {}) }],
  sandbox_roles: { measurement: ["measurement"] },
});

test("the grant lists the sandbox workspace first, never the alphabetically first", () => {
  for (const templateWorkspace of ["pool-gpu-2", undefined]) {
    const templates = appGrantTemplates(hostedManifest(templateWorkspace), { image: "img:1", sandboxWorkspace: "pool-gpu-2" });
    assert.equal(templates[0]!.workspace, "pool-gpu-2");
    const workspaces = grantWorkspaces("pool-gpu", "pool-gpu-2", templates);
    assert.deepEqual(workspaces, ["pool-gpu-2", "pool-gpu"]);
    const built = buildSandboxGrant({ ...material(), workspaces, templates, roles: { measurement: ["measurement"] } }, NOW);
    assert.deepEqual((built.body.owner as { workspaces: string[] }).workspaces, ["pool-gpu-2", "pool-gpu"]);
    assert.deepEqual(built.claims.workspaces, ["pool-gpu-2", "pool-gpu"]);
  }
});

test("without a sandbox workspace the app workspace comes first; a template's own follows", () => {
  const templates = appGrantTemplates(hostedManifest("pool-gpu-2"), { image: "img:1", sandboxWorkspace: "pool-gpu" });
  assert.deepEqual(grantWorkspaces("pool-gpu", "pool-gpu", templates), ["pool-gpu", "pool-gpu-2"]);
  assert.deepEqual(grantWorkspaces("pool-gpu", null, []), ["pool-gpu"]);
  // A template's workspace is listed even when it sorts before both.
  assert.deepEqual(grantWorkspaces("zz-app", "yy-sbx", [{ name: "t", workspace: "aa-tpl" }]), ["yy-sbx", "aa-tpl", "zz-app"]);
});
