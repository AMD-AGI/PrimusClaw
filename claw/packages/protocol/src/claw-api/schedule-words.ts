// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * When a scheduled task runs, as a person says it: a card or a chat line never shows a cron expression that a few words say exactly.
 * Only shapes whose words name the same days and wall-clock times as the expression are put in words; any other is shown as it is. On
 * the two days a year a zone's clock skips or repeats such a time, words and expression say the same of it too: nothing (`triggers/schedule.ts`
 * of the API says what runs then).
 */

const DAYS_ZH = ["日", "一", "二", "三", "四", "五", "六"];
const DAYS_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** `field` as distinct whole numbers of [min, max], ascending; null when it is anything but a number or a list of them. */
function numbers(field: string, min: number, max: number): number[] | null {
  if (!/^\d{1,2}(,\d{1,2}){0,6}$/.test(field)) return null;
  const all = [...new Set(field.split(",").map(Number))].sort((a, b) => a - b);
  return all.every((n) => n >= min && n <= max) ? all : null;
}

/** The days of the week a field names (0 is Sunday), Monday first; null for a form not read here. */
function weekdays(field: string): number[] | null {
  const digits = field.toLowerCase().replace(/[a-z]{3}/g, (name) => {
    const at = DAY_NAMES.indexOf(name);
    return at < 0 ? name : String(at);
  });
  const range = /^([1-6])-([1-7])$/.exec(digits);
  const days = range
    ? Array.from({ length: Math.max(0, Number(range[2]) - Number(range[1]) + 1) }, (_, i) => Number(range[1]) + i)
    : numbers(digits, 0, 7);
  if (!days?.length) return null;
  return [...new Set(days.map((d) => d % 7))].sort((a, b) => (a || 7) - (b || 7));
}

const two = (n: number): string => String(n).padStart(2, "0");
/** "a", "a and b", "a, b and c". */
const listed = (items: readonly string[], and: string, comma: string): string =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(comma)}${and}${items[items.length - 1] ?? ""}`;

/** A time zone as a person says it: Beijing time by its name, any other as its IANA name. */
export function zoneWords(timezone: string, zh: boolean): string {
  return timezone === "Asia/Shanghai" ? (zh ? "北京时间" : "Beijing time") : timezone;
}

/** Which days a schedule fires on, or null: every day, weekdays, some days of the week, or one day of the month that every month has. */
function daysInWords(dom: string, dow: string, zh: boolean): string | null {
  if (dom === "*" && dow === "*") return zh ? "每天" : "every day";
  if (dow === "*") {
    const day = numbers(dom, 1, 28);
    return day?.length === 1 ? (zh ? `每月 ${String(day[0])} 日` : `on day ${String(day[0])} of every month`) : null;
  }
  // (a day of the month and a day of the week together mean either of them)
  const days = dom === "*" ? weekdays(dow) : null;
  if (!days) return null;
  if (days.length === 7) return zh ? "每天" : "every day";
  if (days.join() === "1,2,3,4,5") return zh ? "周一到周五" : "Monday to Friday";
  return zh ? `每周${days.map((d) => DAYS_ZH[d]).join("、")}` : `every ${listed(days.map((d) => DAYS_EN[d] ?? ""), " and ", ", ")}`;
}

/**
 * A five-field cron `schedule` in `timezone` in words: "每天 09:00（北京时间）", "every Monday and Thursday at 18:30 (Europe/Berlin)". One
 * that is not put in words keeps its expression: "0 9-17 * * *（北京时间）".
 */
export function scheduleWords(schedule: string, timezone: string, zh: boolean): string {
  const zone = zoneWords(timezone, zh);
  const [minute = "", hour = "", dom = "", month = "", dow = "", ...more] = schedule.trim().split(/\s+/);
  const minutes = numbers(minute, 0, 59);
  const hours = numbers(hour, 0, 23);
  const days = month === "*" && more.length === 0 ? daysInWords(dom, dow, zh) : null;
  let words = schedule.trim();
  if (days !== null && minutes?.length === 1 && hours) {
    const times = hours.map((h) => `${two(h)}:${two(minutes[0] ?? 0)}`);
    words = zh ? `${days} ${listed(times, " 和 ", "、")}` : `${days} at ${listed(times, " and ", ", ")}`;
  }
  return zh ? `${words}（${zone}）` : `${words} (${zone})`;
}
