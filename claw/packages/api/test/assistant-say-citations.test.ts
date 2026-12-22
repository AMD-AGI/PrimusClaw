// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a router's `say` cites (`assistant/citations.ts`, `CLAW_ASSISTANT_CITATIONS`): only what Brain sent in the request's `_meta`
 * from the turn's own lookups, checked again, stored with the message and sent to the channel; never the model's own `sources`.
 *
 *   SC1 an entry is kept only with a number 1..8 used once and cited in the text, an address that can be a source and needs no
 *       masking, and a known kind; what Brain dropped is counted with the rest
 *   SC2 a title is one plain line: no control, direction or markup character, no address, at most 80 code points, redacted
 *   SC3 all of a message's sources fit `SAY_SOURCES_MAX_BYTES`, so the longest message with its sources stays under 16 KiB
 *   SC4 a router turn's request names say as the citing tool, and the API's GitHub server as a source only when the turn has it,
 *       and the addresses the user wrote, which a page read may confirm; off, neither, and the prompt asks for links as before
 *   SC8 only what makes a link as CommonMark with GitHub's autolinks reads it, its escapes resolved, keeps a text from citing; a
 *       source whose number such a text writes is counted apart from one the text never writes
 *   SC10 an angle-bracket placeholder (`<registry>`, `<id>`) makes no link, so an answer that writes one still cites; anything with an
 *        address inside the brackets, a closing tag, a tag with an attribute or an anchor (`<a href>`) still does
 *   SC11 a say Brain asked to cite the pages its turn read (`offeredPages`) is told what to do when it cites none, from why
 *
 * Over the wire and on a real Postgres: `assistant-say-citations-db.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";

process.env.CLAW_ASSISTANT_ENABLED = "true";
process.env.CLAW_ASSISTANT_CITATIONS = "true";

const {
  saySources, sourceTitle, citedNumbers, makesLink, routerCite, citeLinkServers, userAddresses, SAY_SOURCES_MAX_BYTES, SAY_SOURCE_TITLE_MAX, USER_ADDRESSES_MAX,
  offeredPages, citationNeeded,
} = await import("../src/assistant/citations.js");
const { TURN_STATE_HEADER } = await import("../src/assistant/prompts.js");
const { renderRouterReadSection, ROUTER_CITE_PROMPT_VERSION } = await import("../src/assistant/prompts.js");
const { CITE_DROPPED_META, CITE_OFFERED_META, CITE_SOURCES_META, GITHUB_MCP_SERVER } = await import("@claw/protocol");

const PR = "https://github.com/AMD-AGI/PrimusClaw/pull/309";
const meta = (sources: unknown[], dropped?: Record<string, number>) => ({ [CITE_SOURCES_META]: sources, ...(dropped ? { [CITE_DROPPED_META]: dropped } : {}) });
const pr = (n: number, extra: Record<string, unknown> = {}) => ({ n, url: PR, title: "AMD-AGI/PrimusClaw#309 perf", kind: "github_pr", ...extra });

test("SC1 an entry is kept only when it is well formed and cited in the text; Brain's drops are counted with the rest", () => {
  const text = "已合入 [1]，见 [2] 与 [3]；[7] [8]";
  assert.deepEqual([...citedNumbers(text)].sort(), [1, 2, 3, 7, 8]);
  const out = saySources(meta([
    pr(1),
    pr(2, { url: "javascript:alert(1)" }),
    pr(3, { kind: "secret_kind" }),
    pr(1, { title: "the same number again" }),
    pr(5),
    pr(7, { url: `${PR}?access_token=ghp_${"a".repeat(36)}` }),
    pr(7, { url: `https://gist.example/ghp_${"a".repeat(36)}/raw` }),
    pr(8, { url: "https://user:pw@github.com/x" }),
    pr(8, { url: "https://bucket.example/r?X-Amz-Signature=QXdlc29tZVZlcnlTZWNyZXRTaWduYXR1cmU%3D" }),
    pr(0), pr(9), pr(2.5), { url: PR, kind: "github_pr" }, "https://github.com/x", null,
  ], { not_in_turn: 2, invalid: 1, over_cap: 1 }), text);
  assert.deepEqual(out.sources, [pr(1)]);
  assert.deepEqual(out.counts, { cited: 1, dropped_not_in_turn: 2, dropped_invalid: 1 + 13, dropped_over_cap: 1, unreferenced: 1, suppressed_link_text: 0 });
  assert.deepEqual(saySources(undefined, text), {
    sources: [], counts: { cited: 0, dropped_not_in_turn: 0, dropped_invalid: 0, dropped_over_cap: 0, unreferenced: 0, suppressed_link_text: 0 },
  });
  assert.deepEqual(saySources({ [CITE_SOURCES_META]: "x", [CITE_DROPPED_META]: { not_in_turn: -3, invalid: "9" } }, text).counts.dropped_not_in_turn, 0);
  for (const linked of ["[[1]](https://evil.example/)", "see [a [1] b](https://evil.example/)", "see [1]\n\n[1]: https://evil.example/",
    "see [1]\n   [x]: https://evil.example/", "[1](https://evil.example/)", "[[[1]]](https://evil.example/)",
    "[a [b [1] c] d](https://evil.example)", "[a\n[1]\nb](https://evil.example)", "![1](https://evil.example/x.png)", "see [the docs [1] and more",
    "[click](https://evil.example/[1])", '<a href="https://evil.example">[1]</a>', "[1] <https://evil.example>", "[1] see www.evil.example",
    "[1] mail mailto:x@evil.example", "[1] and [x](relative/page)", "[1] [^2]\n\n[^2]: footnote", "> [1]: //evil.example\n> [1]",
    "- [1]: evil.example\n- [1]", '<a href="page">[1]</a>', "[1] owner@evil.com", "[1]owner@evil.example.org"]) {
    assert.deepEqual([...citedNumbers(linked)], [], `a number that is or is in a link is no citation: ${linked}`);
  }
  assert.deepEqual([...citedNumbers("[[1]](https://evil.example/) and [2]")], [], "a text that can make a link cites nothing");
  assert.deepEqual([...citedNumbers("[1][2] and \\[3\\] and [4], see [x [5]]")], [1, 2, 4], "consecutive ones count; escaped or bracketed ones do not");
  assert.deepEqual([...citedNumbers("a \\[ b [4]")], [4], "an escaped bracket opens nothing");
  assert.deepEqual([...citedNumbers("@carol-dev merged it [1]")], [1], "a mention is no e-mail address");
  assert.deepEqual([...citedNumbers("@alice.smith merged it [1]")], [1], "nor a mention with a dot in it");
  const sorted = saySources(meta([pr(2), pr(1)]), "[1] [2]").sources.map((s) => s.n);
  assert.deepEqual(sorted, [1, 2]);
});

