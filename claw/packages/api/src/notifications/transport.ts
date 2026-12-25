// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * One webhook POST: pinned address, no redirects, short timeout. The response body is neither read nor kept, except
 * that a request which asks for it (`readStatus`) has a 2xx or 410 body of at most `STATUS_BODY_MAX_BYTES` read, within
 * the same deadline, for the one word it may carry (`{"status": "held"}`).
 */
import http from "node:http";
import https from "node:https";
import type { GuardResult } from "./url-guard.js";

/** The whole exchange, connect to status line, not an idle gap: a receiver that
 *  trickles a byte at a time must not be able to hold a delivery open. */
export const DELIVERY_TIMEOUT_MS = 5000;
/** The most of a 2xx body read for its `status`; a longer one is not read at all. */
export const STATUS_BODY_MAX_BYTES = 1024;
/** What a receiver's `status` may be: a lowercase word. Anything else is read as none. */
const STATUS_WORD = /^[a-z][a-z_]{0,31}$/;

export interface OutboundRequest {
  target: Extract<GuardResult, { ok: true }>;
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number;
  /** Read the `status` of a small 2xx or 410 JSON body (`TransportAnswer.status`). */
  readStatus?: boolean;
}

/** The HTTP status, and with `readStatus` the receiver's own word for what it did, when it gave one. */
export interface TransportAnswer {
  code: number;
  status?: string;
}

/** Resolves with the HTTP status (or a `TransportAnswer`), rejects on a connection error or timeout. */
export type Transport = (req: OutboundRequest) => Promise<number | TransportAnswer>;

/** A transport's answer as a `TransportAnswer`, whichever shape it resolved with. */
export function answerOf(result: number | TransportAnswer): TransportAnswer {
  return typeof result === "number" ? { code: result } : result;
}

/** The `status` word of a receiver's JSON body; undefined when it has none. */
export function statusWordOf(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const status = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).status : undefined;
    return typeof status === "string" && STATUS_WORD.test(status) ? status : undefined;
  } catch {
    return undefined;
  }
}

export const httpTransport: Transport = ({ target, headers, body, timeoutMs, readStatus }) =>
  new Promise<number | TransportAnswer>((resolve, reject) => {
    const { url } = target;
    const secure = url.protocol === "https:";
    const mod = secure ? https : http;
    // Set once the status line has come and the body is being read for its word: the deadline then ends the read, not the send.
    let answered: number | null = null;
    const finish = (value: number | TransportAnswer) => { clearTimeout(deadline); resolve(value); };
    const req = mod.request({
      host: target.address,
      family: target.family,
      port: url.port || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: "POST",
      servername: secure ? url.hostname : undefined,
      headers: {
        // A caller that speaks another JSON media type (A2A's) names it.
        "content-type": "application/json",
        ...headers,
        host: url.host,
        "content-length": String(Buffer.byteLength(body)),
      },
    }, (res) => {
      const code = res.statusCode ?? 0;
      const declared = Number(res.headers["content-length"]);
      const worded = (code >= 200 && code < 300) || code === 410;
      if (!readStatus || !worded || !(declared > 0 && declared <= STATUS_BODY_MAX_BYTES)) {
        // Only the status matters; drop the body unread, and the connection with it.
        res.destroy();
        finish(readStatus ? { code } : code);
        return;
      }
      answered = code;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > STATUS_BODY_MAX_BYTES) { res.destroy(); finish({ code }); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const status = statusWordOf(Buffer.concat(chunks).toString("utf8"));
        finish(status === undefined ? { code } : { code, status });
      });
      // The status line has come: a body that breaks off is an answer without a word, not a failed send.
      res.on("error", () => finish({ code }));
      res.on("aborted", () => finish({ code }));
    });
    const deadline = setTimeout(() => {
      if (answered !== null) finish({ code: answered });
      req.destroy(new Error("deadline"));
    }, timeoutMs ?? DELIVERY_TIMEOUT_MS);
    req.on("error", (err) => {
      clearTimeout(deadline);
      if (answered !== null) resolve({ code: answered });
      else reject(err);
    });
    req.end(body);
  });
