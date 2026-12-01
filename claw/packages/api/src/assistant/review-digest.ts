// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The summary of the reviews others asked of a person, and of the reviews their coordinator sent for them: one message per person, at most
 * once every `/approvals summary` minutes (an hour unless they set otherwise), instead of a line when each review starts and another when it
 * ends.
 *
 * A review someone else asked of a person (their item, `params.requested_by`) is marked as it closes (`params.review_digest`, written by
 * `freezeRequesterView`, the one place every close passes through), unless the person closed it themself (a stop, a restart). The sweep says,
 * `/approvals summary` minutes after the first of a person's marks, what became of those reviews: per pull request (reviewed three times is
 * one line, with the count), how each ended (approved and merged, changes requested, comment only, stopped), how many are still being reviewed, and whether
 * anything waits for the person. A person with no mark is never told anything. What needs the person is never in here: a held merge, a
 * failed review and a question reach them at once (`review-items.ts`), and the end of a review they started themselves has its own notice.
 *
 * The interval is the terminal summary's (`/approvals summary <minutes>|off`, 15 to 1440, 60 by default; `terminalSummaryMinutes`), so the
 * person has one number to remember; it is 60 where remote agents are not enabled, as nothing can set it there. Off (0) says nothing and
 * drops the marks: the results are on the board. `/approvals off` is the terminal's own switch and does not reach here.
 *
 * Told once: the summary is stored in the transaction that clears the marks (`storeSystemNotice`), under a key made of the person and their
 * first mark, so a crash before the commit leaves the marks and a second replica or a second pass stores nothing a second time. Announced
 * after the commit, as a notice of the assistant's chat, so the person's quiet hours and pause hold it as they hold every message.
 *
 * The same for the other half: a review sent for the person by their coordinator (`params.origin = "on_behalf"`, from the message's
 * `channel_context.via`, kept by its handoff) is not pushed to them stage by stage either (the personal agent says nothing of its receipt, its
 * card or its progress). It is marked `params.requester_digest` as it closes, and the person is told in one message, in the same way and at the
 * same interval, how the reviews they sent ended. A failure and a conflict still reach them at once.
 */
import pino from "pino";
import { TERMINAL_SUMMARY } from "@claw/protocol";
import { CLAW_ASSISTANT_ENABLED, CLAW_ASSISTANT_REVIEW_ITEMS, CLAW_REMOTE_AGENTS_ENABLED } from "../config.js";
import { db, inTransaction, type Querier } from "../infra/db.js";
import { terminalSummaryMinutes } from "../remote-agents/store.js";
import { inertMd } from "./inert-md.js";
import { personWritesChinese, storeSystemNotice } from "./outbound.js";
import { frozenRequesterView } from "./requester-view.js";
import { span } from "./terminal-digest.js";

const logger = pino({ name: "assistant-review-digest" });

/** How many pull requests a summary lists; the rest are counted. */
export const DIGEST_LINES_MAX = 8;
/** How many people one pass looks at. */
const PER_PASS = 100;
const NAME_MAX = 40;

/** How a review ended, for the one who was asked to do it. */
export type DigestEnd = "approved_merged" | "merged" | "approved" | "changes" | "comment" | "stopped" | "ended";

/** The order the tally lists them in. */
const ENDS: readonly DigestEnd[] = ["approved_merged", "merged", "approved", "changes", "comment", "stopped", "ended"];

const TALLY: Record<"zh" | "en", Record<DigestEnd, string>> = {
  zh: { approved_merged: "已批准并合入", merged: "已合入", approved: "已批准未合入", changes: "要求修改", comment: "仅评论", stopped: "已停止", ended: "已结束" },
  en: { approved_merged: "approved and merged", merged: "merged", approved: "approved, not merged", changes: "changes requested", comment: "comment only", stopped: "stopped", ended: "ended" },
};
const LINE: Record<"zh" | "en", Record<DigestEnd, string>> = {
  zh: { approved_merged: "批准，已合入", merged: "已合入", approved: "批准，未合入", changes: "要求修改", comment: "仅评论", stopped: "已停止", ended: "已结束" },
  en: { approved_merged: "approved, merged", merged: "merged", approved: "approved, not merged", changes: "changes requested", comment: "comment only", stopped: "stopped", ended: "ended" },
};

/**
 * How an ended review stands, from the view frozen when it closed: the conclusion it posted and whether the pull request was merged; a
 * review that closed with neither and was stopped (it could not run, its pull request was closed, the requester stopped it) is stopped.
 */
