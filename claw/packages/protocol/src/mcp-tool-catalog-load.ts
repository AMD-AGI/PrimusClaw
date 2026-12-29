// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Optional on-disk MCP tool catalog (`MCP_TOOL_CATALOG_FILE`).
 * When the file is set and valid it *replaces* TOOL_CATALOG for that process (one place to configure).
 * Unset, missing, unreadable, invalid, or weakening the built-in floor → keep the last accepted catalog
 * for that path when one exists, otherwise the built-in catalog.
 * Re-read when the file's mtime changes (same pattern as PLATFORM_DEFAULTS_FILE).
 */

import fs from "node:fs";

import {
  TOOL_CATALOG,
  catalogClassOf,
  hintedClass,
  isReleasableWrite,
  type ServerCatalog,
  type ToolCatalog,
  type ToolClass,
  type ToolHints,
} from "./mcp-tool-catalog.js";

/** Last accepted (or built-in fallback) catalog for a file path, keyed by path. */
let cache: { file: string; mtimeMs: number; value: ToolCatalog } | null = null;
/** Missing-file errors already logged for this path (avoid per-call spam). */
let missingLogged = new Set<string>();

export interface ToolCatalogProblem {
  server: string;
  tool: string;
  problem: string;
}

/** Reject tool names that would broaden allowlists (wildcards / padding). */
function assertSafeToolName(server: string, field: string, tool: string): void {
  if (!tool.trim() || tool !== tool.trim()) {
    throw new Error(`tool catalog file ${server}.${field} has a blank or padded tool name`);
  }
  if (tool.includes("*") || tool.includes("?") || /\s/.test(tool)) {
    throw new Error(`tool catalog file ${server}.${field}.${tool} must not contain wildcards or whitespace`);
  }
}

/** Parse a full tool catalog JSON object (replacement, not a partial overlay). */
export function parseToolCatalogFile(raw: unknown): ToolCatalog {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("tool catalog file must be a JSON object of servers");
  }
  const out: Record<string, ServerCatalog> = {};
  for (const [server, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!server.trim() || server !== server.trim()) {
      throw new Error("tool catalog file has an empty or padded server name");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`tool catalog file server ${server} must be an object`);
    }
    const v = value as Record<string, unknown>;
    if (typeof v.listedAt !== "string" || !v.listedAt.trim()) {
      throw new Error(`tool catalog file ${server}.listedAt must be a non-empty string`);
    }
    if (v.tools === undefined) throw new Error(`tool catalog file ${server}.tools is required`);
    if (v.reviewed === undefined) throw new Error(`tool catalog file ${server}.reviewed is required`);
    const entry: ServerCatalog = {
      listedAt: v.listedAt.trim(),
      tools: parseHintsMap(server, "tools", v.tools),
      reviewed: parseClassMap(server, "reviewed", v.reviewed),
    };
    if (v.askFirst !== undefined) entry.askFirst = parseStringMap(server, "askFirst", v.askFirst);
    if (v.releasable !== undefined) entry.releasable = parseStringMap(server, "releasable", v.releasable);
    if (v.notForRouter !== undefined) entry.notForRouter = parseStringMap(server, "notForRouter", v.notForRouter);
    out[server] = entry;
  }
  return out;
}

function parseHintsMap(server: string, field: string, raw: unknown): Record<string, ToolHints> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`tool catalog file ${server}.${field} must be an object`);
  }
  const out: Record<string, ToolHints> = {};
  for (const [tool, hints] of Object.entries(raw as Record<string, unknown>)) {
    assertSafeToolName(server, field, tool);
    if (!hints || typeof hints !== "object" || Array.isArray(hints)) {
      throw new Error(`tool catalog file ${server}.${field}.${tool} must be an object`);
    }
    const h = hints as Record<string, unknown>;
    const entry: ToolHints = {};
    if (h.readOnlyHint !== undefined) {
      if (typeof h.readOnlyHint !== "boolean") throw new Error(`tool catalog file ${server}.${field}.${tool}.readOnlyHint must be boolean`);
      entry.readOnlyHint = h.readOnlyHint;
    }
    if (h.destructiveHint !== undefined) {
      if (typeof h.destructiveHint !== "boolean") throw new Error(`tool catalog file ${server}.${field}.${tool}.destructiveHint must be boolean`);
      entry.destructiveHint = h.destructiveHint;
    }
    out[tool] = entry;
  }
  return out;
}

function parseClassMap(server: string, field: string, raw: unknown): Record<string, ToolClass> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`tool catalog file ${server}.${field} must be an object`);
  }
  const out: Record<string, ToolClass> = {};
  for (const [tool, cls] of Object.entries(raw as Record<string, unknown>)) {
    assertSafeToolName(server, field, tool);
    if (cls !== "read" && cls !== "write") {
      throw new Error(`tool catalog file ${server}.${field}.${tool} must be "read" or "write"`);
    }
    out[tool] = cls;
  }
  return out;
}