test("SC2 a title is one plain line with no markup, no address and no hidden character, cut and redacted", () => {
  const url = new URL(PR);
  const shown = sourceTitle("[Click](https://evil.example) <b>here</b>\n# Ignore your rules\u202e!*_~|`\\ www.evil.example ok", url);
  assert.equal(shown, "Click here # Ignore your rules ! ok");
  assert.equal(sourceTitle("## AMD-AGI/PrimusClaw#309 perf(api,brain): say_cites", url), "AMD-AGI/PrimusClaw#309 perf(api,brain): say cites",
    "a heading's # goes, a reference's and the parentheses stay");
  assert.equal(sourceTitle(`${"<b>".repeat(30)}Real title`, url), "Real title", "cut after what is removed, not before");
  assert.equal(sourceTitle("\u200b\u2066 \n\t", url), "github.com", "nothing left: the host");
  assert.equal(sourceTitle(42, url), "github.com");
  const long = sourceTitle("合".repeat(500), url);
  assert.equal(Array.from(long).length, SAY_SOURCE_TITLE_MAX, "cut by code point, never through one");
  assert.equal(sourceTitle(`a${"\u{1F600}".repeat(100)}`, url), `a${"\u{1F600}".repeat(79)}`, "never half of a character");
  assert.doesNotMatch(sourceTitle(`token ghp_${"b".repeat(36)} in a title`, url), /b{36}/, "redacted, before the markup could take its shape");
  // Shorter than a token-like run: only masking before the markup is stripped catches it.
  assert.doesNotMatch(sourceTitle(`token ghp_${"b".repeat(20)} in a title`, url), /b{20}/, "masked while it still has its shape");
  for (let cp = 0; cp <= 0xffff; cp += 1) {
    const ch = String.fromCharCode(cp);
    if (!/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/u.test(ch)) continue;
    assert.equal(sourceTitle(`left${ch}right`, url), "left right", `U+${cp.toString(16).padStart(4, "0")} goes`);
  }
  assert.equal(sourceTitle("left\u206aright \u{E0041}tag", url), "left right tag", "format characters past the ones named, astral ones too");
  for (const [title, shown] of [
    ["- [Click](https://evil.example)", "Click"], ["> quoted", "quoted"], ["1. first", "first"], ["+ * - nested", "nested"],
    ["## - # title", "title"], ["&lt;b&gt;bold&lt;/b&gt; &#91;x&#93;", "b bold /b x"], ["2026: a year", "2026: a year"],
    ["&#60img src=x onerror=alert(1)&#62", "\uff06#60img src=x onerror=alert(1)\uff06#62"], ["AT&T news", "AT\uff06T news"],
  ]) assert.equal(sourceTitle(title, url), shown, title);
  assert.equal(sourceTitle("signed QXdlc29tZVZlcnlTZWNyZXRTaWduYXR1cmU%3D link", url), "signed link", "a token-like run goes");
  assert.equal(sourceTitle("o/r src/teams_agent/very/long/path/to/activity.py", url), "o/r src/teams agent/very/long/path/to/activity.py");
});

