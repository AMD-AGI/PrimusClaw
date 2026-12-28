// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { ServiceNoticeReleaseState } from "@primusclaw/personal-agent";
import { type StoreContext, tokenHex } from "./context.js";
import { col } from "./database.js";

/** Match Claw's default retention even when authentication fails before the notice route can answer. */
const REPORT_TTL_SECONDS = 7 * 24 * 60 * 60;

interface Report {
  readonly userId: string;
  readonly clawUserId: string;
  readonly notificationId: string;
  readonly state: ServiceNoticeReleaseState;
}

interface Attempt extends Report {
  readonly claim: string;
  readonly expiresAt: number;
}

/** Record the next try before each POST. A lost reply or a restart leaves the same outcome due, not a message to send. */
export class SqliteNoticeReports {
  constructor(private readonly ctx: StoreContext) {}

  /** The first outcome wins; a duplicate neither replaces it nor resets its backoff. */
  begin(report: Report): Attempt | undefined {
    const { db, now, random } = this.ctx;
    const claim = tokenHex(random, 16);
    const createdAt = now();
    const added = db.durably(() =>
      db.run(
        `INSERT INTO notice_reports (aad_id, claw_user_id, notification_id, state, retry_at, delay_seconds, claim, created_at)
         VALUES (?, ?, ?, ?, ?, 120, ?, ?) ON CONFLICT DO NOTHING`,
        report.userId,
        report.clawUserId,
        report.notificationId,
        report.state,
        createdAt + 60,
        claim,
        createdAt,
      ),
    );
    return added ? { ...report, claim, expiresAt: createdAt + REPORT_TTL_SECONDS } : undefined;
  }

  /** Sweep the entire expired backlog independently of the retry budget and the next scheduled attempt. */
  purgeExpired(): void {
    this.ctx.db.run("DELETE FROM notice_reports WHERE created_at <= ?", this.ctx.now() - REPORT_TTL_SECONDS);
  }

  /** Reserve one due row atomically across concurrent sweeps, doubling the delay up to one hour. */
  claimDue(): Attempt | undefined {
    const { db, now, random } = this.ctx;
    const claim = tokenHex(random, 16);
    const at = now();
    const row = db.get(
      `UPDATE notice_reports SET retry_at = ? + delay_seconds, delay_seconds = min(3600, delay_seconds * 2), claim = ?
       WHERE rowid = (SELECT rowid FROM notice_reports WHERE retry_at <= ? AND created_at > ? ORDER BY retry_at, rowid LIMIT 1)
       RETURNING aad_id, claw_user_id, notification_id, state, created_at`,
      at,
      claim,
      at,
      at - REPORT_TTL_SECONDS,
    );
    if (!row) return undefined;
    return {
      expiresAt: col.num(row, "created_at") + REPORT_TTL_SECONDS,
      userId: col.str(row, "aad_id"),
      clawUserId: col.str(row, "claw_user_id"),
      notificationId: col.str(row, "notification_id"),
      state: col.str(row, "state") as ServiceNoticeReleaseState,
      claim,
    };
  }

  /** A late answer cannot remove another attempt or a report made after an unlink. */
  finish(attempt: Attempt): void {
    this.ctx.db.run(
      "DELETE FROM notice_reports WHERE aad_id = ? AND claw_user_id = ? AND notification_id = ? AND claim = ?",
      attempt.userId,
      attempt.clawUserId,
      attempt.notificationId,
      attempt.claim,
    );
  }
}
