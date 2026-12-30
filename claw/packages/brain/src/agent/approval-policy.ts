// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Per-MCP-server "requires approval" policy.
 *
 * An MCP server spec (tool config `mcpServers.<name>`) may carry
 *
 *   "requires_approval": true                      every tool of the server
 *   "requires_approval": ["workload_stop", "x_*"]  those tools; a trailing `*`
 *                                                  matches a name prefix
 *
 * Tool names are the server's own names, without the `mcp__<server>__` prefix
 * the model sees. A tool matched here is held for an explicit user decision
 * before it runs, whatever HITL_ENABLED / HITL_AUTO_ALLOW say. An absent field
 * means no rule, so existing configs behave as before. A value that is present
 * but malformed (a string, an empty list, wrong entry types) fails closed: it
 * holds every tool of that server, and a warning is logged. `false` is the
 * explicit way to say no rule.
 *
 * `auto_approve` (or `autoApprove`) is the sibling that lets a session nobody
 * is watching run an explicitly allowlisted, low-risk subset of the held tools
 * without waiting for a person:
 *
 *   "auto_approve": ["workload_get", "x_*"]        those tools, by name or prefix
 *   "auto_approve": [{ "tool": "node_set",         that tool, and only when the
 *                      "when": { "state": "off" } }]  call's top-level scalar
 *                                                     arguments equal these
 *
 * It narrows a hold, never creates one: it matters only to a call that
 * `requires_approval` already holds, and a held tool that is not listed still
 * waits for a person exactly as before. An absent field means today's
 * behaviour. A value that is present but malformed (null, not a list, an empty list,
 * a bare `*`, a bad entry, an empty or non-scalar `when`) fails closed in the
 * other direction: nothing of that server is auto-approved, and a warning is
 * logged. `when` compares top-level scalars only (string, number, boolean,
 * null) with strict equality; a nested argument cannot be matched, so a tool
 * whose danger sits in a nested argument must not be listed with a `when`
 * alone. A `when` is a condition on the keys it names, not a whitelist of the
 * call: any other argument the call carries is not checked, so a `when` on
 * `status` releases `{ status: "paused", cascade: true }` as well. Name every
 * argument that matters, or leave the tool unlisted.
 *
 * Over every spec stands the catalog of MCP tools (`@claw/protocol`'s
 * mcp-tool-catalog.ts): for a server it knows by name, every write it lists and
 * every tool it does not list (one the server added since the catalog was
 * reviewed) is held whatever the spec says (`false`, a list that misses it, no
 * field at all), and `auto_approve` releases such a tool only when the catalog
 * calls it a releasable write. A spec is a hand-kept list and falls
 * behind its server (SaFE's workload_resume ran unheld that way); the catalog
 * is checked against the server's own tools/list every night, and a tool it
 * has not classified yet waits for a person meanwhile. The hold it adds for a
 * server whose spec has no rule of its own counts as the platform's: it holds
 * those tools and turns nothing else on (`operatorActive`).
 */
import pino from "pino";
import { catalogClassOf, isCataloguedServer, isPlatformMcpServer, isReleasableWrite, isSandboxMcpServer, loadEffectiveToolCatalog, SANDBOX_MCP_SERVER, type ToolCatalog } from "@claw/protocol";

const logger = pino({ name: "approval-policy" });

export interface ApprovalPolicy {
  /** True when at least one server declares a rule. */
  readonly active: boolean;
  /**
   * True when a server other than one the API adds itself (`isPlatformMcpServer`: trigger tools, GitHub tools) declares one. Only such a rule makes the
   * turn one whose every tool HITL_ENABLED asks about; such a server's rule holds its own tools alone.
   */
  readonly operatorActive: boolean;
  /** `toolName` is the model-visible name, `mcp__<server>__<tool>`. */
  requiresApproval(toolName: string): boolean;
  /**
   * The allowlist entry that releases this call, spelled `mcp__<server>__<entry>`
   * (the entry is the configured text, `get_*` for a prefix), or null when the
   * call is not released: a non-null answer IS the release, so there is one
   * question and one answer. It is null for a call that is not held, and unless
   * every server whose rule holds the tool also lists it. A request can carry
   * its own server spec, so the entry is free text from outside: fit for a log
   * line, never for a metric label.
   */
  autoApprovalRule(toolName: string, input: Record<string, unknown>): string | null;
}

type Matcher = (bare: string) => boolean;
/** The matching entry as the operator wrote it (`get_*`), or null for no match. */
type AutoMatcher = (bare: string, input: Record<string, unknown>) => string | null;

/** A `when` value: what a top-level argument must strictly equal. */
type Scalar = string | number | boolean | null;

const HOLD_ALL: Matcher = () => true;

/**
 * `null` means "explicitly no rule" (`false`). A value that is present but not
 * usable returns HOLD_ALL: this is a safety control, so a typo must hold more
 * than intended, never less. The caller logs it.
 */
function compile(value: unknown): { match: Matcher | null; invalid: boolean } {
  if (value === true) return { match: HOLD_ALL, invalid: false };
  if (value === false) return { match: null, invalid: false };
  if (!Array.isArray(value)) return { match: HOLD_ALL, invalid: true };
  const exact = new Set<string>();
  const prefixes: string[] = [];
  let invalid = false;
  for (const raw of value) {
    const p = typeof raw === "string" ? raw.trim() : "";
    if (!p) { invalid = true; continue; }
    if (p === "*") return { match: HOLD_ALL, invalid: false };
    if (p.endsWith("*")) prefixes.push(p.slice(0, -1));
    else exact.add(p);
  }
  // An empty list, or one with a non-string entry, is a mistake we cannot read
  // the intent of.
  if (invalid || (!exact.size && !prefixes.length)) return { match: HOLD_ALL, invalid: true };
  return { match: (bare) => exact.has(bare) || prefixes.some((pre) => bare.startsWith(pre)), invalid: false };
}

/**
 * One `auto_approve` value. `null` means it cannot be read, and the caller
 * approves nothing for that server: this is a safety control, so a typo must
 * leave a tool held, never release one.
 */
function compileAuto(value: unknown): AutoMatcher | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const rules: Array<{ spelled: string; exact: string | null; prefix: string | null; when: Array<[string, Scalar]> }> = [];
  for (const raw of value) {
    const entry = typeof raw === "string" ? { tool: raw } : raw;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { tool, when, ...rest } = entry as Record<string, unknown>;
    // An unknown key is a typo we cannot read the intent of (`whn`, `args`).
    if (Object.keys(rest).length > 0) return null;
    if (typeof tool !== "string") return null;
    const name = tool.trim();
    // A bare `*` would turn the whole hold off; say that by dropping requires_approval.
    if (!name || name === "*") return null;
    const conditions: Array<[string, Scalar]> = [];
    if (when !== undefined) {
      if (!when || typeof when !== "object" || Array.isArray(when)) return null;
      const pairs = Object.entries(when as Record<string, unknown>);
      if (pairs.length === 0) return null;
      for (const [key, want] of pairs) {
        const scalar = want === null || typeof want === "string" || typeof want === "boolean"
          || (typeof want === "number" && Number.isFinite(want));
        if (!scalar) return null;
        conditions.push([key, want as Scalar]);
      }
    }
    if (name.endsWith("*")) rules.push({ spelled: name, exact: null, prefix: name.slice(0, -1), when: conditions });
    else rules.push({ spelled: name, exact: name, prefix: null, when: conditions });
  }
  return (bare, input) => rules.find((r) =>
    (r.exact !== null ? bare === r.exact : bare.startsWith(r.prefix!))
    && r.when.every(([key, want]) => Object.hasOwn(input, key) && input[key] === want))?.spelled ?? null;
}