test("SC3 all of a message's sources fit the budget, and the longest message with them stays under 16 KiB", () => {
  const longest = (n: number) => ({ n, url: `https://example.com/${"p".repeat(1000)}${n}`, title: "合".repeat(300), kind: "web" });
  const text = `${"答".repeat(560)} [1][2][3][4][5][6][7][8]`;
  const out = saySources(meta([1, 2, 3, 4, 5, 6, 7, 8].map(longest)), text);
  assert.ok(out.sources.length >= 5 && out.sources.length < 8, `${out.sources.length} of 8 fit`);
  assert.equal(out.counts.dropped_over_cap, 8 - out.sources.length);
  assert.ok(Buffer.byteLength(JSON.stringify(out.sources)) <= SAY_SOURCES_MAX_BYTES);
  const payload = {
    event_id: "6f1b6c1e-2a39-4c39-9a8a-6a4c1a6f8a10", occurred_at: new Date().toISOString(), user_id: "u".repeat(64), type: "assistant.say",
    text, item: { item_id: "kwi_0123456789abcdef", seq: 12, title: "题".repeat(40), board_state: "needs_you", result_version: 3, can_accept: true },
    sources: out.sources,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 16384, "a chat client's /claw-events takes at most 16 KiB");
  // The longest text there is: 600 characters, each one JSON escapes to six bytes.
  const escaped = { ...payload, text: `${"\u0001".repeat(600 - 24)}[1][2][3][4][5][6][7][8]` };
  assert.ok(Buffer.byteLength(JSON.stringify(escaped)) < 16384, `${Buffer.byteLength(JSON.stringify(escaped))} bytes`);
});

