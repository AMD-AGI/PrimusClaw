// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `MarketplaceDb.pluginUpdate(id, patch, { unchanged })` against a real PostgreSQL engine (PGlite): the row is written only while
 * the `resource` and `overridable` it names are what the caller's checks read.
 *
 * A plugin write that changes one of the two is checked against the other as stored (plugin-upsert-app-manifest.test.ts, S1 to S4).
 * Two such writes made at once, each checked against the old other half, could both land and leave the pair the check exists to
 * refuse: a manifest value for a variable the declaration marks secret. The guard is what stops the second.
 *
 * Coverage:
 *   G1 a write whose guard still holds is made, and what it did not name is left as it was
 *   G2 the guard compares JSON, not text: the key order of what the check read does not matter
 *   G3 a write whose guard no longer holds is not made, and the row is as the other write left it
 *   G4 two writes that each change one half, each checked against the old other half: the second is not made, in either order, and the
 *      pair that is left is one of the two a check passes
 *   G5 a write with no guard (or an empty one) is made as it always was, and a row that is gone is null with or without one
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";
import { PGlite } from "@electric-sql/pglite";

import { db, MarketplaceDb, type JsonObject } from "../src/infra/db.js";
import { secretDefaultIssues } from "../src/marketplace/plugin-overrides.js";

const ORDINARY = { env: { STORE_TOKEN: { maxLength: 64 } } };
const SECRET = { env: { STORE_TOKEN: { secret: true, maxLength: 64 } } };
const manifestOf = (env: Record<string, string>) => ({ app: { manifest: { name: "example-app", env } } });
const WITHOUT_DEFAULT = manifestOf({ KEEP: "1" });
const WITH_DEFAULT = manifestOf({ KEEP: "1", STORE_TOKEN: "a-default-in-the-manifest-01" });

describe("pluginUpdate under a guard on the half of the plugin a check read", () => {
  const pg = new PGlite();
  const real = db.query;
  let id = 0;

  before(async () => {
    await pg.exec(`
      CREATE TABLE plugins (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        resource JSONB NOT NULL DEFAULT '{}',
        overridable JSONB NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      )`);
    db.query = (async (text: string, params?: unknown[]) => {
      const r = await pg.query(text, params);
      return { rows: r.rows as unknown[], rowCount: r.affectedRows ?? null };
    }) as typeof db.query;
  });
  after(async () => {
    db.query = real;
    await pg.close();
  });
  beforeEach(async () => {
    id = Number(((await pg.query(
      "INSERT INTO plugins (name, resource, overridable) VALUES ('p', $1::jsonb, $2::jsonb) RETURNING id",
      [JSON.stringify(WITHOUT_DEFAULT), JSON.stringify(ORDINARY)],
    )).rows[0] as { id: number }).id);
  });

  const row = async (): Promise<JsonObject> => (await MarketplaceDb.pluginGetById(id, false))!;
  /** The pair as a check reads it: refused when the manifest holds a value for a variable the declaration marks secret. */
  const refusedPair = (r: JsonObject) => secretDefaultIssues((r.resource as { app?: { manifest?: unknown } }).app?.manifest, r.overridable).length > 0;

  // G1
  test("is made while the row still holds what the check read, and leaves the half it did not name alone", async () => {
    const read = await row();
    const out = await MarketplaceDb.pluginUpdate(id, { overridable: SECRET }, { unchanged: { resource: read.resource } });
    assert.ok(out, "the write was made");
    assert.deepEqual(out.overridable, SECRET);
    assert.deepEqual(out.resource, WITHOUT_DEFAULT);
    const both = await MarketplaceDb.pluginUpdate(id, { resource: WITH_DEFAULT }, { unchanged: { overridable: (await row()).overridable } });
    assert.ok(both);
    assert.deepEqual(both.resource, WITH_DEFAULT);
    assert.deepEqual(both.overridable, SECRET, "the declaration is as the first write left it");
  });

  // G2
  test("compares JSON: the key order of what the check read does not matter", async () => {
    const reordered = { app: { manifest: { env: { KEEP: "1" }, name: "example-app" } } };
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(WITHOUT_DEFAULT));
    const out = await MarketplaceDb.pluginUpdate(id, { overridable: SECRET }, { unchanged: { resource: reordered } });
    assert.ok(out, "a reordered copy is the same JSON");
    const other = await MarketplaceDb.pluginUpdate(id, { overridable: ORDINARY }, { unchanged: { resource: manifestOf({ KEEP: "2" }) } });
    assert.equal(other, null, "a different value is not");
  });

  // G3
  test("is not made when the half it read has changed, and the row is as the other write left it", async () => {
    const read = await row();
    await pg.query("UPDATE plugins SET resource = $1::jsonb WHERE id = $2", [JSON.stringify(WITH_DEFAULT), id]);
    const out = await MarketplaceDb.pluginUpdate(id, { overridable: SECRET, description: "later" }, { unchanged: { resource: read.resource } });
    assert.equal(out, null);
    const after = await row();
    assert.deepEqual(after.resource, WITH_DEFAULT);
    assert.deepEqual(after.overridable, ORDINARY);
    assert.equal(after.description, "", "none of the write's columns was changed");
  });

  // G4
  describe("two writes that each change one half", () => {
    // A puts a manifest value on the variable, checked against the declaration as it was (ordinary); B makes the variable secret,
    // checked against the manifest as it was (no value). Each passes its check alone.
    const writeA = (read: JsonObject) => MarketplaceDb.pluginUpdate(id, { resource: WITH_DEFAULT }, { unchanged: { overridable: read.overridable } });
    const writeB = (read: JsonObject) => MarketplaceDb.pluginUpdate(id, { overridable: SECRET }, { unchanged: { resource: read.resource } });

    test("the second is not made, A first", async () => {
      const read = await row();
      assert.ok(await writeA(read));
      assert.equal(await writeB(read), null);
      const left = await row();
      assert.deepEqual([left.resource, left.overridable], [WITH_DEFAULT, ORDINARY]);
      assert.equal(refusedPair(left), false);
    });

    test("the second is not made, B first", async () => {
      const read = await row();
      assert.ok(await writeB(read));
      assert.equal(await writeA(read), null);
      const left = await row();
      assert.deepEqual([left.resource, left.overridable], [WITHOUT_DEFAULT, SECRET]);
      assert.equal(refusedPair(left), false);
    });

    test("without the guard both land, and the pair is one a check refuses", async () => {
      assert.ok(await MarketplaceDb.pluginUpdate(id, { resource: WITH_DEFAULT }));
      assert.ok(await MarketplaceDb.pluginUpdate(id, { overridable: SECRET }));
      assert.equal(refusedPair(await row()), true, "what the guard prevents");
    });
  });

  // G5
  test("with no guard, or an empty one, is made as it always was; a row that is gone is null either way", async () => {
    assert.ok(await MarketplaceDb.pluginUpdate(id, { description: "a" }));
    assert.ok(await MarketplaceDb.pluginUpdate(id, { description: "b" }, { unchanged: {} }));
    assert.ok(await MarketplaceDb.pluginUpdate(id, { description: "c" }, { unchanged: undefined }));
    assert.equal((await row()).description, "c");
    await pg.query("UPDATE plugins SET deleted_at = NOW() WHERE id = $1", [id]);
    assert.equal(await MarketplaceDb.pluginUpdate(id, { description: "d" }), null);
    assert.equal(await MarketplaceDb.pluginUpdate(id, { description: "d" }, { unchanged: { resource: WITHOUT_DEFAULT } }), null);
  });
});
