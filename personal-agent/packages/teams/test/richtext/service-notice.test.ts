// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A platform service's notice as Teams shows it: only the notice's own https links are links. */
import assert from "node:assert/strict";
import test from "node:test";
import { serviceNoticeMarkdown } from "@primusclaw/personal-agent";
import { DEFAULT_STYLE } from "../../src/config/style.js";
import { activityOf, richActivity } from "../../src/messenger/render.js";
import { richTextActivity } from "../../src/richtext/index.js";
import { RENDERERS } from "../../src/views/index.js";

const NOTICE = {
  type: "service.notice",
  notification_id: "n-1",
  source: "pulse",
  title: 'Lint & test "retry": https://title.example.com/t done <https://angle.example.com/a>',
  body: "see http://evil.example.com/x and https://a.example.com/y\n\nHTTPS://shout.example.com/z",
  fields: [{ key: "log", value: "https://field.example.com/f" }],
  links: [
    { label: "Open", url: "https://ci.example.com/run/1" },
    { label: "Twice", url: "https://x.example.com/a)[pwn](https://other.example.com" },
    { label: "", url: "https://x.example.com/b]c" },
    { label: "Query", url: "https://q.example.com/s?a=b\\c`d" },
    { label: "plain", url: "http://ci.example.com/x" },
  ],
};

function hrefs(html: string): string[] {
  return [...html.matchAll(/<a href="([^"]*)"/gu)].map((m) => m[1] ?? "");
}

function shown(activity: Record<string, unknown>): string {
  assert.equal(activity["textFormat"], "xml");
  return String(activity["text"]);
}

/** The notice as Teams is sent it, from the body the chat app sends (`deliver.ts`). */
function noticeActivity(): Record<string, unknown> {
  return activityOf(
    { body: { type: "rich", markdown: serviceNoticeMarkdown(NOTICE), lead: false, bareLinks: false } },
    { style: DEFAULT_STYLE, renderers: RENDERERS, masker: undefined },
  );
}

test("a URL in a notice's title, body or fields stays text; only its https links are links, each one", () => {
  const html = shown(noticeActivity());
  assert.deepEqual(hrefs(html), [
    "https://ci.example.com/run/1",
    "https://x.example.com/a%29[pwn]%28https://other.example.com",
    "https://x.example.com/b]c",
    "https://q.example.com/s?a=b%5Cc%60d",
  ]);
  assert.ok(!hrefs(html).some((href) => href.includes("\\")));
});

test("an ampersand and a quote are shown as themselves, with no backslash before them", () => {
  const html = shown(noticeActivity());
  assert.ok(html.includes('Lint &amp; test "retry":'), html.slice(0, 200));
  assert.ok(!html.includes("\\&") && !html.includes('\\"'));
});

test("other rich messages still turn a written URL into a link", () => {
  const html = shown(richActivity("see https://a.example.com/y", false, undefined));
  assert.deepEqual(hrefs(html), ["https://a.example.com/y"]);
});

test("a notice that cannot be converted goes as plain text, not as markdown Teams would link", () => {
  const activity = richTextActivity("x".repeat(20_001), { bareLinks: false });
  assert.equal(activity["textFormat"], "plain");
});
