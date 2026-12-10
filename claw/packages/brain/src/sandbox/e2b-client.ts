// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Calls to the sandbox E2B control plane (`/sandboxes`), shared by the Hands
 * sandbox and the multi-node cluster providers.
 *
 * A sandbox id (`sbx-...`) is also the name of the Workload behind it, so the
 * Router exec path addresses it unchanged.
 */

import { E2B_API_URL, SAFE_API_URL } from "../config.js";

/** Metadata keys the control plane reads on a create. */
export const E2B_METADATA = {
  async: "agent-sandbox.io/async",
  idempotencyKey: "agent-sandbox.io/idempotency-key",
  workspace: "agent-sandbox.io/workspace",
  nodeLabels: "agent-sandbox.io/node-labels",
  priority: "agent-sandbox.io/priority",
  pendingTimeout: "agent-sandbox.io/pending-timeout",
  labelPrefix: "agent-sandbox.io/label.",
} as const;

/** One control-plane answer: status, parsed JSON body (empty object when none) and raw text. */
export interface E2bResponse {
  status: number;
  body: Record<string, unknown>;
  text: string;
}

/** Options of one control-plane request. */
export interface E2bRequestOptions {
  method?: string;
  apiKey: string;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/** The control-plane base URL: E2B_API_URL, else SAFE_API_URL, without a trailing slash. */
export function e2bBaseUrl(): string {
  return (E2B_API_URL || SAFE_API_URL).trim().replace(/\/+$/, "");
}

/** Path of the sandbox extension routes, which report a sandbox in every state. */
export const E2B_EXT_SANDBOXES = "/ext/v1/sandboxes";

/** URL of one sandbox detail in any state (`GET /ext/v1/sandboxes/{id}`). */
export function e2bSandboxUrl(sandboxId: string): string {
  return `${e2bBaseUrl()}${E2B_EXT_SANDBOXES}/${encodeURIComponent(sandboxId)}`;
}

/** Send one request to the control plane with the caller's key. */
export async function e2bRequest(path: string, opts: E2bRequestOptions): Promise<E2bResponse> {
  const headers: Record<string, string> = { "X-API-Key": opts.apiKey };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  const resp = await (opts.fetchImpl ?? fetch)(`${e2bBaseUrl()}${path}`, {
    method: opts.method ?? "GET",
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
  });
  const text = await resp.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    /* non-JSON body; the raw text stays in `text` */
  }
  return { status: resp.status, body, text };
}

/**
 * Kill one sandbox. Returns the HTTP status; 404 means it is already gone.
 * A pending sandbox is ended as `killed` and its Workload removed.
 */
export async function e2bKill(sandboxId: string, apiKey: string, timeoutMs = 30_000): Promise<number> {
  const resp = await e2bRequest(`/sandboxes/${encodeURIComponent(sandboxId)}`, { method: "DELETE", apiKey, timeoutMs });
  return resp.status;
}

/**
 * A sandbox detail (`GET /ext/v1/sandboxes/{id}`) in the shape the workload wait
 * reads: `phase`, `queuePosition`, `message` and `pods`. `pending` reads as the
 * workload phase (Pending when absent, NotReady once the workload left Pending),
 * `running` as Running, and `ended` as Stopped for a kill and Failed otherwise,
 * with the end reason as the message.
 */
export function e2bDetailAsWorkload(body: unknown): Record<string, unknown> {
  const d = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const state = String(d.state ?? "").toLowerCase();
  const out: Record<string, unknown> = { ...d };
  if (state === "pending") {
    const workloadPhase = String(d.workloadPhase ?? "");
    out.phase = !workloadPhase || workloadPhase === "Pending" ? "Pending" : "NotReady";
    out.queuePosition = typeof d.queuePosition === "number" ? d.queuePosition : 0;
    if (typeof d.pendingReason === "string") out.message = d.pendingReason;
    if (Array.isArray(d.pendingPods)) out.pods = d.pendingPods.map(e2bPendingPod);
  } else if (state === "running") {
    out.phase = "Running";
  } else if (state === "ended") {
    const reason = String(d.endReason ?? "");
    out.phase = reason === "killed" ? "Stopped" : "Failed";
    out.message = reason;
  } else {
    out.phase = "";
  }
  return out;
}