interface ServerRule {
  prefix: string;
  /** Null when the server declares no usable hold. */
  holds: Matcher | null;
  /**
   * What the server's `auto_approve` spellings each allow. Empty when the
   * server has none; a spelling that could not be read is `null` and allows
   * nothing.
   */
  autos: Array<AutoMatcher | null>;
  /** False for a server the API adds itself, whose rule holds its own tools and turns nothing else on. */
  operator: boolean;
  /** The catalogued servers whose writes this rule holds and releases only as each catalog says; empty for one none knows. */
  catalogs: string[];
}

/**
 * `catalog`: the tool catalog that stands over the specs (default the platform's). `null` reads the specs alone, which is what an
 * audit of a spec needs (`api/src/assistant/tool-classes.ts`), never what a turn runs with.
 */
/** Whether the catalog itself holds this tool of a catalogued server: anything but a read it lists. */
function heldByCatalog(server: string, bare: string, tools: ToolCatalog): boolean {
  return catalogClassOf(server, bare, tools) !== "read";
}

export function approvalPolicyFromMcp(
  servers: Record<string, Record<string, unknown>>,
  // Undefined catalog = re-read MCP_TOOL_CATALOG_FILE on each hold/release check so a ConfigMap tighten applies mid-run.
  // Explicit ToolCatalog or null is a fixed snapshot (tests / spec audit).
  { catalog: fixedCatalog }: { catalog?: ToolCatalog | null } = {},
): ApprovalPolicy {
  const toolsNow = (): ToolCatalog | null =>
    (fixedCatalog !== undefined ? fixedCatalog : loadEffectiveToolCatalog());
  const rules: ServerRule[] = [];
  for (const [name, spec] of Object.entries(servers)) {
    const prefix = `mcp__${name}__`;
    const holds: Matcher[] = [];
    // Both spellings are read and a rule from either applies, so one cannot
    // hide the other.
    for (const key of ["requires_approval", "requiresApproval"]) {
      const value = spec?.[key];
      if (value === undefined || value === null) continue;
      const { match, invalid } = compile(value);
      if (invalid) {
        logger.warn({ server: name, field: key, valueType: Array.isArray(value) ? "array" : typeof value },
          "approval_policy.invalid_holding_all_tools");
      }
      if (match) holds.push(match);
    }
    const autos: Array<AutoMatcher | null> = [];
    // Here the safe reading of two spellings is the opposite one: a call is
    // released only when every spelling present releases it.
    for (const key of ["auto_approve", "autoApprove"]) {
      const value = spec?.[key];
      // Only an absent field is "no rule". A present null is a value we cannot
      // read, so it cannot sit beside the other spelling and be outvoted.
      if (value === undefined) continue;
      const match = compileAuto(value);
      if (!match) {
        logger.warn({ server: name, field: key, valueType: Array.isArray(value) ? "array" : typeof value },
          "approval_policy.invalid_auto_approve_ignored");
      }
      autos.push(match);
    }
    const ownRule = holds.length > 0;
    // Whatever the spec says, a write the catalog lists for this server waits for a person, and so does a tool it does not list
    // (one the server added since the catalog was reviewed: it is not known to read). By name: a server that takes a
    // catalogued name gets the catalog whatever its URL says, the API's own trigger server included. The Agent Sandbox
    // server is known by its path as well, under any name.
    // A server that takes a catalogued name and is served on the Agent Sandbox path is held by both catalogs.
    const named = isSandboxMcpServer(spec) && name !== SANDBOX_MCP_SERVER ? [name, SANDBOX_MCP_SERVER] : [name];
    const tools = toolsNow();
    const catalogs = tools === null ? [] : named.filter((c) => isCataloguedServer(c, tools));
    // Catalog holds re-resolve the effective catalog on each call (toolsNow), so a mid-run file tighten can introduce a hold.
    for (const catalog of catalogs) {
      holds.push((bare) => {
        const live = toolsNow();
        return live !== null && heldByCatalog(catalog, bare, live);
      });
    }
    if (holds.length === 0) continue;
    rules.push({
      prefix, holds: (bare) => holds.some((h) => h(bare)), autos, catalogs,
      // A hold only the catalog adds is the platform's, like the API's own servers': it turns nothing else on.
      operator: ownRule && !isPlatformMcpServer(name, spec),
    });
  }
  const held = (r: ServerRule, toolName: string): boolean =>
    toolName.startsWith(r.prefix) && r.holds!(toolName.slice(r.prefix.length));
  // Server names may contain "__", so two servers can claim one tool name.
  // Each that holds it has to release it; the answer names the first one's entry.
  const releasedBy = (toolName: string, input: Record<string, unknown>): string | null => {
    const holding = rules.filter((r) => held(r, toolName));
    if (holding.length === 0) return null;
    let first: string | null = null;
    const live = toolsNow();
    for (const r of holding) {
      if (r.autos.length === 0) return null;
      // What the catalog holds is released only when it calls it a releasable write, whatever auto_approve lists.
      const bare = toolName.slice(r.prefix.length);
      if (live !== null && r.catalogs.some((c) => heldByCatalog(c, bare, live) && !isReleasableWrite(c, bare, live))) return null;
      for (const a of r.autos) {
        const entry = a === null ? null : a(toolName.slice(r.prefix.length), input ?? {});
        if (entry === null) return null;
        first ??= `${r.prefix}${entry}`;
      }
    }
    return first;
  };
  return {
    active: rules.length > 0,
    operatorActive: rules.some((r) => r.operator),
    requiresApproval(toolName: string): boolean {
      return rules.some((r) => held(r, toolName));
    },
    autoApprovalRule(toolName: string, input: Record<string, unknown>): string | null {
      return releasedBy(toolName, input);
    },
  };
}
