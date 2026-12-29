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
  catalogWeakensBuiltIn,
  loadEffectiveToolCatalog,
  parseToolCatalogFile,
  resetToolCatalogLoadCacheForTest,
  toolCatalogProblems,
} from "../src/index.js";

function serializeCatalog(catalog: typeof TOOL_CATALOG) {
  const out: Record<string, unknown> = {};
  for (const [server, entry] of Object.entries(catalog)) {
    const next: Record<string, unknown> = {
      listedAt: entry.listedAt,
      tools: entry.tools,
      reviewed: entry.reviewed,
    };
    if (entry.askFirst) next.askFirst = entry.askFirst;
    if (entry.releasable) next.releasable = entry.releasable;
    if (entry.notForRouter) next.notForRouter = entry.notForRouter;
    out[server] = next;
  }
  return out;
}

function fullCatalogWithOpsRead() {
  const raw = serializeCatalog(TOOL_CATALOG) as Record<string, {
    listedAt: string;
    tools: Record<string, { readOnlyHint?: boolean; destructiveHint?: boolean }>;
    reviewed: Record<string, string>;
    notForRouter?: Record<string, string>;
  }>;
  raw.safe.tools = {
    ...raw.safe.tools,
    cluster_ops_read: { readOnlyHint: true },
    node_ops_read: { readOnlyHint: true },
  };
  raw.safe.notForRouter = {
    ...(raw.safe.notForRouter ?? {}),
    cluster_ops_read: "ops-agent worker read: not for the assistant router",
    node_ops_read: "ops-agent worker read: not for the assistant router",
  };
  return raw;
}

test("parseToolCatalogFile accepts a full catalog and refuses a bad shape", () => {
  const parsed = parseToolCatalogFile(fullCatalogWithOpsRead());
  assert.equal(catalogClassOf("safe", "cluster_ops_read", parsed), "read");
  assert.equal(catalogClassOf("safe", "workload_get", parsed), "read");
  assert.throws(() => parseToolCatalogFile([]));
  assert.throws(() => parseToolCatalogFile({ safe: { tools: {} } }));
  assert.throws(() => parseToolCatalogFile({ safe: { listedAt: "x", tools: { a: "read" }, reviewed: {} } }));
  assert.throws(() => parseToolCatalogFile({
    ...serializeCatalog(TOOL_CATALOG),
    safe: {
      ...serializeCatalog(TOOL_CATALOG).safe as object,
      tools: { ...(serializeCatalog(TOOL_CATALOG).safe as { tools: object }).tools, "*": { readOnlyHint: true } },
    },
  }), /wildcard/);
});

test("catalogWeakensBuiltIn catches demoted writes, new releasable, dropped server and notForRouter", () => {
  const demoted = structuredClone(serializeCatalog(TOOL_CATALOG)) as ReturnType<typeof fullCatalogWithOpsRead>;
  demoted.safe.tools.node_reboot = { readOnlyHint: true };
  delete demoted.safe.reviewed.node_reboot;
  const demotedParsed = parseToolCatalogFile(demoted);
  assert.ok(catalogWeakensBuiltIn(demotedParsed).some((p) => p.tool === "node_reboot"));

  const withRel = parseToolCatalogFile({
    ...serializeCatalog(TOOL_CATALOG),
    safe: {
      ...serializeCatalog(TOOL_CATALOG).safe,
      releasable: { node_reboot: "must not newly release a built-in write" },
    },
  });
  assert.ok(catalogWeakensBuiltIn(withRel).some((p) => p.tool === "node_reboot" && p.problem.includes("releasable")));

  const noPulse = { ...serializeCatalog(TOOL_CATALOG) };
  delete noPulse.pulse;
  assert.ok(catalogWeakensBuiltIn(parseToolCatalogFile(noPulse)).some((p) => p.server === "pulse"));

  const noNfr = structuredClone(serializeCatalog(TOOL_CATALOG)) as ReturnType<typeof fullCatalogWithOpsRead>;
  delete noNfr.safe.notForRouter;
  assert.ok(catalogWeakensBuiltIn(parseToolCatalogFile(noNfr)).some((p) => p.problem.includes("notForRouter")));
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

  const partial = path.join(dir, "partial.json");
  fs.writeFileSync(partial, JSON.stringify({
    safe: { listedAt: "2026-12-29", tools: { cluster_ops_read: { readOnlyHint: true } }, reviewed: {} },
  }));
  resetToolCatalogLoadCacheForTest();
  assert.equal(loadEffectiveToolCatalog(partial), TOOL_CATALOG, "partial catalog weakens built-in writes");
});

test("loadEffectiveToolCatalog replaces with a full valid catalog and keeps last good on bad reload", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-catalog-"));
  const file = path.join(dir, "catalog.json");
  fs.writeFileSync(file, JSON.stringify(fullCatalogWithOpsRead()));
  resetToolCatalogLoadCacheForTest();
  const first = loadEffectiveToolCatalog(file);
  assert.notEqual(first, TOOL_CATALOG);
  assert.equal(catalogClassOf("safe", "cluster_ops_read", first), "read");
  assert.equal(catalogClassOf("safe", "node_ops_read", first), "read");
  assert.equal(catalogClassOf("safe", "workload_delete", first), "write");
  assert.equal(toolCatalogProblems(first).length, 0);

  const cached = loadEffectiveToolCatalog(file);
  assert.equal(cached, first);

  const next = fullCatalogWithOpsRead();
  next.safe.tools.brand_new_read = { readOnlyHint: true };
  next.safe.notForRouter = {
    ...(next.safe.notForRouter ?? {}),
    brand_new_read: "test-only",
  };
  const later = new Date(Date.now() + 2000);
  fs.writeFileSync(file, JSON.stringify(next));
  fs.utimesSync(file, later, later);
  const second = loadEffectiveToolCatalog(file);
  assert.equal(catalogClassOf("safe", "brand_new_read", second), "read");

  const later2 = new Date(Date.now() + 4000);
  fs.writeFileSync(file, "{not json");
  fs.utimesSync(file, later2, later2);
  const kept = loadEffectiveToolCatalog(file);
  assert.equal(catalogClassOf("safe", "brand_new_read", kept), "read", "bad reload keeps last accepted catalog");
});
