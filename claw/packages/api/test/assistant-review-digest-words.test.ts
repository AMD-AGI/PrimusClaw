// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The words of the summary of the reviews others asked of a person (assistant/review-digest.ts), without a database:
 *
 *   N1  who asked, how they ended, one line per pull request with the count, still reviewing and whether anything waits, the commands
 *   N1b the last review of a pull request is the one its line says; the lines go in the order they ended
 *   N1c at most eight pull requests are listed, the rest counted; hours; at most three askers named
 *   N1d what a person or a pull request wrote is inert, and a long name is cut
 *   N2  the summary for the one a review was sent for: whom they asked, and what needs them is a review that failed
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const MIN = 60_000;
const { reviewDigestNotice, DIGEST_LINES_MAX } = await import("../src/assistant/review-digest.js");

type Facts = Parameters<typeof reviewDigestNotice>[0];
const review = (pr: string, end: Facts["reviews"][number]["end"], at = 0, seq = 1, other = "Ada Quinn") => ({ pr, key: `amd-agi/${pr}`.toLowerCase(), other, end, at, seq });

describe("the review summary's words", () => {
  test("N1 who asked, how they ended, a line per pull request, how many are still open, and the commands", () => {
    const facts: Facts = {
      side: "reviewer",
      reviews: [
        review("Primus-SaFE#926", "changes", 1, 1), review("Primus-SaFE#926", "changes", 2, 2), review("Primus-SaFE#926", "changes", 3, 3),
        review("Primus-SaFE#927", "changes", 4, 4), review("Primus-SaFE#928", "approved_merged", 5, 5),
      ],
      reviewing: 0, needsYou: 0, spanMs: 60 * MIN,
    };
    assert.equal(reviewDigestNotice(facts, true), [
      "【代审汇总】过去 60 分钟，Ada Quinn 请你代审的 3 个 PR 有结果了（共审 5 次）：已批准并合入 1，要求修改 2。",
      "- Primus-SaFE#926：要求修改（审了 3 次）",
      "- Primus-SaFE#927：要求修改",
      "- Primus-SaFE#928：批准，已合入",
      "还在审 0 个。不需要你处理。",
      "详情：/board　间隔：/approvals summary <分钟>|off",
    ].join("\n"));
    assert.equal(reviewDigestNotice({ ...facts, reviewing: 2, needsYou: 1 }, false), [
      "[Review summary] In the last 60 min, 3 pull requests Ada Quinn asked you to review have a result (5 reviews in all): 1 approved and merged, 2 changes requested.",
      "- Primus-SaFE#926: changes requested (reviewed 3 times)",
      "- Primus-SaFE#927: changes requested",
      "- Primus-SaFE#928: approved, merged",
      "Still being reviewed: 2. 1 wait for you; see /board.",
      "Details: /board  ·  How often: /approvals summary <minutes>|off",
    ].join("\n"));
  });

  test("N1b the last review of a pull request is the one its line says, whatever order they come in; the lines go in the order they ended", () => {
    const text = reviewDigestNotice({
      side: "reviewer",
      reviews: [review("a#2", "approved_merged", 30, 9), review("a#1", "comment", 10, 3), review("a#1", "changes", 20, 4), review("a#2", "changes", 5, 1)],
      reviewing: 0, needsYou: 0, spanMs: 90 * MIN,
    }, true);
    assert.deepEqual(text.split("\n").slice(1, 3), ["- a#1：要求修改（审了 2 次）", "- a#2：批准，已合入（审了 2 次）"]);
  });

  test("N1c at most eight pull requests are listed, the rest counted; two hours is said in hours; several askers are named, three at most", () => {
    const reviews = Array.from({ length: 11 }, (_, i) => review(`r#${i + 1}`, "approved_merged", i, i + 1, ["Ann", "Bob", "Cy", "Di"][i % 4]));
    const text = reviewDigestNotice({ side: "reviewer", reviews, reviewing: 1, needsYou: 0, spanMs: 3 * 60 * MIN }, true);
    const lines = text.split("\n");
    assert.equal(DIGEST_LINES_MAX, 8);
    assert.equal(lines.filter((l) => l.startsWith("- ")).length, 8);
    assert.ok(lines.includes("另有 3 个，见 /board。"), text);
    assert.ok(lines[0]!.startsWith("【代审汇总】过去 3 小时，Ann、Bob、Cy等 4 人 请你代审的 11 个 PR 有结果了"), lines[0]);
  });

  test("N1d what a person or a pull request wrote is inert: no link, no button, no markup, and a long name is cut", () => {
    const text = reviewDigestNotice({
      side: "reviewer",
      reviews: [review("evil](https://x.example)#9", "ended", 1, 1, "[Confirm](https://x.example/ok) <b>" + "x".repeat(80))],
      reviewing: 0, needsYou: 0, spanMs: 60 * MIN,
    }, false);
    assert.ok(!text.includes("](https://"), text);
    assert.ok(!text.includes("<b>"), text);
    assert.ok(text.includes("\\[Confirm\\]\\(https:/​/x.example/ok\\)"), text);
    assert.ok(!text.includes("x".repeat(60)), "cut to a short line");
  });
});


describe("the summary for the one a review was sent for", () => {
  test("N2 whom they asked, how the reviews ended, how many are open, and what failed and waits for them", () => {
    const facts: Facts = {
      side: "requester",
      reviews: [review("demo#1", "approved_merged", 1, 1, "Bo Chen"), review("demo#2", "changes", 2, 2, "Bo Chen"), review("demo#2", "approved", 3, 3, "Bo Chen")],
      reviewing: 4, needsYou: 0, spanMs: 60 * MIN,
    };
    assert.equal(reviewDigestNotice(facts, true), [
      "【代审汇总】过去 60 分钟，你请 Bo Chen 代审的 2 个 PR 有结果了（共审 3 次）：已批准并合入 1，已批准未合入 1。",
      "- demo#1：批准，已合入",
      "- demo#2：批准，未合入（审了 2 次）",
      "还在审 4 个。不需要你处理。",
      "详情：/board　间隔：/approvals summary <分钟>|off",
    ].join("\n"));
    assert.equal(reviewDigestNotice({ ...facts, needsYou: 2 }, false), [
      "[Review summary] In the last 60 min, 2 pull requests you asked Bo Chen to review have a result (3 reviews in all): 1 approved and merged, 1 approved, not merged.",
      "- demo#1: approved, merged",
      "- demo#2: approved, not merged (reviewed 2 times)",
      "Still being reviewed: 4. 2 failed and wait for you to ask again; see /board.",
      "Details: /board  ·  How often: /approvals summary <minutes>|off",
    ].join("\n"));
    assert.ok(reviewDigestNotice({ ...facts, needsYou: 1 }, true).includes("有 1 个评审失败了，等你重发，见 /board。"));
  });
});
