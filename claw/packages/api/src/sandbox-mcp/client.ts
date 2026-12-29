// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * HTTP client for forwarding Sandbox MCP tool calls to the Agent Sandbox Router.
 */

import { Agent, fetch as undiciFetch } from "undici";

/** Connections of the requests with a deadline of their own, which alone limits how long the answer is waited for. */
const longRequests = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export interface SandboxClientConfig {
  /** Base URL of the Agent Sandbox Router (e.g. http://agent-sandbox-router...:8080 or https://<host>). */
  baseUrl: string;
  /** Caller credential: platform API key (ak-...), bearer access token, or sandbox key (e2b_...). */
  apiKey?: string;
  /** Raw Authorization header value, forwarded as-is when provided. */
  authorization?: string;
  /** Request timeout in milliseconds (defaults to 200000). */
  timeoutMs?: number;
}

export interface SandboxRequestOptions {
  /** HTTP method. */
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path relative to baseUrl, starting with '/'. */
  path: string;
  /** Optional query parameters. */
  query?: Record<string, string | number | boolean | undefined>;
  /** Optional JSON request body. */
  body?: unknown;
  /** Optional extra headers (e.g. x-session-id, Idempotency-Key). */
  headers?: Record<string, string | undefined>;
  /** When true, return raw response bytes encoded as base64 instead of parsing JSON. */
  binary?: boolean;
  /** When true, return the list as items with the nextToken of the X-Next-Token header. */
  paged?: boolean;
  /** Timeout of this request in milliseconds, in place of the client's. */
  timeoutMs?: number;
}

/** Error returned when the Sandbox Router answers with a non-2xx HTTP status. */
export class SandboxHttpError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.name = "SandboxHttpError";
    this.status = status;
    this.body = body;
  }
}

/** Lightweight HTTP client targeting the Agent Sandbox Router gateway. */
export class SandboxClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly authorization: string;
  private readonly timeoutMs: number;

  constructor(cfg: SandboxClientConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.apiKey = (cfg.apiKey ?? "").trim();
    this.authorization = (cfg.authorization ?? "").trim();
    this.timeoutMs = cfg.timeoutMs ?? 200_000;
  }

  /** Builds authentication headers for the outgoing Router request. */
  private authHeaders(): Record<string, string> {
    const out: Record<string, string> = {};
    if (this.authorization) {
      out["authorization"] = this.authorization;
    } else if (this.apiKey) {
      out["authorization"] = `Bearer ${this.apiKey}`;
    }
    return out;
  }

  /** Sends an HTTP request to the Sandbox Router and decodes the response. */
  async request(opts: SandboxRequestOptions): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${opts.path}`);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      ...this.authHeaders(),
    };
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (v !== undefined && v !== "") {
          headers[k] = v;
        }
      }
    }

    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }

    const init = {
      method: opts.method,
      headers,
      body,
      // A redirect is answered as an error status: the caller's credential is for the configured Router only.
      redirect: "manual" as const,
      signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
    };
    const resp = opts.timeoutMs === undefined
      ? await fetch(url.toString(), init)
      : await undiciFetch(url.toString(), { ...init, dispatcher: longRequests });

    if (resp.status === 204) {
      return { ok: true, status: 204 };
    }

    if (opts.binary && resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      return {
        content_base64: buf.toString("base64"),
        content_type: resp.headers.get("content-type") ?? "application/octet-stream",
        size: buf.length,
      };
    }

    const rawText = await resp.text();
    let parsed: unknown;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }
    } else {
      parsed = { ok: resp.ok, status: resp.status };
    }

    if (!resp.ok) {
      const detail =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error?: unknown }).error)
          : parsed && typeof parsed === "object" && "message" in parsed
            ? String((parsed as { message?: unknown }).message)
          : typeof parsed === "string" && parsed
            ? parsed
            : `HTTP ${resp.status}`;
      throw new SandboxHttpError(resp.status, parsed, detail);
    }

    if (opts.paged) {
      const nextToken = resp.headers.get("x-next-token");
      return { items: parsed, ...(nextToken ? { nextToken } : {}) };
    }
    return parsed;
  }
}

/** Encodes a single path segment for URL construction. A dot segment, which a URL resolves to another path, is refused. */
export function encodeSegment(value: string): string {
  if (value === "." || value === "..") throw new Error("an identifier must not be . or ..");
  return encodeURIComponent(value);
}

/** Encodes a slash-separated relative path while preserving '/' separators. */
export function encodeRelativePath(relPath: string): string {
  return relPath
    .replace(/^\/+/, "")
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeSegment)
    .join("/");
}