/** A pending pod of a sandbox detail in the workload pod shape. */
function e2bPendingPod(pod: unknown): Record<string, unknown> {
  const p = pod && typeof pod === "object" ? pod as Record<string, unknown> : {};
  const count = typeof p.containerCount === "number" && p.containerCount > 0 ? Math.floor(p.containerCount) : 0;
  return {
    podId: p.name ?? "",
    phase: p.phase ?? "",
    adminNodeName: p.node ?? "",
    hostIP: p.hostIP ?? "",
    podIP: p.podIP ?? "",
    startTime: p.startTime ?? "",
    containers: Array.from({ length: count }, () => ({})),
  };
}

/** The `label.<key>` metadata of a label map, skipping empty keys. */
export function e2bLabelMetadata(labels: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (key) out[`${E2B_METADATA.labelPrefix}${key}`] = value;
  }
  return out;
}

/** The value of label `key` in a sandbox's caller metadata, or undefined. */
export function e2bLabelOf(metadata: Record<string, string>, key: string): string | undefined {
  return metadata[`${E2B_METADATA.labelPrefix}${key}`];
}

/** One listed sandbox: its id, state (`running` or `pending`), start time and caller metadata. */
export interface E2bListedSandbox {
  sandboxId: string;
  state: string;
  startedAt: string;
  metadata: Record<string, string>;
}

/** The sandboxes a list walk read, and whether it read every page. */
export interface E2bSandboxList {
  items: E2bListedSandbox[];
  complete: boolean;
}

/** Rows per list page. */
const E2B_LIST_PAGE_SIZE = 100;
/** Pages walked per list, so a next token that never ends cannot loop forever. */
const E2B_LIST_MAX_PAGES = 20;

/**
 * The key's running and pending sandboxes whose labels match every entry of
 * `labels`, walked page by page. Throws when a page is refused or is not a
 * list; `complete` is false when the page cap ended the walk.
 */
