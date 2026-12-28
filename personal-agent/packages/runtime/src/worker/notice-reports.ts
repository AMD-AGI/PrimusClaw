// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import {
  ClawAnswerInvalid,
  ClawUnreachable,
  ClawError,
  SERVICE_NOTICE_RECIPIENT_STATES,
  type ServiceNoticeReleaseState,
} from "@primusclaw/personal-agent";
import type { AssemblyBase } from "./features-base.js";

type Dependencies = Pick<AssemblyBase, "store" | "claw" | "exchange" | "plugins" | "logger">;
type Attempt = Parameters<Dependencies["store"]["noticeReports"]["finish"]>[0];

/** A release can beat Claw recording the webhook answer. A 409 while still pending is not final.
 * The route currently conveys the state in its message; an unfamiliar answer stays queued. */
function finalAnswer(error: unknown): boolean {
  if (!(error instanceof ClawError)) return false;
  if (error.status === 404 && error.code === "not_found") return true;
  if (error.status !== 409 || error.code !== "not_held") return false;
  try {
    const body = JSON.parse(error.detail) as { message?: unknown };
    return SERVICE_NOTICE_RECIPIENT_STATES.some(
      (state) => state !== "pending" && state !== "held" && body.message === `the notice is ${state} for you, not held`,
    );
  } catch {
    return false;
  }
}

/** A refreshed exchange token can belong to another account. Use it only once its owner is known. */
async function boundToken({ store, exchange, plugins }: Dependencies, report: Attempt): Promise<string | undefined> {
  if (!exchange.enabled) return undefined;
  const token = await exchange.tokenFor(report.userId);
  if (!token.ok) return undefined;
  const bound = store.links.boundClawUser(report.userId, token.value);
  if (bound?.clawUserId !== report.clawUserId) return undefined;
  if (!bound.current && (await plugins.identityLookup.ownerOfKey(token.value))?.id !== report.clawUserId)
    return undefined;
  return token.value;
}

/** Fixed categories only: neither a response body nor a transport error's text belongs in logs. */
function failureFields(error: unknown) {
  if (error instanceof ClawError) return { status: error.status };
  if (error instanceof ClawUnreachable) return { error: "unreachable" };
  if (error instanceof ClawAnswerInvalid) return { error: "invalid_answer" };
  return { error: "unknown" };
}

async function post(base: Dependencies, report: Attempt): Promise<void> {
  const { store, claw, logger } = base;
  const { userId, clawUserId, notificationId, state } = report;
  let key: string | undefined;
  try {
    key = store.links.getKey(userId) ?? (await boundToken(base, report));
  } catch {
    logger.warn("A service notice report is waiting for a credential");
    return;
  }
  // A token exchange can straddle the deadline even when the claim was in time.
  if (store.now() >= report.expiresAt) {
    store.noticeReports.finish(report);
    return;
  }
  if (!key || store.links.clawUserIdOf(userId) !== clawUserId || !claw.notifications.reportNoticeState) return;
  try {
    await claw.notifications.reportNoticeState(key, notificationId, state);
  } catch (error) {
    if (!finalAnswer(error)) {
      logger.warn("A service notice report will be retried", failureFields(error));
      return;
    }
  }
  store.noticeReports.finish(report);
}

export async function reportNotice(
  base: Dependencies,
  userId: string,
  notificationId: string,
  state: ServiceNoticeReleaseState,
  clawUserId?: string,
): Promise<void> {
  const { links } = base.store;
  if (!clawUserId || (links.clawUserIdOf(userId) !== clawUserId && !links.needsClawUserId(userId))) return;
  const attempt = base.store.noticeReports.begin({ userId, clawUserId, notificationId, state });
  if (attempt) await post(base, attempt);
}

/** Separate from releasing messages: a backlog of reports must not delay today's deliveries. */
export async function retryNoticeReports(base: Dependencies): Promise<void> {
  base.store.noticeReports.purgeExpired();
  const until = base.store.now() + 10;
  for (let i = 0; i < 20 && base.store.now() < until; i++) {
    const attempt = base.store.noticeReports.claimDue();
    if (!attempt) return;
    await post(base, attempt);
  }
}
