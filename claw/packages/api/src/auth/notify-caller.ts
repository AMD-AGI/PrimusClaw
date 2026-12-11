// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The services that may notify people through the entry (`routes/notifications.ts`), and how one is known.
 *
 * A caller sends `Authorization: Bearer <JWT>`, an RFC 9068 access token the identity provider issued to the service itself
 * (a client-credentials grant), verified here with the shared identity client; nothing in this file reads a signature or a
 * key. The token must be typed `at+jwt`, name this API's audience, carry the `claw.notify` scope, name the service as both
 * `sub` and `client_id`, and carry no `act`: a token issued for a person, or that a service holds for a person, is refused.
 * The caller is its `client_id`, which must be listed in `CLAW_NOTIFY_CALLERS` with the sources it may send.
 *
 * It is the only credential the entry's routes take, and it is taken nowhere else: on these routes the global hook judges
 * nothing but this token (`authMiddleware`), and a caller is never a user, so no other route can read it as one.
 */
import type { FastifyRequest } from "fastify";
import pino from "pino";
import { IdentityUnavailableError, JwtVerificationError } from "@claw/utils";
import { CLAW_NOTIFICATIONS_ENABLED, CLAW_NOTIFY_ENTRY_ENABLED, serviceNoticeSettings } from "../config.js";
import { identityClient } from "./identity.js";
import { identityTokenSettings } from "./identity-token.js";
import type { AuthErrorSpec } from "./middleware.js";

const logger = pino({ name: "auth" });

/** The scope a service's access token needs to post notices. */
export const NOTIFY_CALLER_SCOPE = "claw.notify";

/** A service the entry accepts: its client id and the sources it may send. */
export interface NotifyCaller {
  clientId: string;
  sources: string[];
}

export type NotifyCallerOutcome =
  | { status: "verified"; caller: NotifyCaller }
  | { status: "rejected"; error: AuthErrorSpec };

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const MAX_CLIENT_ID_CHARS = 128;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const NOTICE_ID = /^[^/]+$/;
/** The `token_type` the identity provider's introspection gives a client-credentials token. */
const CLIENT_TOKEN_TYPE = "client_token";

/** Whether the entry's routes exist in this process. */
export function notifyEntryEnabled(): boolean {
  return CLAW_NOTIFICATIONS_ENABLED && CLAW_NOTIFY_ENTRY_ENABLED;
}

/** The entry's two routes: `POST /v1/notifications` and `GET /v1/notifications/{id}`. */
export function isNotifyEntryRoute(method: string, pathname: string): boolean {
  if (method === "POST") return pathname === "/v1/notifications";
  if (method === "GET" || method === "HEAD") {
    const prefix = "/v1/notifications/";
    return pathname.startsWith(prefix) && NOTICE_ID.test(pathname.slice(prefix.length));
  }
  return false;
}

/**
 * `CLAW_NOTIFY_CALLERS` as a list: `[{"client_id": "...", "sources": ["..."]}]`. Anything malformed lists nobody (and says
 * so in the log): a caller list that cannot be read admits no caller rather than every one.
 */
export function parseNotifyCallers(raw: string): NotifyCaller[] {
  if (!raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not a list");
    return parsed.map((entry) => {
      const e = entry as Record<string, unknown> | null;
      const clientId = typeof e?.client_id === "string" ? e.client_id : "";
      const sources = Array.isArray(e?.sources) ? e.sources : null;
      if (!clientId || clientId !== clientId.trim() || !sources || !sources.every((s) => typeof s === "string" && s)) {
        throw new Error("an entry needs client_id and a list of sources");
      }
      return { clientId, sources: [...new Set(sources as string[])] };
    });
  } catch (err) {
    logger.error({ reason: err instanceof Error ? err.message : "unreadable" }, "notify_callers.malformed");
    return [];
  }
}

function refuse(status: number, legacyError: string, message: string): NotifyCallerOutcome {
  return { status: "rejected", error: { status, legacyError, anthropicType: "authentication_error", message } };
}

function scopesOf(claim: unknown): string[] {
  if (typeof claim === "string") return claim.split(/\s+/).filter(Boolean);
  if (Array.isArray(claim)) return claim.filter((s): s is string => typeof s === "string");
  return [];
}

