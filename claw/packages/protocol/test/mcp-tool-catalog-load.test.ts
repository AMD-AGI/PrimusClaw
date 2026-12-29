// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  TOOL_CATALOG,
  catalogClassOf,
  loadEffectiveToolCatalog,
  mergeToolCatalog,
  parseToolCatalogOverlay,
  resetToolCatalogLoadCacheForTest,
} from "../src/index.js";

test("mergeToolCatalog adds overlay tools without dropping built-in ones", () => {
  const merged = mergeToolCatalog(TOOL_CATALOG, {
    safe: {
      listedAt: "2026-12-29",
      tools: {
        cluster_ops_read: { readOnlyHint: true },
        node_ops_read: { readOnlyHint: true },
      },
    },
  });
  assert.equal(catalogClassOf("safe", "cluster_ops_read", merged), "read");
  assert.equal(catalogClassOf("safe", "node_ops_read", merged), "read");
  assert.equal(catalogClassOf("safe", "workload_get", merged), "read");
  assert.equal(catalogClassOf("safe", "workload_delete", merged), "write");
  assert.equal(catalogClassOf("safe", "cluster_ops_read", TOOL_CATALOG), null);
});

test("parseToolCatalogOverlay refuses a bad shape", () => {
  assert.throws(() => parseToolCatalogOverlay([]));
  assert.throws(() => parseToolCatalogOverlay({ safe: { tools: { x: "read" } } }));
  assert.throws(() => parseToolCatalogOverlay({ safe: { reviewed: { x: "maybe" } } }));
});

test("loadEffectiveToolCatalog falls back when the file is absent or invalid", () => {
  resetToolCatalogLoadCacheForTest();
  assert.equal(loadEffectiveToolCatalog(""), TOOL_CATALOG);
  assert.equal(loadEffectiveToolCatalog("/no/such/mcp-tool-catalog.json"), TOOL_CATALOG);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-catalog-"));
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{not json");
  resetToolCatalogLoadCacheForTest();
  assert.equal(loadEffectiveToolCatalog(bad), TOOL_CATALOG);
});

test("loadEffectiveToolCatalog merges a valid overlay and re-reads on mtime change", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-catalog-"));
  const file = path.join(dir, "overlay.json");
  fs.writeFileSync(file, JSON.stringify({
    safe: {
      listedAt: "2026-12-29",
      tools: { cluster_ops_read: { readOnlyHint: true }, node_ops_read: { readOnlyHint: true } },
    },
  }));
  resetToolCatalogLoadCacheForTest();
  const first = loadEffectiveToolCatalog(file);
  assert.equal(catalogClassOf("safe", "cluster_ops_read", first), "read");
  assert.equal(catalogClassOf("safe", "node_ops_read", first), "read");

  const cached = loadEffectiveToolCatalog(file);
  assert.equal(cached, first);

  const later = new Date(Date.now() + 2000);
  fs.writeFileSync(file, JSON.stringify({
    safe: { tools: { cluster_ops_read: { readOnlyHint: true }, brand_new_read: { readOnlyHint: true } } },
  }));
  fs.utimesSync(file, later, later);
  const second = loadEffectiveToolCatalog(file);
  assert.equal(catalogClassOf("safe", "brand_new_read", second), "read");
  assert.equal(catalogClassOf("safe", "node_ops_read", second), null);
});