export function digestEnd(view: { status?: string; verdict?: string | null; merged?: boolean } | null): DigestEnd {
  const merged = view?.merged === true;
  switch (view?.verdict) {
    case "approve": return merged ? "approved_merged" : "approved";
    case "request_changes": return "changes";
    case "comment": return merged ? "merged" : "comment";
    default: return merged ? "merged" : view?.status === "stopped" ? "stopped" : "ended";
  }
}

/** Whose summary it is: the one a review was asked of, or the one it was sent for. */
export type DigestSide = "reviewer" | "requester";

/** One ended review of a summary. */
export interface DigestReview {
  /** `repo#number` as the summary names it, and the key two reviews of one pull request share. */
  pr: string;
  key: string;
  /** The other one: who asked it of the person (their summary as the reviewer), or who reviewed it (as the one it was sent for). */
  other: string;
  end: DigestEnd;
  /** When it was marked (ms), and its number on the board: the order, and which of a pull request's reviews is the last. */
  at: number;
  seq: number;
}

/** What a summary is written from. */
export interface DigestFacts {
  side: DigestSide;
  reviews: DigestReview[];
  /**
   * The person's reviews that are still open: being reviewed, and what needs them (as the reviewer, the ones that wait for them; as the
   * one it was sent for, the ones that failed and are theirs to ask again).
   */
  reviewing: number;
  needsYou: number;
  /** From the first of the reviews' marks to now (ms). */
  spanMs: number;
}

/** A name another system recorded, made inert for markdown and kept to one short line. */
function nameOf(raw: string, zh: boolean): string {
  const one = raw.replace(/\s+/gu, " ").trim();
  const clipped = [...one].length > NAME_MAX ? `${[...one].slice(0, NAME_MAX - 1).join("")}…` : one;
  return inertMd(clipped) || (zh ? "同事" : "a colleague");
}

/**
 * The summary: a line that says who asked, how many pull requests have a result and how they ended; one line per pull request (a pull
 * request reviewed several times is one line, the last review's result and how many there were), at most `DIGEST_LINES_MAX`; how many are
 * still being reviewed and whether anything waits for the person; and where to look and how to change the interval. A pure function of
 * `facts`: every word that came from a person or a pull request goes through `inertMd`.
 */
export function reviewDigestNotice(facts: DigestFacts, zh: boolean): string {
  const lang = zh ? "zh" : "en";
  const byPr = new Map<string, DigestReview[]>();
  for (const r of facts.reviews) byPr.set(r.key, [...(byPr.get(r.key) ?? []), r]);
  const lines = [...byPr.values()].map((group) => {
    const last = group.reduce((a, b) => (b.at > a.at || (b.at === a.at && b.seq > a.seq) ? b : a));
    return { pr: last.pr, end: last.end, times: group.length, at: last.at, seq: last.seq };
  }).sort((a, b) => a.at - b.at || a.seq - b.seq);
  const tally = ENDS.map((e) => [e, lines.filter((l) => l.end === e).length] as const).filter(([, n]) => n > 0)
    .map(([e, n]) => (zh ? `${TALLY.zh[e]} ${n}` : `${n} ${TALLY.en[e]}`)).join(zh ? "，" : ", ");
  const others = [...new Set(facts.reviews.map((r) => r.other))].map((n) => nameOf(n, zh));
  const who = others.length > 3
    ? (zh ? `${others.slice(0, 3).join("、")}等 ${others.length} 人` : `${others.slice(0, 3).join(", ")} and ${others.length - 3} more`)
    : others.join(zh ? "、" : ", ");
  const mine = facts.side === "requester";
  const total = facts.reviews.length;
  const prs = lines.length;
  const during = span(facts.spanMs, zh);
  const times = total > prs ? (zh ? `（共审 ${total} 次）` : ` (${total} reviews in all)`) : "";
  const head = zh
    ? `【代审汇总】过去 ${during}，${mine ? `你请 ${who} 代审` : `${who} 请你代审`}的 ${prs} 个 PR 有结果了${times}：${tally}。`
    : `[Review summary] In the last ${during}, ${prs} pull request${prs === 1 ? "" : "s"} ${mine ? `you asked ${who} to review` : `${who} asked you to review`} ${prs === 1 ? "has" : "have"} a result${times}: ${tally}.`;
  const shown = lines.slice(0, DIGEST_LINES_MAX).map((l) => {
    const count = l.times > 1 ? (zh ? `（审了 ${l.times} 次）` : ` (reviewed ${l.times} times)`) : "";
    return `- ${inertMd(l.pr)}${zh ? "：" : ": "}${LINE[lang][l.end]}${count}`;
  });
  const more = lines.length > DIGEST_LINES_MAX
    ? [zh ? `另有 ${lines.length - DIGEST_LINES_MAX} 个，见 /board。` : `${lines.length - DIGEST_LINES_MAX} more; see /board.`] : [];
  const open = zh ? `还在审 ${facts.reviewing} 个。` : `Still being reviewed: ${facts.reviewing}. `;
  const need = facts.needsYou > 0
    ? (mine
      ? (zh ? `有 ${facts.needsYou} 个评审失败了，等你重发，见 /board。` : `${facts.needsYou} failed and wait for you to ask again; see /board.`)
      : (zh ? `有 ${facts.needsYou} 个在等你处理，见 /board。` : `${facts.needsYou} wait for you; see /board.`))
    : (zh ? "不需要你处理。" : "Nothing needs you.");
  const commands = zh ? "详情：/board　间隔：/approvals summary <分钟>|off" : "Details: /board  ·  How often: /approvals summary <minutes>|off";
  return [head, ...shown, ...more, `${open}${need}`, commands].join("\n");
}

