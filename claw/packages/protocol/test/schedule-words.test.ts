// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A cron schedule in words: only where the words say exactly the same firings, else the expression itself. */

import test from "node:test";
import assert from "node:assert/strict";

import { scheduleWords, zoneWords } from "../src/claw-api/index.js";

const BJ = "Asia/Shanghai";

test("a schedule that a few words say exactly is said in them, in both languages", () => {
  for (const [cron, zh, en] of [
    ["0 9 * * *", "每天 09:00", "every day at 09:00"],
    ["5 0 * * *", "每天 00:05", "every day at 00:05"],
    ["30 8 * * 1-5", "周一到周五 08:30", "Monday to Friday at 08:30"],
    ["30 8 * * MON-FRI", "周一到周五 08:30", "Monday to Friday at 08:30"],
    ["0 18 * * 5,1,2,3,4", "周一到周五 18:00", "Monday to Friday at 18:00"],
    ["0 9 * * 1", "每周一 09:00", "every Monday at 09:00"],
    ["0 9 * * mon,thu", "每周一、四 09:00", "every Monday and Thursday at 09:00"],
    ["0 9 * * 0", "每周日 09:00", "every Sunday at 09:00"],
    ["0 9 * * 7", "每周日 09:00", "every Sunday at 09:00"],
    ["0 9 * * 0,6", "每周六、日 09:00", "every Saturday and Sunday at 09:00"],
    ["0 9 * * 1,3,5", "每周一、三、五 09:00", "every Monday, Wednesday and Friday at 09:00"],
    ["0 9 * * 5-7", "每周五、六、日 09:00", "every Friday, Saturday and Sunday at 09:00"],
    ["0 9 * * 1-7", "每天 09:00", "every day at 09:00"],
    ["0 18,9 * * *", "每天 09:00 和 18:00", "every day at 09:00 and 18:00"],
    ["15 9,12,18 * * 1-5", "周一到周五 09:15、12:15 和 18:15", "Monday to Friday at 09:15, 12:15 and 18:15"],
    ["0 9 1 * *", "每月 1 日 09:00", "on day 1 of every month at 09:00"],
    ["  0  9 * * * ", "每天 09:00", "every day at 09:00"],
  ] as const) {
    assert.equal(scheduleWords(cron, BJ, true), `${zh}（北京时间）`, cron);
    assert.equal(scheduleWords(cron, "Europe/Berlin", false), `${en} (Europe/Berlin)`, cron);
  }
});

test("any other schedule keeps its expression", () => {
  for (const cron of [
    "0 9 13 * 5", // (either of the two days, not both)
    "0 9 31 * *", // (no such day in five months)
    "0 9 1,15 * *",
    "0 9 * 1 *",
    "0 9-17 * * *",
    "0 */2 * * *",
    "*/30 9 * * *",
    "0,30 9 * * *",
    "0 * * * *",
    "0 9 * * 5-1",
    "0 9 * * 1#1",
    "0 9 * * L",
    "0 9 L * *",
    "0 9 * * 1-5/2",
    "0 24 * * *",
    "0 0 9 * * *",
    "@daily",
    "",
  ])
    assert.equal(scheduleWords(cron, BJ, true), `${cron}（北京时间）`, cron);
});

test("Beijing time is said by its name, any other zone by its own", () => {
  assert.deepEqual([zoneWords(BJ, true), zoneWords(BJ, false)], ["北京时间", "Beijing time"]);
  assert.deepEqual([zoneWords("UTC", true), zoneWords("America/New_York", false)], ["UTC", "America/New_York"]);
});
