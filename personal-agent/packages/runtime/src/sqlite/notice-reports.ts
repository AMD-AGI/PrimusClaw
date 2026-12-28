// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { ServiceNoticeReleaseState } from "@primusclaw/personal-agent";
import { type StoreContext, tokenHex } from "./context.js";
import { col } from "./database.js";

interface Report {
  readonly userId: string;
  readonly clawUserId: string;
  readonly notificationId: string;
  readonly state: ServiceNoticeReleaseState;
}

interface Attempt extends Report {
  readonly claim: string;
}

/** Record the next try before each POST. A lost reply or a restart leaves the same outcome due, not a message to send. */
export class SqliteNoticeReports {
  constructor(private readonly ctx: StoreContext) {}

  /** The first outcome wins; a duplicate neither replaces it nor resets its backoff. */
  begin(report: Report): Attempt | undefined {
    const { db, now, random } = this.ctx;
    const claim = tokenHex(random, 16);
    const added = db.durably(() =>
      db.run(
        `INSERT INTO notice_reports (aad_id, claw_user_id, notification_id, state, retry_at, delay_seconds, claim)
       VALUES (?, ?, ?, ?, ?, 120, ?) ON CONFLICT DO NOTHING`,
        report.userId,
        report.clawUserId,
        report.notificationId,
        report.state,
        now() + 60,
        claim,
      ),
    );
    return added ? { ...report, claim } : undefined;
  }

  /** Reserve one due row atomically across concurrent sweeps, doubling the delay up to one hour. */
  claimDue(): Attempt | undefined {
    const { db, now, random } = this.ctx;
    const claim = tokenHex(random, 16);
    const at = now();
    const row = db.get(
      `UPDATE notice_reports SET retry_at = ? + delay_seconds, delay_seconds = min(3600, delay_seconds * 2), claim = ?
       WHERE rowid = (SELECT rowid FROM notice_reports WHERE retry_at <= ? ORDER BY retry_at, rowid LIMIT 1)
       RETURNING aad_id, claw_user_id, notification_id, state`,
      at,
      claim,
      at,
    );
    if (!row) return undefined;
    return {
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