/** The caller a request to one of the entry's routes authenticates as, or why it does not. Final: nothing else is tried. */
export async function verifyNotifyCaller(req: FastifyRequest, pathname: string): Promise<NotifyCallerOutcome> {
  const identity = identityClient();
  if (!identity) {
    return {
      status: "rejected",
      error: {
        status: 500, legacyError: "authentication_misconfigured", anthropicType: "api_error",
        message: "the notification entry needs the identity client (IDENTITY_CLIENT_ENABLED)",
      },
    };
  }
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!JWT_SHAPE.test(token)) {
    return refuse(401, "authentication_required", "provide Bearer <access token> issued to the calling service");
  }
  const settings = serviceNoticeSettings();
  const reject = (reason: string, outcome: NotifyCallerOutcome): NotifyCallerOutcome => {
    logger.warn({ path: pathname, reason }, "auth.notify_caller.rejected");
    return outcome;
  };
  try {
    const { claims } = await identity.verifyJwt(token, { audience: settings.audience, typ: "at+jwt" });
    if (!scopesOf(claims.scope).includes(NOTIFY_CALLER_SCOPE)) {
      return reject("scope", refuse(403, "insufficient_scope", `the access token needs the ${NOTIFY_CALLER_SCOPE} scope`));
    }
    if (claims.act !== undefined) {
      return reject("delegated", refuse(403, "not_a_service_token", "the access token speaks for a person; the entry takes a service's own token"));
    }
    const clientId = typeof claims.client_id === "string" ? claims.client_id : "";
    if (!clientId || clientId.length > MAX_CLIENT_ID_CHARS || clientId !== clientId.trim() || CONTROL_CHARS.test(clientId)) {
      return reject("client_id", refuse(401, "invalid_token", "the access token names no usable client"));
    }
    if (claims.sub !== clientId) {
      return reject("subject", refuse(403, "not_a_service_token", "the access token's subject is not its client; the entry takes a service's own token"));
    }
    if (claims.gid !== undefined || claims.bid !== undefined) {
      return reject("group_claims", refuse(403, "not_a_service_token", "the access token carries a person's group claims; the entry takes a service's own token"));
    }
    // With introspection on, the provider's word is asked on every call, never a cached or stale answer (a client disabled
    // since the token was issued is refused at once); a provider that cannot answer is a 503, below.
    if (identityTokenSettings().introspect) {
      const answer = await identity.introspect(token, { tokenTypeHint: "access_token", maxAgeMs: 0, allowStale: false });
      if (!answer.active || (answer.sub !== undefined && answer.sub !== clientId)) {
        return reject("inactive", refuse(401, "invalid_token", "the access token is no longer active"));
      }
      if (answer.tokenType !== CLIENT_TOKEN_TYPE) {
        return reject("token_type", refuse(403, "not_a_service_token", "the identity provider does not know the access token as a client's token"));
      }
    }
    const caller = parseNotifyCallers(settings.callers).find((c) => c.clientId === clientId);
    if (!caller) return reject("not_registered", refuse(403, "caller_not_allowed", "this service may not post notifications"));
    return { status: "verified", caller };
  } catch (err) {
    if (err instanceof JwtVerificationError) {
      return reject(err.reason, refuse(401, "invalid_token", `the access token was refused (${err.reason})`));
    }
    if (err instanceof IdentityUnavailableError) {
      logger.warn({ path: pathname, reason: err.reason }, "auth.notify_caller.provider_unavailable");
      return {
        status: "rejected",
        error: {
          status: 503, legacyError: "authentication_service_unavailable", anthropicType: "api_error",
          message: "cannot reach the identity provider to verify the access token",
        },
      };
    }
    throw err;
  }
}

/** The caller `authMiddleware` verified for this request; null on every other route. */
export function getNotifyCaller(req: FastifyRequest): NotifyCaller | null {
  return (req as unknown as { notifyCaller?: NotifyCaller }).notifyCaller ?? null;
}

export function setNotifyCaller(req: FastifyRequest, caller: NotifyCaller): void {
  (req as unknown as { notifyCaller?: NotifyCaller }).notifyCaller = caller;
}