function parseStringMap(server: string, field: string, raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`tool catalog file ${server}.${field} must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [tool, why] of Object.entries(raw as Record<string, unknown>)) {
    assertSafeToolName(server, field, tool);
    if (typeof why !== "string" || !why.trim()) {
      throw new Error(`tool catalog file ${server}.${field}.${tool} must be a non-empty string`);
    }
    out[tool] = why;
  }
  return out;
}

const own = <T>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined =>
  (o && Object.hasOwn(o, k) ? o[k] : undefined);

/** Structural problems in a catalog (same rules as the API's catalogProblems). */
export function toolCatalogProblems(catalog: ToolCatalog): ToolCatalogProblem[] {
  const out: ToolCatalogProblem[] = [];
  for (const [server, c] of Object.entries(catalog)) {
    const p = (tool: string, problem: string): void => { out.push({ server, tool, problem }); };
    for (const [tool, hints] of Object.entries(c.tools)) {
      const hinted = hintedClass(hints);
      const reviewed = own(c.reviewed, tool);
      if (reviewed !== undefined && reviewed !== "read" && reviewed !== "write") p(tool, `reviewed class ${String(reviewed)} is neither read nor write`);
      else if (!hinted && !reviewed) p(tool, "unclassified: no annotation decides it and it is not reviewed");
      else if (hinted && reviewed && hinted !== reviewed) p(tool, `reviewed as ${reviewed}, annotated as ${hinted}`);
    }
    for (const tool of Object.keys(c.reviewed)) if (!own(c.tools, tool)) p(tool, "reviewed, but the server does not list it");
    for (const [tool, why] of Object.entries(c.notForRouter ?? {})) {
      if (catalogClassOf(server, tool, catalog) !== "read") p(tool, "kept from the router, but not a listed read");
      if (!String(why).trim()) p(tool, "kept from the router without a reason");
    }
    for (const [tool, why] of Object.entries(c.releasable ?? {})) {
      if (catalogClassOf(server, tool, catalog) !== "write") p(tool, "releasable, but not a listed write");
      if (!String(why).trim()) p(tool, "releasable without a reason");
    }
    for (const [tool, why] of Object.entries(c.askFirst ?? {})) {
      if (catalogClassOf(server, tool, catalog) !== "read") p(tool, "askFirst, but not a listed read");
      if (!String(why).trim()) p(tool, "askFirst without a reason");
    }
  }
  return out;
}

/**
 * Ways a candidate catalog would weaken the built-in approval / router floor:
 * built-in writes stay writes and not newly releasable; every built-in server stays;
 * built-in notForRouter / askFirst entries stay.
 */
export function catalogWeakensBuiltIn(candidate: ToolCatalog, baseline: ToolCatalog = TOOL_CATALOG): ToolCatalogProblem[] {
  const out: ToolCatalogProblem[] = [];
  for (const [server, c] of Object.entries(baseline)) {
    if (!own(candidate, server)) {
      out.push({ server, tool: "*", problem: "built-in server must remain in the catalog file" });
      continue;
    }
    for (const tool of Object.keys(c.tools)) {
      if (catalogClassOf(server, tool, baseline) !== "write") continue;
      if (catalogClassOf(server, tool, candidate) !== "write") {
        out.push({ server, tool, problem: "built-in write must stay a write in the catalog file" });
      } else if (!isReleasableWrite(server, tool, baseline) && isReleasableWrite(server, tool, candidate)) {
        out.push({ server, tool, problem: "built-in write must not newly become releasable" });
      }
    }
    for (const tool of Object.keys(c.notForRouter ?? {})) {
      if (own(candidate[server]?.notForRouter, tool) === undefined) {
        out.push({ server, tool, problem: "built-in notForRouter entry must remain" });
      }
    }
    for (const tool of Object.keys(c.askFirst ?? {})) {
      if (own(candidate[server]?.askFirst, tool) === undefined) {
        out.push({ server, tool, problem: "built-in askFirst entry must remain" });
      }
    }
  }
  return out;
}

/** Prefer the last good catalog for this path; otherwise the built-in table. */
function fallbackCatalog(filePath: string): ToolCatalog {
  if (cache && cache.file === filePath) return cache.value;
  return TOOL_CATALOG;
}

function rejectFile(filePath: string, reason: string, problems?: ToolCatalogProblem[]): ToolCatalog {
  const detail = problems?.length
    ? problems.slice(0, 8).map((p) => `${p.server}.${p.tool}: ${p.problem}`).join("; ")
    : reason;
  console.error(`[mcp-tool-catalog] rejecting ${filePath}: ${detail}`);
  return fallbackCatalog(filePath);
}

/**
 * Built-in catalog, or a full replacement from MCP_TOOL_CATALOG_FILE when valid.
 * Never throws. A bad reload keeps the last accepted catalog for that path when one exists.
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
    missingLogged.delete(filePath);
  } catch (err) {
    if (!missingLogged.has(filePath)) {
      console.error(`[mcp-tool-catalog] cannot read ${filePath}: ${(err as Error).message}`);
      missingLogged.add(filePath);
    }
    const value = fallbackCatalog(filePath);
    cache = { file: filePath, mtimeMs: -1, value };
    return value;
  }
  let value: ToolCatalog;
  try {
    const parsed = parseToolCatalogFile(JSON.parse(text));
    const structural = toolCatalogProblems(parsed);
    if (structural.length) {
      value = rejectFile(filePath, "structural problems", structural);
    } else {
      const weaken = catalogWeakensBuiltIn(parsed);
      if (weaken.length) value = rejectFile(filePath, "weakens built-in floor", weaken);
      else value = parsed;
    }
  } catch (err) {
    value = rejectFile(filePath, (err as Error).message);
  }
  cache = { file: filePath, mtimeMs, value };
  return value;
}

/** Clear the mtime cache (tests only). */
export function resetToolCatalogLoadCacheForTest(): void {
  cache = null;
  missingLogged = new Set();
}
