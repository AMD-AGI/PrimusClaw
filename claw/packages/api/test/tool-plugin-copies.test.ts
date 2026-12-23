// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A plugin's `tools` entries may carry a copy of each tool (`name`, `type`,
 * `description`, `config`). Changing the tool rewrites those copies with the row.
 *
 * Against a real Postgres whose schema `initDb` built (skipped, and printed as
 * skipped, without DATABASE_URL).
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, type AdmissionCluster } from "./support/admission-cluster.js";

const skip = postgresSkipReason();
const OWNER = { userId: "u1", userName: "u1", roles: ["default"] };

describe("plugin copies of a tool against Postgres", { skip }, () => {
  let h: AdmissionCluster;
  let app: FastifyInstance;
  let user = OWNER;
  const q = (text: string, params: unknown[] = []) => h.app.db.db.query(text, params);
  const addTool = async (name: string) =>
    Number(((await q(
      `INSERT INTO tools (type, name, version, description, config, owner_user_id)
       VALUES ('mcp', $1, '1', 'old', '{"scope":"hands"}'::jsonb, 'u1') RETURNING id`,
      [name],
    )).rows[0] as { id: string }).id);
  const addPlugin = async (name: string, tools: unknown, owner = "u1") =>
    Number(((await q(
      "INSERT INTO plugins (name, version, owner_user_id, tools) VALUES ($1, '1', $2, $3::jsonb) RETURNING id",
      [name, owner, JSON.stringify(tools)],
    )).rows[0] as { id: string }).id);
  const stored = async (id: number) => ((await q("SELECT tools FROM plugins WHERE id = $1", [id])).rows[0] as any).tools;
  const copy = (id: number, name: string) =>
    ({ id, type: "mcp", version: "1", name, description: "old", config: { scope: "hands" } });
  const patch = (id: number, payload: object) => app.inject({ method: "PATCH", url: `/v1/tools/${id}`, payload });

  before(async () => {
    h = await startAdmissionCluster({});
    app = Fastify();
    app.addHook("onRequest", async (req) => { (req as any).user = user; });
    await (await import("../src/routes/plugins.js")).registerPluginRoutes(app);
    await app.ready();
  });
  after(async () => { await app?.close(); await h?.stop(); });
  beforeEach(async () => {
    user = OWNER;
    await q("TRUNCATE plugins, tools");
  });

  test("PATCH rewrites the copies, keeping order, other entries and the shape of each entry", async () => {
    const a = await addTool("a");
    const b = await addTool("b");
    const full = await addPlugin("full", [copy(b, "b"), copy(a, "a")]);
    const foreign = await addPlugin("foreign", [copy(a, "a")], "u2");
    const bare = await addPlugin("bare", [{ id: a, type: "mcp", version: "1" }]);
    const gone = await addPlugin("gone", [copy(a, "a")]);
    await q("UPDATE plugins SET deleted_at = NOW() WHERE id = $1", [gone]);
    // Nothing validates the column's shape on write; such a row must not fail the change.
    const odd = await addPlugin("odd", { id: a });

    const res = await patch(a, { description: "new", config: { scope: "backend" } });
    assert.equal(res.statusCode, 200, res.body);

    const fresh = { ...copy(a, "a"), description: "new", config: { scope: "backend" } };
    assert.deepEqual(await stored(full), [copy(b, "b"), fresh]);
    assert.deepEqual(await stored(foreign), [fresh]);
    assert.deepEqual(await stored(bare), [{ id: a, type: "mcp", version: "1" }]);
    assert.deepEqual(await stored(gone), [copy(a, "a")]);
    assert.deepEqual(await stored(odd), { id: a });
    // The lookup DAG admission and script task dispatch take a step's scope from.
    const { resolveToolMeta } = await import("../src/tasks/dags/admission.js");
    assert.equal((await resolveToolMeta("a", full)).scope, "backend");
  });

  test("a refused PATCH leaves the copies alone", async () => {
    const a = await addTool("a");
    const p = await addPlugin("p", [copy(a, "a")]);
    user = { userId: "u2", userName: "u2", roles: ["default"] };
    const res = await patch(a, { description: "new" });
    assert.equal(res.statusCode, 403, res.body);
    assert.deepEqual(await stored(p), [copy(a, "a")]);
  });
});
