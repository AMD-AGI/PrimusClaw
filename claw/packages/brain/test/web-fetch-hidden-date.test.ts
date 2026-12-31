// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A page that shows a moment as "16 Jul" (or leaves it to a script) and keeps the whole date in `datetime`, as GitHub's release pages
 * do, keeps that date once it is flattened to text. Read without it, a release could be told only "on 16 July", its year unknown.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { hiddenDate, htmlToMarkdown } = await import("../src/tools/web/fetch.js");

test("HD1 a date shown without its year carries the whole one, as a release page writes it", async () => {
  const html = `<div>alice released this <relative-time class="no-wrap" prefix="" datetime="2026-07-16T03:28:58Z">
        16 Jul 03:28
      </relative-time></div>
    <h3>v1.2 <time datetime="2026-07-16">last month</time></h3>`;
  const md = await htmlToMarkdown(html);
  assert.match(md, /released this 16 Jul 03:28 \(2026-07-16T03:28:58Z\)/);
  assert.match(md, /### v1\.2 last month \(2026-07-16\)/);
});

test("HD2 an element with no text, which a script would fill, keeps its date, inside elements with no text too", async () => {
  assert.match(await htmlToMarkdown(`<p>signed <relative-time datetime="2026-07-16 03:12:36 UTC"></relative-time> by bob</p>`),
    /signed +\(2026-07-16 03:12:36 UTC\) +by bob/);
  assert.match(await htmlToMarkdown(`<p>a</p><div><span><relative-time datetime="2026-07-16"></relative-time></span></div><p>b</p>`),
    /^a\n\n *\(2026-07-16\) *\n\nb$/);
});

test("HD3 nothing is added where the year is shown, or datetime is no date of a year", async () => {
  for (const [html, md] of [
    [`<p>on <time datetime="2026-07-16">16 July 2026</time></p>`, "on 16 July 2026"],
    [`<p>takes <time datetime="PT2H">2 hours</time></p>`, "takes 2 hours"],
    [`<p>every <time datetime="07-16">16 July</time></p>`, "every 16 July"],
    [`<p>on <time>16 July</time></p>`, "on 16 July"],
    ["<p>a</p><div><span></span></div><p>b</p>", "a\n\nb"],
    ["<p>x<span></span>y</p>", "xy"],
  ] as const) assert.equal(await htmlToMarkdown(html), md, html);
  // Only a date's own characters: an attribute never carries a line, a link or a delimiter into the text.
  for (const bad of ["2026-07-16\n---", "2026-07-16 [a](https://evil.example)", `2026-07-16T03:28:58Z${" ".repeat(9)}x`, "", null, undefined,
    // no day of the calendar, no time of a day, no offset
    "2026-99-99", "2026-02-30", "2025-02-29", "2026-00-10", "2026-07-16T29:00Z", "2026-07-16T03:99Z", "2026-07-16T03:28:58+99:99"]) {
    assert.equal(hiddenDate("16 Jul", bad), null, String(bad));
  }
  for (const good of ["2024-02-29", "2026-07-16T03:28", "2026-07-16T23:59:59.123+08:00", "2026-12-31 00:00:00 UTC"]) {
    assert.equal(hiddenDate("16 Jul", ` ${good} `), good);
  }
});