/** The interval the person chose (`/approvals summary`); the default where nothing can set it (remote agents are off, so is that table). */
export async function reviewDigestMinutes(owner: string, q: Querier): Promise<number> {
  return CLAW_REMOTE_AGENTS_ENABLED ? terminalSummaryMinutes(owner, q) : TERMINAL_SUMMARY.defaultMinutes;
}

/**
 * `reviewDigestMinutes` as SQL over `claw_work_items w`, with the owner's setting joined: the same rule (`terminalSummaryMinutes`, a stored
 * whole number of minutes, 0 or more, else the default), so that the people a pass takes are the ones whose own interval is up. Taking the ones
 * past the shortest interval and cutting the list there would let people with long intervals fill it on every pass and keep a person with a
 * short one waiting. The rule is asked again under the lock before anything is said.
 */
const INTERVAL_MINUTES = CLAW_REMOTE_AGENTS_ENABLED
  ? `COALESCE(CASE WHEN s.summary_minutes >= 0 THEN s.summary_minutes END, ${TERMINAL_SUMMARY.defaultMinutes})`
  : String(TERMINAL_SUMMARY.defaultMinutes);

interface MarkedRow {
  item_id: string;
  seq: number;
  params: Record<string, unknown>;
  router_sid: string;
}

/**
 * What differs between the two halves: the mark an item carries for it, and who the person is on the item (the reviewer is the item's owner;
 * the one it was sent for is `params.requested_by`, for an item that was sent on their behalf). Constants of the code, never input.
 */
const SIDES: Record<DigestSide, { mark: string; person: string; other: (p: Record<string, unknown>) => string; openOf: string }> = {
  reviewer: {
    mark: "review_digest", person: "w.user_id", other: (p) => String(p.requester_label ?? ""),
    // what is open for the reviewer: reviews others asked of them; what needs them: the ones waiting for their hands
    openOf: `w.kind = 'review' AND w.board_state <> 'done' AND w.params ? 'requested_by'`,
  },
  requester: {
    // (the reviewer's name, else who the review acts as, as the rest of Claw names them; the personal agent leaves the name out when it has none)
    mark: "requester_digest", person: "w.params->>'requested_by'", other: (p) => [p.acting_as_name, p.acting_as].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "",
    // what is open for the one it was sent for: the reviews sent on their behalf
    openOf: `w.kind = 'review' AND w.board_state <> 'done' AND w.params->>'origin' = 'on_behalf'`,
  },
};

/** The review a marked item is, as a summary names it. */
function reviewOf(row: MarkedRow, side: DigestSide): DigestReview {
  const pr = row.params.pr as { owner?: unknown; repo?: unknown; number?: unknown } | undefined;
  const name = `${String(pr?.repo ?? "")}#${String(pr?.number ?? "")}`;
  const key = `${String(pr?.owner ?? "")}/${name}`.toLowerCase();
  const at = Number((row.params[SIDES[side].mark] as { at?: unknown } | undefined)?.at);
  return {
    pr: name, key, other: SIDES[side].other(row.params), end: digestEnd(frozenRequesterView(row.params)),
    at: Number.isFinite(at) ? at : 0, seq: Number(row.seq),
  };
}

