// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Optional on-disk overlay for TOOL_CATALOG (ConfigMap / PLATFORM_DEFAULTS_FILE style).
 * Unset, missing, unreadable or invalid file → built-in catalog only. Re-read on mtime change.
 */

import fs from "node:fs";

import { TOOL_CATALOG, type ServerCatalog, type ToolCatalog, type ToolClass, type ToolHints } from "./mcp-tool-catalog.js";

export type ToolCatalogOverlay = Readonly<Record<string, Partial<ServerCatalog> & { tools?: Readonly<Record<string, ToolHints>> }>>;

let cache: { file: string; mtimeMs: number; value: ToolCatalog } | null = null;

/** Merge overlay servers into the built-in catalog (tools / reviewed / askFirst / releasable / notForRouter). */
export function mergeToolCatalog(base: ToolCatalog, overlay: ToolCatalogOverlay): ToolCatalog {
  const out: Record<string, ServerCatalog> = { ...base };
  for (const [server, partial] of Object.entries(overlay)) {
    if (!partial || typeof partial !== "object") continue;
    const prev = out[server];
    const tools = { ...(prev?.tools ?? {}), ...(partial.tools ?? {}) };
    const reviewed = { ...(prev?.reviewed ?? {}), ...(partial.reviewed ?? {}) };
    const next: ServerCatalog = {
      listedAt: typeof partial.listedAt === "string" && partial.listedAt.trim() ? partial.listedAt.trim() : (prev?.listedAt ?? ""),
      tools,
      reviewed,
    };
    const askFirst = { ...(prev?.askFirst ?? {}), ...(partial.askFirst ?? {}) };
    const releasable = { ...(prev?.releasable ?? {}), ...(partial.releasable ?? {}) };
    const notForRouter = { ...(prev?.notForRouter ?? {}), ...(partial.notForRouter ?? {}) };
    if (Object.keys(askFirst).length) next.askFirst = askFirst;
    if (Object.keys(releasable).length) next.releasable = releasable;
    if (Object.keys(notForRouter).length) next.notForRouter = notForRouter;
    out[server] = next;
  }
  return out;
}

/** Parse a JSON overlay object; throws on a shape that cannot be merged safely. */
export function parseToolCatalogOverlay(raw: unknown): ToolCatalogOverlay {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("tool catalog overlay must be a JSON object of servers");
  }
  const out: Record<string, Partial<ServerCatalog> & { tools?: Record<string, ToolHints> }> = {};
  for (const [server, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!server.trim()) throw new Error("tool catalog overlay has an empty server name");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`tool catalog overlay server ${server} must be an object`);
    }
    const v = value as Record<string, unknown>;
    const entry: Partial<ServerCatalog> & { tools?: Record<string, ToolHints> } = {};
    if (v.listedAt !== undefined) {
      if (typeof v.listedAt !== "string") throw new Error(`tool catalog overlay ${server}.listedAt must be a string`);
      entry.listedAt = v.listedAt;
    }
    if (v.tools !== undefined) entry.tools = parseHintsMap(server, "tools", v.tools);
    if (v.reviewed !== undefined) entry.reviewed = parseClassMap(server, "reviewed", v.reviewed);
    if (v.askFirst !== undefined) entry.askFirst = parseStringMap(server, "askFirst", v.askFirst);
    if (v.releasable !== undefined) entry.releasable = parseStringMap(server, "releasable", v.releasable);
    if (v.notForRouter !== undefined) entry.notForRouter = parseStringMap(server, "notForRouter", v.notForRouter);
    out[server] = entry;
  }
  return out;
}

function parseHintsMap(server: string, field: string, raw: unknown): Record<string, ToolHints> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`tool catalog overlay ${server}.${field} must be an object`);
  }
  const out: Record<string, ToolHints> = {};
  for (const [tool, hints] of Object.entries(raw as Record<string, unknown>)) {
    if (!tool.trim()) throw new Error(`tool catalog overlay ${server}.${field} has an empty tool name`);
    if (!hints || typeof hints !== "object" || Array.isArray(hints)) {
      throw new Error(`tool catalog overlay ${server}.${field}.${tool} must be an object`);
    }
    const h = hints as Record<string, unknown>;
    const entry: ToolHints = {};
    if (h.readOnlyHint !== undefined) {
      if (typeof h.readOnlyHint !== "boolean") throw new Error(`tool catalog overlay ${server}.${field}.${tool}.readOnlyHint must be boolean`);
      entry.readOnlyHint = h.readOnlyHint;
    }
    if (h.destructiveHint !== undefined) {
      if (typeof h.destructiveHint !== "boolean") throw new Error(`tool catalog overlay ${server}.${field}.${tool}.destructiveHint must be boolean`);
      entry.destructiveHint = h.destructiveHint;
    }
    out[tool] = entry;
  }
  return out;
}

function parseClassMap(server: string, field: string, raw: unknown): Record<string, ToolClass> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`tool catalog overlay ${server}.${field} must be an object`);
  }
  const out: Record<string, ToolClass> = {};
  for (const [tool, cls] of Object.entries(raw as Record<string, unknown>)) {
    if (cls !== "read" && cls !== "write") {
      throw new Error(`tool catalog overlay ${server}.${field}.${tool} must be "read" or "write"`);
    }
    out[tool] = cls;
  }
  return out;
}

function parseStringMap(server: string, field: string, raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`tool catalog overlay ${server}.${field} must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [tool, why] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof why !== "string" || !why.trim()) {
      throw new Error(`tool catalog overlay ${server}.${field}.${tool} must be a non-empty string`);
    }
    out[tool] = why;
  }
  return out;
}

/**
 * Built-in catalog, optionally deep-merged with a JSON file.
 * Never throws: a missing or bad file leaves the built-in catalog in place.
 */
export function loadEffectiveToolCatalog(filePath: string = (process.env.MCP_TOOL_CATALOG_FILE ?? "").trim()): ToolCatalog {
  if (!filePath) return TOOL_CATALOG;
  let mtimeMs: number;
  let text: string;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      mtimeMs = fs.fstatSync(fd).mtimeMs;
      if (cache && cache.file === filePath && cache.mtimeMs === mtimeMs) return cache.value;
      text = fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    cache = { file: filePath, mtimeMs: -1, value: TOOL_CATALOG };
    return TOOL_CATALOG;
  }
  let value: ToolCatalog = TOOL_CATALOG;
  try {
    value = mergeToolCatalog(TOOL_CATALOG, parseToolCatalogOverlay(JSON.parse(text)));
  } catch {
    value = TOOL_CATALOG;
  }
  cache = { file: filePath, mtimeMs, value };
  return value;
}

/** Clear the mtime cache (tests only). */
export function resetToolCatalogLoadCacheForTest(): void {
  cache = null;
}
