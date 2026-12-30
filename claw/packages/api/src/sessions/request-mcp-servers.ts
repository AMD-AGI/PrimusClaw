// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Where an MCP server named in a request's `mcp_servers` may point.
 *
 * Brain connects to every server a turn carries, from inside the cluster and
 * with the requester's platform key in the Authorization header, so a server
 * the requester names is a URL the server fetches for them: the same checks as
 * a notification webhook (https, no private, loopback or link-local address
 * unless the operator allowed the host or the origin in
 * MCP_SERVER_ALLOWED_HOSTS). Servers the API adds to a turn itself (hosted
 * applications, review tools, the assistant) are added after this check and are
 * not subject to it. The address that passed is the one Brain connects to
 * (`pinned_address`), so a name that resolves differently later cannot move the
 * connection. Brain's MCP client follows a redirect only within the origin that
 * was checked, or from http to https with both on their default ports.
 */
import { isIP } from "node:net";
import { MCP_SERVER_ALLOWED_HOSTS, reportSettingProblem } from "../config.js";
import { guardWebhookUrl, type Resolver } from "../notifications/url-guard.js";

type McpServers = Record<string, Record<string, unknown>>;

/**
 * The entries of MCP_SERVER_ALLOWED_HOSTS: a host name allows that host on every port and over http, an origin
 * (`https://mcp.example.com:8443`) allows that scheme, host and port only (and, for `http://mcp.example.com`, the redirect to https the
 * module comment names). Any other entry is left out and reported at startup:
 * cut down to the host or origin inside it, it would allow more than the operator wrote. The report names its place in the list and
 * not its text: it may hold a password or a token, and a comma in one splits it, so no part of it is known to be safe to log.
 */
function parseAllowedServers(raw: string): { hosts: Set<string>; origins: Set<string> } {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  for (const [i, part] of raw.split(",").entries()) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (isIP(entry) || !/[\s:/?#@\\]/.test(entry)) {
      hosts.add(entry);
      continue;
    }
    const url = /^https?:\/\/[^\s/?#@\\]+\/?$/.test(entry) ? URL.parse(entry) : null;
    if (url) {
      origins.add(url.origin);
      continue;
    }
    reportSettingProblem(`MCP_SERVER_ALLOWED_HOSTS entry ${i + 1} is not a host name or an origin (https://host or https://host:port); left out`);
  }
  return { hosts, origins };
}

// Read once, when the module loads, so that a refused entry is reported at startup.
const ALLOWED = parseAllowedServers(MCP_SERVER_ALLOWED_HOSTS);

/**
 * The request's servers as Brain may use them, each with the address it was
 * vetted at as `pinned_address` (Brain connects only there; whatever the
 * request put in that field is replaced), or the reason they are refused.
 */
export async function vetRequestMcpServers(
  servers: unknown,
  resolve?: Resolver,
): Promise<{ ok: true; servers: McpServers | undefined } | { ok: false; error: string }> {
  if (servers === undefined || servers === null) return { ok: true, servers: undefined };
  if (typeof servers !== "object" || Array.isArray(servers)) return { ok: false, error: "mcp_servers must be a JSON object" };
  const vetted: Array<[string, Record<string, unknown>]> = [];
  for (const [name, spec] of Object.entries(servers)) {
    const url = spec && typeof spec === "object" ? (spec as Record<string, unknown>).url : undefined;
    if (typeof url !== "string" || !url) return { ok: false, error: `mcp_servers.${name}.url must be an http(s) URL` };
    const guard = await guardWebhookUrl(url, ALLOWED.hosts, resolve, ALLOWED.origins);
    if (!guard.ok) return { ok: false, error: `mcp_servers.${name}.url refused: ${guard.reason}` };
    vetted.push([name, { ...(spec as Record<string, unknown>), pinned_address: { address: guard.address, family: guard.family } }]);
  }
  // fromEntries defines own properties, so a server named `__proto__` stays a server.
  return { ok: true, servers: Object.fromEntries(vetted) };
}