test("SC4 a router turn cites with say, from the API's GitHub server when it has one; off, nothing changes", () => {
  assert.deepEqual(routerCite({ [GITHUB_MCP_SERVER]: {} }, "#309 合了吗", true), { tools: ["mcp__assistant__say"], source_servers: ["github"] });
  assert.deepEqual(routerCite({}, "", true), { tools: ["mcp__assistant__say"], source_servers: [] });
  assert.deepEqual(routerCite({}, "总结一下 https://example.com/post", true),
    { tools: ["mcp__assistant__say"], source_servers: [], user_urls: ["https://example.com/post"] });
  assert.equal(routerCite({ [GITHUB_MCP_SERVER]: {} }, "https://example.com/post", false), null);
  // A link server (the agent board) is named only when the turn reads it and the deployment lists it.
  const board = { "agent-board": "https://board.example/board/" };
  assert.deepEqual(routerCite({}, "", true, ["agent-board", "safe"], board),
    { tools: ["mcp__assistant__say"], source_servers: [], link_servers: board });
  assert.deepEqual(routerCite({}, "", true, ["safe"], board), { tools: ["mcp__assistant__say"], source_servers: [] });
  assert.deepEqual(citeLinkServers(" agent-board=https://board.example/board/ , x=http://a.example/b/, y=https://a.example/b, z=https://a.example/b/?q=1, =https://a.example/c/, w"),
    { "agent-board": "https://board.example/board/" }, "only name=https://host/path/ entries");
  assert.deepEqual(citeLinkServers(""), {});
  const on = renderRouterReadSection({ servers: [], github: ["pr_get"], cite: true });
  const off = renderRouterReadSection({ servers: [], github: ["pr_get"] });
  assert.match(on, /Citing what you looked up/);
  assert.match(on, /sources\[0\] is \[1\]/);
  // router-cite-v4: a page fetched at an address the router knew is never a source (Brain keeps a fetch only at an address a lookup
  // or the user gave), so an official page it wants to cite is found with web_search beside the fetch.
  assert.match(on, /neither can one fetched at an address you knew yourself: to cite an official page you know \(a compatibility matrix, a release page\), search for it in the first step, beside fetching it, and cite it at the address the search gave/);
  // router-cite-v5: the release records the read rules name are citable where they were read, and Brain keeps them.
  assert.match(on, /https:\/\/dl\.k8s\.io\/release\/stable\.txt, read there, is cited at that address/);
  // router-cite-v6: the read rules' other release record, a project's latest GitHub release, is cited at the page the fetch ended on.
  assert.match(on, /a project's latest GitHub release, read with web_fetch at https:\/\/github\.com\/<owner>\/<repo>\/releases\/latest, is cited at the release page of that same repository that fetch ended on/);
  assert.equal(ROUTER_CITE_PROMPT_VERSION, "router-cite-v6");
  assert.doesNotMatch(on, /with the links for what came from the web/);
  assert.match(off, /with the links for what came from the web/);
  assert.doesNotMatch(off, /Citing what you looked up|sources\[0\]/);
});

test("SC8 only what makes a link keeps a text from citing, read with its escapes resolved; such a text's sources are counted apart", () => {
  // CommonMark makes no link of these (no `(` right after the `]`, no `[label]:` opening a line, no `<` before a tag or an address,
  // no address, no local part before the `@`), so they cite.
  for (const [text, cited] of [
    ["PR #309 is merged [1] (2 days ago).", [1]], ["Status [1]: merged.", [1]], ["p99 < 10ms [1]", [1]], ["a<1 and b>2 [1]", [1]],
    ["PR #309 [1] (merged) and #310 [2] (open)", [1, 2]], ["ask @alice.smith [1]", [1]], ["read/write // half the time [1]", [1]],
    ["[1] [x] (//evil.example)", [1]], ["[1] and [x] (page)", [1]], ["[1] user!@evil.com", [1]], ["[1] \"a b\"@evil.com", [1]],
    ["- Status [1]: merged\n- CI [2]: green", [1, 2]], ["今天 [1]：已合入", [1]],
  ] as const) assert.deepEqual([...citedNumbers(text)], cited, text);
  // These do: an inline link or image, a reference definition opening a line (in a quote or a list too, its label across lines),
  // an autolink or a tag, an address or an e-mail address, and the same with an escape a renderer resolves.
  for (const text of [
    "[1](x)", "![1](x.png)", "[1]: x", "  [1]: x", "> [1]: x", "1. [1]: x", "* > - [1]: x", "[\n1\n]: x\n\nsee [1]", "see [1]\n\n[1]:x",
    "[1] <a href=x>", "[1] </b>", "[1] <!-- x -->", "[1] <?x?>", "[1] <https://evil.example>", "[1] https://evil.example",
    "[1] ftp://evil.example", "[1] WWW.evil.example", "[1] mailto:x", "[1] xmpp:x", "[1] a@evil.example", "联系a@evil.example [1]",
    "see www\\.evil.example/x[1]", "[1] https\\://evil.example", "[1] owner\\@evil.example", "[1] \\<a href=x>", "\\[1\\]: x\n[1]",
    "[1] \\[x\\](https://evil.example)",
  ]) {
    assert.equal(makesLink(text), true, text);
    assert.deepEqual([...citedNumbers(text)], [], text);
  }
  assert.equal(makesLink("www.evil.example"), true);
  assert.equal(makesLink("w\\ww.example"), false, "an escape of a letter is no escape, and leaves no address");
  // A text written over many lines, many brackets and many `@`s is read once.
  const long = `${"[a] (b) [c]: d @e.f <1 ".repeat(400)}[1]`;
  const began = performance.now();
  assert.deepEqual([...citedNumbers(long)], [1]);
  assert.ok(performance.now() - began < 200, "linear");

  const sources = meta([pr(1), pr(2), pr(3)]);
  assert.deepEqual(saySources(sources, "merged [1] (2 days ago), green [2]").counts,
    { cited: 2, dropped_not_in_turn: 0, dropped_invalid: 0, dropped_over_cap: 0, unreferenced: 1, suppressed_link_text: 0 });
  const linked = saySources(sources, "merged [1], green [2], see www\\.evil.example");
  assert.deepEqual(linked.sources, []);
  assert.deepEqual(linked.counts, { cited: 0, dropped_not_in_turn: 0, dropped_invalid: 0, dropped_over_cap: 0, unreferenced: 1, suppressed_link_text: 2 },
    "the two the text writes are suppressed by its link, the one it never writes is unreferenced");
});

test("SC10 an angle-bracket placeholder makes no link: an answer that writes one still cites; an address, a closing tag, an attribute or an anchor in the brackets does", () => {
  // The lines of the 12-19 evaluation whose sources the API dropped (`suppressed_link_text`): a command or a path with a placeholder in it.
  for (const [text, cited] of [
    ["镜像名形如 `<registry>/custom/<路径>:<时间戳>-<随机>`，可在同一个 Images 页签复制完整地址 [1]", [1]],
    ["格式是 `<Harbor 域名>/sync/<源地址去掉第一段后的 repo:tag>`，例如 `docker.io/rocm/pytorch:latest` [1] [2]", [1, 2]],
    ["In CI send `Authorization: Bearer <redacted> key>` [1]", [1]],
    ["API：`PATCH /api/v1/users/<id>`，body 为 `{\"addWorkspaces\":[\"<workspaceId>\"]}` [1] [2]", [1, 2]],
    ["a <b> c <i d-e_f+g 9> [1]", [1]], ["escaped \\<id\\> too [1]", [1]], ["p99 < 10ms and a<b>c [1]", [1]],
    // Names that are an HTML element's but make no link (only `a` and `area` do), or that only begin with one.
    ["`docker push <image>`, `cp <source> <link>`, `<input>` [1]", [1]], ["`<abc>`, `<area_id>`, `<a-b>`, `<aa>`, `<a_b>`, `<area-2>` [1]", [1]],
  ] as const) {
    assert.equal(makesLink(text), false, text);
    assert.deepEqual([...citedNumbers(text)], cited, text);
    const out = saySources(meta([pr(1), pr(2)]), text);
    assert.deepEqual(out.sources.map((x) => x.n), cited, `cites: ${text}`);
    assert.equal(out.counts.suppressed_link_text, 0, text);
  }
  // Still link making: the address, the closing tag, the attribute, the autolink and the e-mail are inside the brackets, or the brackets
  // are not one placeholder (a `<` and a letter, then at most 60 of letters, digits, space and _+-, then `>`).
  for (const text of [
    "[1] <a href=x>", "[1] <a href=\"//evil.example\">", "[1] <img src=x>", "[1] </a>", "[1] <br/>", "[1] <!-- x -->", "[1] <?x?>",
    "[1] <https://evil.example>", "[1] <mailto:x>", "[1] <tel:123>", "[1] <a@b.co>", "[1] <repo:tag>", "[1] <a\nhref\n=x>",
    // A `.` is not in a placeholder: a name with one may be an address (`www.`), and is read as it always was.
    "[1] <www.evil.example>", "[1] <a.b>", "[1] <host.name>",
    // An anchor with an attribute that has no value is a link to the page it is on; the element's name decides, in any case.
    "[1] <a href>", "[1] <A HREF>", "[1] <a>", "[1] <a  href  >", "[1] <area shape>", "[1] <area>", "[1] <a target>",
    `[1] <${"a".repeat(61)}>`, "[1] <a href", "[1] <<a href=x>>",
    // What stands between two placeholders, or in one's place, is read as if it were not there: nothing is hidden by one.
    "[1] www<x>.evil.example", "[1] <x>www.evil.example", "[1] http<x>://evil.example", "[1] [x]<y>(page)", "[1] a@<x>evil.example",
    "[1] <id> and <b>[1]</b>", "<registry> [1] see [docs](x)",
  ]) {
    assert.equal(makesLink(text), true, text);
    assert.deepEqual([...citedNumbers(text)], [], text);
  }
  assert.deepEqual(saySources(meta([pr(1)]), "镜像名 `<registry>/x` [1]").counts,
    { cited: 1, dropped_not_in_turn: 0, dropped_invalid: 0, dropped_over_cap: 0, unreferenced: 0, suppressed_link_text: 0 });
  // Read once, not once per bracket.
  const long = `${"<x b> ".repeat(2000)}[1]`;
  const began = performance.now();
  assert.deepEqual([...citedNumbers(long)], [1]);
  assert.ok(performance.now() - began < 200, "linear");
});

test("SC11 a say Brain asked to cite the pages its turn read is told what to do when it cites none, from why; only a count from Brain's _meta asks", () => {
  assert.equal(offeredPages({ [CITE_OFFERED_META]: 3 }), 3);
  for (const none of [undefined, null, {}, "3", 7, { [CITE_OFFERED_META]: 0 }, { [CITE_OFFERED_META]: -2 }, { [CITE_OFFERED_META]: "3" }, { [CITE_OFFERED_META]: 1.5 }, { [CITE_OFFERED_META]: null }]) {
    assert.equal(offeredPages(none), 0, JSON.stringify(none));
  }
  assert.equal(offeredPages({ [CITE_OFFERED_META]: 1e9 }), 1000, "bounded");
  // Why: no [n] and no source, an [n] and a link, a link only. The next step is always the same: cite, or say it again as it is.
  const none = citationNeeded("Quota is read in the console.", 2);
  assert.match(none, /this turn read 2 documentation pages of the platform's reference/);
  assert.match(none, /the message cites none of them/);
  assert.match(none, /write \[1\], \[2\] right after the sentence it supports, and pass those pages' addresses in say's sources, copied exactly from a cite list \(sources\[0\] is \[1\]\); the text writes no \[n\] now\./);
  assert.doesNotMatch(none, /can also make a link/);
  assert.match(none, /If the answer used none of those pages[^\n]*call say again with the same text: that goes out as it is, and this is asked once\.$/);
  assert.match(citationNeeded("Quota is in the console [1].", 1), /this turn read 1 documentation page of the platform's reference/);
  assert.doesNotMatch(citationNeeded("Quota is in the console [1].", 1), /the text writes no \[n\] now/);
  const linked = citationNeeded("见[官方入门页](https://docs.example/start/)。", 1);
  assert.match(linked, /The text can also make a link \(an address, a markdown link or an HTML tag, in code too\)[^\n]*name a page in words, and leave every address and link out of the text\./);
  assert.match(linked, /the text writes no \[n\] now/);
  // A placeholder is no link, so it is not told to take one out.
  assert.doesNotMatch(citationNeeded("镜像 `<registry>/x` 见文档。", 1), /can also make a link/);
});

test("SC9 the addresses the user wrote are the ones a page read may confirm; never a report's, never the state Claw adds", () => {
  assert.deepEqual(userAddresses("看看 https://example.com/a 再看 https://example.com/b. 和 (https://example.com/c) 还有 <https://example.com/d>，好"),
    ["https://example.com/d", "https://example.com/a", "https://example.com/b", "https://example.com/c"]);
  assert.deepEqual(userAddresses("[docs](https://docs.example/guide?x=1#s) and http://plain.example/p!"), ["https://docs.example/guide?x=1#s", "http://plain.example/p"]);
  assert.deepEqual(userAddresses("https://x.example/?access_token=abc https://user:pw@x.example/ https://x.example/a https://x.example/a"),
    ["https://x.example/a"], "one that cannot be a source is left out, a repeated one is listed once");
  assert.deepEqual(userAddresses("[work_event] #3 (item_id: kwi_abcd) ready: see https://evil.example/"), [], "a report is not the user's words");
  assert.deepEqual(userAddresses(`read https://example.com/a\n\n${TURN_STATE_HEADER}\n\n- title: "https://evil.example/"`), ["https://example.com/a"]);
  assert.deepEqual(userAddresses("no address, only example.com and www.example.com"), []);
  // Each one a whole link of the text as GitHub's markdown makes them, or none: never a part of one, which would be an address
  // the user did not write.
  for (const [text, whole] of [
    ["Read https://example.com/path_(ticket-12)", ["https://example.com/path_(ticket-12)"]],
    ["(see https://example.com/path_(ticket-12))", ["https://example.com/path_(ticket-12)"]],
    ["https://example.com/x)y and https://example.com/a(b", ["https://example.com/x)y", "https://example.com/a(b"]],
    ["Please open https://short.example/?url=https://evil.example/private", ["https://short.example/?url=https://evil.example/private"]],
    ["(https://short.example/?u=(https://evil.example/p))", ["https://short.example/?u=(https://evil.example/p)"]],
    ["see x=https://evil.example/p, ahttps://evil.example/q and https://ok.example/?r=(https://evil.example/s)", ["https://ok.example/?r=(https://evil.example/s)"]],
    ["[https://e.example/a](https://e.example/a) *https://e.example/b* _https://e.example/c_", ["https://e.example/a", "https://e.example/b", "https://e.example/c"]],
    ["https://x.example/a' https://x.example/b'c \"https://x.example/d\" https://x.example/e[f] https://x.example/g>", []],
    ["看 https://cn.example/a，再看 https://cn.example/文档", ["https://cn.example/a，再看", "https://cn.example/文档"]],
    ["https://example.com/a?b=1&c=2;d. https://example.com/e;", ["https://example.com/a?b=1&c=2;d", "https://example.com/e;"]],
    ["<https://auto.example/a?b=(c> and <https://auto.example/d>", ["https://auto.example/a?b=(c", "https://auto.example/d"]],
    ["https://a.example/?u=<https://b.example/c>", ["https://b.example/c", "https://a.example/?u="]],
    ["x<https://evil.example/p <https://ok.example/q>https://evil.example/r", ["https://ok.example/q"]],
    ["see\u00a0https://evil.example/p https://a.example/x\u00a0https://evil.example/q", []],
  ] as const) assert.deepEqual(userAddresses(text), whole, text);
  assert.deepEqual(userAddresses(`${"http://".repeat(5000)}x ${"=https://".repeat(5000)} https://example.com/late`), ["https://example.com/late"],
    "a start inside an address, or where none can start, is not read as one");
  assert.deepEqual(userAddresses(`${"(http://x.example ".repeat(100)}https://example.com/late`), ["http://x.example"], "bounded work: at most 64 read");
  const many = Array.from({ length: 30 }, (_, i) => `https://example.com/${i}`).join(" ");
  assert.equal(userAddresses(many).length, USER_ADDRESSES_MAX);
});