/**
 * One pass over one half: every person whose first mark is old enough is told, once, what became of their reviews since. Under the marked rows'
 * lock (`FOR UPDATE SKIP LOCKED`: a replica that got there first is not waited for, and a row another transaction holds is left for the next
 * pass) the marks are cleared and the summary stored in one transaction. A mark on an item that is not closed (it was opened again) is left,
 * and the item is counted as still being reviewed.
 */
async function sweepSide(side: DigestSide, now: number, perPass: number, out: { told: number; dropped: number }): Promise<void> {
  const { mark, person, openOf } = SIDES[side];
  const at = `(w.params->'${mark}'->>'at')::float8`;
  const join = CLAW_REMOTE_AGENTS_ENABLED ? `LEFT JOIN claw_remote_approval_settings s ON s.owner_user_id = ${person}` : "";
  const due = (await db.query(
    `SELECT ${person} AS person FROM claw_work_items w ${join}
      WHERE w.kind = 'review' AND w.board_state = 'done' AND w.params ? '${mark}'
      GROUP BY ${person}${join ? ", s.summary_minutes" : ""}
     HAVING MIN(${at}) <= $1::float8 - (${INTERVAL_MINUTES})::float8 * 60000
      ORDER BY MIN(${at}) LIMIT $2`,
    [now, perPass],
  )).rows as Array<{ person: string }>;
  for (const { person: user } of due) {
    try {
      const said = await inTransaction(async (q) => {
        const rows = (await q(
          `SELECT w.item_id, w.seq, w.params, a.session_id AS router_sid
             FROM claw_work_items w JOIN claw_assistants a ON a.user_id = ${person}
            WHERE ${person} = $1 AND w.kind = 'review' AND w.board_state = 'done' AND w.params ? '${mark}'
            ORDER BY ${at}, w.seq
              FOR UPDATE OF w SKIP LOCKED`,
          [user],
        )).rows as MarkedRow[];
        const reviews = rows.map((r) => reviewOf(r, side));
        if (!reviews.length) return null;
        const firstAt = Math.min(...reviews.map((r) => r.at));
        const minutes = await reviewDigestMinutes(user, q);
        if (minutes !== 0 && now - firstAt < minutes * 60_000) return null;
        await q(`UPDATE claw_work_items SET params = params - '${mark}' WHERE item_id = ANY($1::text[])`, [rows.map((r) => r.item_id)]);
        if (minutes === 0) return { dropped: true as const };
        const open = (await q(
          side === "reviewer"
            ? `SELECT count(*) FILTER (WHERE w.board_state = 'needs_you')::int AS needs, count(*) FILTER (WHERE w.board_state <> 'needs_you')::int AS reviewing
                 FROM claw_work_items w WHERE w.user_id = $1 AND ${openOf}`
            : `SELECT count(*) FILTER (WHERE w.last_report_kind = 'failed')::int AS needs, count(*) FILTER (WHERE w.last_report_kind IS DISTINCT FROM 'failed')::int AS reviewing
                 FROM claw_work_items w WHERE w.params->>'requested_by' = $1 AND ${openOf}`,
          [user],
        )).rows[0] as { needs: number; reviewing: number };
        const zh = await personWritesChinese(q, user, "", side === "reviewer" ? String(rows[0]?.params.requested_by ?? "") || null : null);
        const text = reviewDigestNotice({ side, reviews, reviewing: Number(open.reviewing), needsYou: Number(open.needs), spanMs: now - firstAt }, zh);
        const stored = await storeSystemNotice(q, { userId: user, sessionId: String(rows[0]?.router_sid), text, key: `${mark.replace("_", "-")}:${user}:${firstAt}` });
        return { told: true as const, announce: stored?.announce };
      });
      if (!said) continue;
      if ("dropped" in said) { out.dropped += 1; continue; }
      await said.announce?.().catch((err: unknown) => logger.warn({ err: (err as Error)?.message, userId: user }, "assistant.review_digest_announce_failed"));
      out.told += 1;
    } catch (err) {
      logger.warn({ err: (err as Error)?.message, userId: user, side }, "assistant.review_digest_failed");
    }
  }
}

/** One pass: the reviewers' summaries, then the summaries for the ones a review was sent for. */
export async function runReviewDigestSweep(now: number = Date.now(), perPass: number = PER_PASS): Promise<{ told: number; dropped: number }> {
  const out = { told: 0, dropped: 0 };
  if (!CLAW_ASSISTANT_ENABLED || !CLAW_ASSISTANT_REVIEW_ITEMS) return out;
  await sweepSide("reviewer", now, perPass, out);
  await sweepSide("requester", now, perPass, out);
  return out;
}