export async function e2bListByLabels(
  apiKey: string,
  labels: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<E2bSandboxList> {
  const metadata = new URLSearchParams(e2bLabelMetadata(labels)).toString();
  const items: E2bListedSandbox[] = [];
  let token = "";
  for (let page = 0; page < E2B_LIST_MAX_PAGES; page++) {
    const query = new URLSearchParams({ metadata, state: "running,pending", limit: String(E2B_LIST_PAGE_SIZE) });
    if (token) query.set("nextToken", token);
    const resp = await fetchImpl(`${e2bBaseUrl()}${E2B_EXT_SANDBOXES}?${query}`, {
      headers: { "X-API-Key": apiKey },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await resp.text().catch(() => "");
    if (resp.status !== 200) throw new Error(`sandbox list failed: HTTP ${resp.status} ${e2bRedactBody(text).slice(0, 300)}`);
    let rows: unknown;
    try {
      rows = JSON.parse(text);
    } catch {
      rows = undefined;
    }
    if (!Array.isArray(rows)) throw new Error(`sandbox list is not a list: ${e2bRedactBody(text).slice(0, 300)}`);
    for (const row of rows) {
      const r = row && typeof row === "object" ? row as Record<string, unknown> : {};
      if (typeof r.sandboxID !== "string" || !r.sandboxID) continue;
      items.push({
        sandboxId: r.sandboxID,
        state: typeof r.state === "string" ? r.state : "",
        startedAt: typeof r.startedAt === "string" ? r.startedAt : "",
        metadata: stringRecord(r.metadata),
      });
    }
    token = resp.headers?.get?.("x-next-token") ?? "";
    if (!token) return { items, complete: true };
  }
  return { items, complete: false };
}

/** The string entries of an object, or an empty record. */
function stringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** The `node-labels` metadata value (`k=v,k=v`), or undefined for none. */
export function e2bNodeLabels(nodeLabels: Record<string, string> | undefined): string | undefined {
  const entries = Object.entries(nodeLabels ?? {});
  return entries.length ? entries.map(([k, v]) => `${k}=${v}`).join(",") : undefined;
}

/**
 * Whether a sandbox was created with exactly `nodeLabels` as its placement,
 * read from its `node-labels` metadata.
 */
export function e2bPlacementMatches(metadata: Record<string, string>, nodeLabels: Record<string, string>): boolean {
  const have = new Map<string, string>();
  for (const pair of (metadata[E2B_METADATA.nodeLabels] ?? "").split(",")) {
    const at = pair.indexOf("=");
    if (at > 0) have.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  const want = Object.entries(nodeLabels);
  return have.size === want.length && want.every(([k, v]) => have.get(k) === v);
}

/** The control plane's ceiling on `agent-sandbox.io/pending-timeout`, in seconds. */
export const E2B_MAX_PENDING_TIMEOUT_SEC = 86_400;

/**
 * The `pending-timeout` metadata value for a wait of `waitMs`: whole seconds from
 * 1 to the ceiling, and the ceiling for an unbounded wait (0), since an absent
 * value leaves the control plane's shorter default.
 */
export function e2bPendingTimeout(waitMs: number): string {
  if (!(waitMs > 0)) return String(E2B_MAX_PENDING_TIMEOUT_SEC);
  return String(Math.min(E2B_MAX_PENDING_TIMEOUT_SEC, Math.max(1, Math.ceil(waitMs / 1000))));
}

/** A SaFE workload priority clamped to the control plane's 0 to 2. */
export function e2bPriority(priority: number): string {
  return String(Math.min(2, Math.max(0, Math.trunc(Number.isFinite(priority) ? priority : 0))));
}

/** The reason code of a control-plane refusal, or "" when it names none. */
export function e2bReason(resp: E2bResponse): string {
  const reason = resp.body.reason ?? resp.body.error_code;
  return typeof reason === "string" ? reason : "";
}

/**
 * The lifetime cap in seconds a `403 timeout_not_allowed` names
 * ("timeout N exceeds the grant cap M", "N > M"), or undefined.
 */
export function e2bTimeoutCap(resp: E2bResponse): number | undefined {
  if (resp.status !== 403 || e2bReason(resp) !== "timeout_not_allowed") return undefined;
  const text = typeof resp.body.message === "string" ? resp.body.message : resp.text;
  const match = /grant cap (\d+)|\d+ > (\d+)/.exec(text);
  const cap = match ? Number(match[1] ?? match[2]) : NaN;
  return Number.isSafeInteger(cap) && cap > 0 ? cap : undefined;
}

/** Whether the answer is the caller's used-up quota (`429 grant_quota_exceeded`). */
export function e2bQuotaExceeded(resp: E2bResponse): boolean {
  return resp.status === 429 && e2bReason(resp) === "grant_quota_exceeded";
}

/** An armored private key block, to its END line or, when cut, to the end of the text. */
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
/** A JSON `sshPrivateKey` string value, quoted or escaped inside another string, closed or cut. */
const SSH_PRIVATE_KEY_FIELD_RE = /(\\*")sshPrivateKey\1(\s*:\s*)\1(?:[^"\\]|\\.)*?(?:\1|$)/g;

/**
 * A control-plane body with every private key masked: armored key blocks and the
 * `sshPrivateKey` field a cluster create answers with. Apply before a body is cut,
 * folded or put into an error or a log line.
 */
export function e2bRedactBody(text: string): string {
  return text
    .replace(PEM_PRIVATE_KEY_RE, "<redacted private key>")
    .replace(SSH_PRIVATE_KEY_FIELD_RE, (_, q: string, sep: string) => `${q}sshPrivateKey${q}${sep}${q}<redacted>${q}`);
}

/** The control plane's reason and message of a refused request, as one line, private keys masked. */
export function e2bErrorText(resp: E2bResponse): string {
  const reason = typeof resp.body.reason === "string" ? resp.body.reason : "";
  const message = typeof resp.body.message === "string" ? resp.body.message : resp.text;
  return e2bRedactBody([reason, message].filter(Boolean).join(": ")).replace(/\s+/g, " ").slice(0, 500);
}
