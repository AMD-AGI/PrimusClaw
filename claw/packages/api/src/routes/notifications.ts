// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The entry through which a platform service notifies named people.
 *
 *   POST /v1/notifications        a notice for 1 to 100 people (`ServiceNoticeRequest`): 201 with each person's state, 200
 *                                 for a repeat of its `dedupe_key`
 *   GET  /v1/notifications/:id    the notice and each person's state now
 *   POST /v1/notifications/:id/recipients/me/state
 *                                 the person's chat app reports a notice it held as since sent (`{"state":"delivered"}`) or
 *                                 muted: only `held` moves on
 *
 * The first two are for services, authenticated by `authMiddleware` with their own access token (`auth/notify-caller.ts`); a
 * notice is read back only by the caller that sent it, and anyone else's id answers 404. The third is the person's own, with
 * their own Claw credential, as their chat app holds it; a service's token is no credential there. What is done with a notice
 * is `notifications/service-notices.ts`'s.
 *
 * Registered only when `CLAW_NOTIFICATIONS_ENABLED` and `CLAW_NOTIFY_ENTRY_ENABLED` are both on; otherwise the paths do not
 * exist.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getUser } from "../auth/middleware.js";
import { getNotifyCaller, notifyEntryEnabled, type NotifyCaller } from "../auth/notify-caller.js";
import { SERVICE_NOTICE_RELEASE_STATES, type ServiceNoticeReleaseState } from "@claw/protocol";
import { acceptNotice, parseNoticeRequest, readNotice, releaseHeldNotice } from "../notifications/service-notices.js";

/** The caller `authMiddleware` verified; a request that reached here without one is refused, never served. */
function callerOf(req: FastifyRequest, reply: FastifyReply): NotifyCaller | null {
  const caller = getNotifyCaller(req);
  if (!caller) {
    reply.status(401).send({ ok: false, error: "authentication_required", message: "the entry takes a service's own access token" });
    return null;
  }
  return caller;
}

export async function registerNotificationEntryRoutes(app: FastifyInstance): Promise<void> {
  if (!notifyEntryEnabled()) return;

  app.post("/v1/notifications", { bodyLimit: 256 * 1024 }, async (req, reply) => {
    const caller = callerOf(req, reply);
    if (!caller) return;
    const notice = parseNoticeRequest(req.body);
    if ("status" in notice) return reply.status(notice.status).send({ ok: false, error: notice.error, message: notice.message });
    const result = await acceptNotice(caller, notice);
    if ("refusal" in result) {
      const { error, message, retryAfterSeconds } = result.refusal;
      if (retryAfterSeconds !== undefined) reply.header("Retry-After", String(retryAfterSeconds));
      return reply.status(result.status).send({ ok: false, error, message });
    }
    return reply.status(result.status).send({ ok: true, data: result.view });
  });

  app.get("/v1/notifications/:id", async (req, reply) => {
    const caller = callerOf(req, reply);
    if (!caller) return;
    const view = await readNotice(caller.clientId, (req.params as { id: string }).id);
    if (!view) return reply.status(404).send({ ok: false, error: "not_found" });
    return reply.send({ ok: true, data: view });
  });

  app.post("/v1/notifications/:id/recipients/me/state", { bodyLimit: 1024 }, async (req, reply) => {
    const userId = getUser(req)?.userId;
    if (!userId || userId === "default") {
      return reply.status(403).send({ ok: false, error: "notifications_require_authenticated_user" });
    }
    const body = req.body as Record<string, unknown> | null;
    const to = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1 ? body.state : undefined;
    if (typeof to !== "string" || !(SERVICE_NOTICE_RELEASE_STATES as readonly string[]).includes(to)) {
      return reply.status(400).send({ ok: false, error: "invalid_request", message: `the body is {"state": one of ${SERVICE_NOTICE_RELEASE_STATES.join(", ")}}` });
    }
    const result = await releaseHeldNotice(userId, (req.params as { id: string }).id, to as ServiceNoticeReleaseState);
    if (result.outcome === "not_found") return reply.status(404).send({ ok: false, error: "not_found" });
    if (result.outcome === "not_held") {
      return reply.status(409).send({ ok: false, error: "not_held", message: `the notice is ${result.state} for you, not held` });
    }
    return reply.send({ ok: true, data: { state: result.state } });
  });
}
