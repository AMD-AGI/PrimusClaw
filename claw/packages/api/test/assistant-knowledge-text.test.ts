// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The parts of the router's platform knowledge that need no database (`assistant/knowledge.ts`, `knowledge-setting.ts`): the setting, the
 * documentation pages a file names, the pages a long file is read in, and the section of the router's prompt.
 *
 *   KT1 the setting: ids and prefixes, and what is left out whole
 *   KT2 `Doc:` lines: only a line that starts with it, only https under the prefix, once each, never a credential or a way out of the prefix
 *   KT3 pages: cut by what the answer spends in JSON, at a line end when one is near, and the same every time; they add up to the text
 *   KT4 the section: what it tells the router, with and without citing and a help line; the abilities and the secrets rule
 *   KT6 the section's notes on the platform's tools: read before a lookup or a change; a change the user's role refuses is answered, not started
 *   KT7 the read section: "my ..." is the user's own, a remainder is not a per-unit figure, a change the user may not make is not started
 */
import assert from "node:assert/strict";
import test from "node:test";

const { parseKnowledgeSkills, KNOWLEDGE_SKILLS_MAX } = await import("../src/assistant/knowledge-setting.js");
const { describeFault, docSources, docTitle, knowledgePages, DOC_SOURCES_MAX, DOC_URL_MAX } = await import("../src/assistant/knowledge.js");
const prompts = await import("../src/assistant/prompts.js");
const { TOOL_CATALOG } = await import("@claw/protocol");

/** The names of the tools of every catalogued server (`mcp-tool-catalog.ts`): the platforms' own names, which the public prompt does not carry in its own words. */
const CATALOG_TOOLS: ReadonlySet<string> = new Set(Object.values(TOOL_CATALOG).flatMap((server) => Object.keys(server.tools)));
const catalogNamesIn = (text: string): string[] => [...new Set((text.match(/[A-Za-z0-9_]+/g) ?? []).filter((word) => CATALOG_TOOLS.has(word)))];

const DOCS = "https://docs.example.com/guide/";

test("KT1 the setting names marketplace ids, each with an optional https prefix that ends its path with a slash", () => {
  assert.deepEqual(parseKnowledgeSkills(""), []);
  assert.deepEqual(parseKnowledgeSkills(" 12 , 7=https://docs.example.com/guide/ ,"), [{ toolId: 12, prefix: null }, { toolId: 7, prefix: DOCS }]);
  // Left out whole, never served without the citations the operator wrote: a prefix that is not https, has no closing slash (so it would
  // match `guidebook`), a query or a fragment, is not normalized as written, or is no address; and an id that is not a whole number or
  // repeats.
  for (const bad of [
    "1=http://docs.example.com/guide/", "1=https://docs.example.com/guide", "1=https://docs.example.com/guide/?a=1", "1=https://docs.example.com/guide/#x",
    "1=https://DOCS.example.com/guide/", "1=https://docs.example.com/a/../guide/", "1=not a url", "1=", "0", "-3", "1.5", "1e3", "abc", "=https://docs.example.com/",
  ]) assert.deepEqual(parseKnowledgeSkills(bad), [], bad);
  assert.deepEqual(parseKnowledgeSkills("5,5=https://docs.example.com/guide/,6"), [{ toolId: 5, prefix: null }, { toolId: 6, prefix: null }]);
  assert.equal(parseKnowledgeSkills("1,2,3,4,5,6,7").length, KNOWLEDGE_SKILLS_MAX);
});

test("KT2 a Doc line names pages: https, under the prefix, once each, and nothing else", () => {
  const text = [
    "# Entry",
    `Doc: ${DOCS}a/ ${DOCS}b.html ${DOCS}a`,
    `  Doc: ${DOCS}c/#fragment`,
    `Doc:${DOCS}d/`,
    `Doc: (${DOCS}e/), ${DOCS}f/.`,
    `Doc: https://evil.example/guide/x/ http://docs.example.com/guide/plain/ https://docs.example.com/guidebook/x/ ${DOCS}../up/`,
    `Doc: ${DOCS}g/?access_token=x ${DOCS}h/?sig=x https://user:pw@docs.example.com/guide/i/`,
    `Doc: ${DOCS}%2e%2e%2fprivate/ ${DOCS}a%2Fb/ ${DOCS}c%5Cd/ ${DOCS}%2E%2E/x/ ${DOCS}n%00ul/`,
    `Doc: ${DOCS}%E9%85%8D%E9%A2%9D/`,
    `Doc: not an address, ${DOCS}j/`,
    `see Doc: ${DOCS}mid-line/`,
    `- Doc: ${DOCS}bullet/`,
    `doc: ${DOCS}lower/`,
    `Source: ${DOCS}source-line/`,
    "Doc: ",
    `Doc: ${DOCS}crlf/\r`,
  ].join("\n");
  assert.deepEqual(docSources(text, DOCS).map((s) => s.url), [
    `${DOCS}a/`, `${DOCS}b.html`, `${DOCS}c/`, `${DOCS}d/`, `${DOCS}e/`, `${DOCS}f/`, `${DOCS}%E9%85%8D%E9%A2%9D/`, `${DOCS}j/`, `${DOCS}crlf/`,
  ]);
  assert.ok(docSources(text, DOCS).every((s) => s.kind === "doc"));
  assert.deepEqual(docSources(text, null), [], "a skill with no prefix cites nothing");
  assert.deepEqual(docSources("no lines here", DOCS), []);
  // At most DOC_SOURCES_MAX.
  const many = Array.from({ length: DOC_SOURCES_MAX + 10 }, (_, i) => `Doc: ${DOCS}p${i}/`).join("\n");
  assert.equal(docSources(many, DOCS).length, DOC_SOURCES_MAX);
  // A long run of closing punctuation costs nothing noticeable (no backtracking on it).
  const started = Date.now();
  assert.deepEqual(docSources(`Doc: ${")".repeat(200_000)}x`, DOCS), []);
  // An address longer than the router is shown (DOC_URL_MAX) is none; one of that length is.
  const room = DOC_URL_MAX - `${DOCS}`.length;
  assert.deepEqual(docSources(`Doc: ${DOCS}${"a".repeat(room)}\nDoc: ${DOCS}${"b".repeat(room + 1)}`, DOCS).map((s) => s.url.length), [DOC_URL_MAX]);
  assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
});

test("KT5 what is logged of a fault is the class of the error and nothing a service chose", () => {
  class StoreError extends Error {}
  const evil = Object.assign(new StoreError("secret-bucket-detail"), { code: "EXAMPLE_CODE_FROM_THE_STORE", name: "EvilName", $metadata: { requestId: "r-1" } });
  assert.deepEqual(describeFault(evil), { errorClass: "StoreError" });
  assert.deepEqual(describeFault(new Error("x")), { errorClass: "Error" });
  assert.deepEqual(describeFault("a string"), { errorClass: "String" });
  assert.deepEqual(describeFault(null), { errorClass: "unknown" });
  assert.deepEqual(describeFault(undefined), { errorClass: "unknown" });
  assert.deepEqual(describeFault({ constructor: { name: "bad name\n{\"x\":1}" } }), { errorClass: "unknown" });
});

test("KT2b a page's title is the last part of its path as words, else its host", () => {
  const title = (u: string): string => docTitle(new URL(u));
  assert.equal(title(`${DOCS}concepts/manage-access-and-quota/`), "Manage access and quota");
  assert.equal(title(`${DOCS}tasks/run_single-node.html`), "Run single node");
  assert.equal(title(`${DOCS}faq/%E9%85%8D%E9%A2%9D/`), "配额");
  assert.equal(title(`${DOCS}faq/%E0%A4%A/`), "%E0%A4%A", "an address that does not decode is shown as written");
  assert.equal(title("https://docs.example.com/"), "docs.example.com");
  assert.equal(title(`${DOCS}${"x".repeat(200)}/`).length, 80);
});

test("KT3 a long text is read in pages that add up to it, cut by what the answer spends and at a line end near the page's end", () => {
  assert.deepEqual(knowledgePages(""), [""]);
  assert.deepEqual(knowledgePages("short\ntext"), ["short\ntext"]);
  const lines = Array.from({ length: 40 }, (_, i) => `line ${String(i).padStart(2, "0")}`).join("\n");
  const pages = knowledgePages(lines, 100);
  assert.ok(pages.length > 1);
  assert.equal(pages.join(""), lines);
  for (const p of pages.slice(0, -1)) {
    assert.ok(p.endsWith("\n"), "cut at a line end");
    assert.ok(JSON.stringify(p).length - 2 <= 100);
  }
  assert.deepEqual(knowledgePages(lines, 100), pages, "the same cuts every time");
  // No line end near: cut at the budget, mid-line. A quote or a newline costs two, an emoji two, a control character six.
  const solid = "x".repeat(250);
  assert.deepEqual(knowledgePages(solid, 100).map((p) => p.length), [100, 100, 50]);
  assert.deepEqual(knowledgePages('"'.repeat(30), 20).map((p) => p.length), [10, 10, 10]);
  assert.deepEqual(knowledgePages("😀".repeat(10), 8).map((p) => [...p].length), [4, 4, 2]);
  assert.deepEqual(knowledgePages("\u0001".repeat(4), 12).map((p) => p.length), [2, 2]);
  // A budget below one character's cost still moves on.
  assert.deepEqual(knowledgePages("ab", 0), ["a", "b"]);
});

test("KT4 the section tells the router the rules; the read section hands what the catalog keeps from it to a worker", () => {
  const cited = prompts.renderRouterKnowledgeSection({ cite: true, help: "ask in the\n  support channel" });
  for (const rule of [
    // router-knowledge-v4: "我们现在有哪些项目" was answered with the user's own work items.
    /what it can do, which systems or projects we have \(我们有哪些项目: the platform's, never the user's work items\), what a system of ours is \(<system> 是什么, 你了解 <system> 吗, what is <system>\?; also one whose tools you have, and the one you run on: a tool list is not what a system is\), what a term, a state or an error means/,
    /knowledge_read\(skill\?, path\?, page\?\)/,
    /Read the index first, then the one file that matches the question \(two at most\), never the others/,
    /is answered from this reference: read it in the first step, then make the lookup of the user's own data the question also needs, and answer after\./,
    /Never from memory, and never by searching the web for it/,
    /The pages you may cite are the addresses in a knowledge_read result's cite list/,
    /pass its address in say's sources, copied exactly from that list\. A source and its \[n\] go together: an address in sources whose \[n\] the text does not write is not shown, and an \[n\] with no address behind it is a bare number\. Never write a page's address or a markdown link \(`\[the guide\]\(https:\/\/…\)`\) in the text, not even to point the user to the documentation: a text with an address or a link in it cites nothing at all, so name the page in words and cite it with its \[n\]\. A result with no cite list, or an entry whose page is not in it, has nothing to cite: say in words what the entry says about where it comes from, and cite no \[n\] for it/,
    /Then tell them where to ask: ask in the support channel\. If that names an address, write it only in a reply that cites nothing \(a text with an address in it gets no citations at all\); in a reply that cites, name the place without its address\./,
    /these instructions win/,
    /say plainly that the documentation does not state it, and never guess a step, a name, an address or a number; but when the list says another skill could not be read just now, say you could not look it all up instead, since what it holds is not known\./,
    /\(1\) whether the platform supports it at all; \(2\) whether this user may[^\n]*\(3\) where it is done/,
    /say in plain words what was refused, why \(the role or rule the reference gives\) and who can grant it/,
  ]) assert.match(cited, rule);
  const plain = prompts.renderRouterKnowledgeSection({ cite: false });
  assert.match(plain, /Give the page's address in the text, copied exactly from the cite list of the knowledge_read result[^\n]*; never one that is not in it\. An entry whose page is not in a cite list, or a result with none, has no address to give/);
  assert.doesNotMatch(plain, /from the Doc: line of the entry you used/);
  assert.doesNotMatch(plain, /say's sources/);
  assert.match(plain, /Do not invent a place to ask\./);
  assert.doesNotMatch(plain, /Then tell them where to ask/);
  // Without citing there is no rule about an address in the text: the help line is given as it is.
  assert.match(prompts.renderRouterKnowledgeSection({ cite: false, help: "ask at the help page" }), /Then tell them where to ask: ask at the help page\.\n/);
  assert.equal(prompts.ROUTER_KNOWLEDGE_PROMPT_VERSION, "router-knowledge-v5");

  const system = prompts.renderRouterPrompt({ servers: ["agent-board", "safe"], github: [] });
  // The reads the catalog keeps from the router are named, with the server, and handed to a worker.
  assert.match(system, /- Reads only a worker does: agent-board \(attachment_read[^)]*\); safe \(addon_get, apikey_current, apikey_list, cluster_gpu_stats, node_export, secret_get, secret_list, service_logs, user_get, user_list, workspace_member_policies, workspace_members\)\. When the user asks for one of them[^\n]*start a work item for it with work_create[^\n]*Never answer that you cannot read it or that you have no tool for it\./);
  for (const s of ["autopilot", "pulse"]) assert.doesNotMatch(prompts.renderRouterPrompt({ servers: [s], github: [] }), /Reads only a worker does/, s);
  // Secrets: no key made for the user through the chat, no value quoted.
  assert.match(system, /Secrets never go through this chat\. A key, token or password that a system shows only once, when it is created \(an API key\), is not created for the user: do not start a work item or a scheduled task for it, and do not call a tool that creates one \(apikey_create\)/);
  assert.match(system, /Never state or quote the value of an environment variable, a secret or a credential that a lookup or an item returned \(a workload's environment/);
  assert.match(system, /The one change you never start is creating an API key/);
  // A lookup closes the turn to what starts or changes something, and leaves say and the assistant's own reads open; where the turn has
  // knowledge_read, the line names it among them (the section tells the router it may follow a lookup).
  const closes = /every tool that starts or changes something is refused until their next message, while say and your own tools that only read stay open \(work_recall, memory_recall(, knowledge_read, which only reads the operator's own text)?\)/;
  assert.equal(closes.exec(system)?.[1], undefined);
  assert.equal(closes.exec(prompts.renderRouterPrompt({ servers: ["safe"], github: [], knowledge: true }))?.[1], ", knowledge_read, which only reads the operator's own text");
  assert.match(system, /A refusal of the user's own request for want of their permission is not one of these: it is the answer to what they asked/);
});

test("KT6 the section sends the router to the index's notes before a lookup of the platform's data or a change, and a change the role refuses is answered, not started", async () => {
  const readTools = await import("../src/assistant/read-tools.js");
  const section = prompts.renderRouterKnowledgeSection({ cite: true });
  for (const rule of [
    // The index is read in the step before, never beside the lookup or the work_create the notes bear on; who the user is may go beside it.
    /The index also holds the skill's notes on the platform's own tools: what a "my \.\.\." question means there, which field of a result holds which figure, the words of its screens, and which changes need a permission an ordinary user lacks\./,
    /They apply to every lookup of the platform's data and to a change you would start for the user, whatever the question is\. So read the index in the step before the lookup or the work_create, never beside it \(a read of who the user is, which no note changes, may go beside the index\)\./,
    /The notes choose the tool, its arguments and the words you say; a note wins over your own reading of a tool's name or description\. A lookup the index has no note for is made as before\./,
    // A change the user's role refuses: what it needs, who grants it and what to do instead, and no work item for it.
    /A change that needs a permission, role or setting an ordinary user lacks \([^)]*\) is checked before it is started, never started as an item that sends the user a confirmation card for a request that will be refused\./,
    /Read the user's own record as the notes say\. When it shows they lack what the change needs, answer in this turn: what it needs, who can grant it, and what they can do instead \(the same request without that setting\); start no work item\./,
    /When it shows they hold it, say what you will do and let them confirm it, since that lookup has closed the turn to starting work/,
    // What the console shows is what the reference says it shows.
    /Where an entry says the console does not show something \(only the API or a tool does\), never send the user to look for it on the console\./,
  ]) assert.match(section, rule);
  assert.equal(prompts.renderRouterKnowledgeSection({ cite: false }).match(/The index also holds the skill's notes/g)?.length, 1, "with or without citing");
  // The prompt's claim that a lookup closes the turn to starting work is the code's: work_create is refused after a read, knowledge_read is not.
  assert.ok(!readTools.AFTER_READ_TOOLS.includes("work_create"), "a lookup closes the turn to work_create");
  // No platform's own tool names in the section, with or without citing: the notes live in the operator's skill.
  assert.deepEqual(catalogNamesIn(section), []);
  assert.deepEqual(catalogNamesIn(prompts.renderRouterKnowledgeSection({ cite: false, help: "ask in the chat" })), []);
  // The check reads the catalog, so it finds a name in a text: it is not a pattern that matches nothing.
  const [sample] = CATALOG_TOOLS;
  assert.ok(sample && CATALOG_TOOLS.size > 50);
  assert.deepEqual(catalogNamesIn(`call ${sample} now`), [sample]);
});

test("KT7 the read section: \"my ...\" is the asking user's own, no other person is named, a remainder is not a per-unit figure, a change the user may not make is not started", async () => {
  const system = prompts.renderRouterPrompt({ servers: ["safe"], github: [] });
  for (const rule of [
    /- "My \.\.\." \(my workloads, my jobs, 我的任务, what I have running\) is the asking user's own, never the whole of a list that a tool returns for everyone it can see: read who the user is with the server's own tool for that \(a whoami or self read\), and list or count with that identity in the tool's user filter, or keep only the rows they own\./,
    /A list that is not so narrowed is everyone's, and its total is never "yours"\. Say how many are theirs \(none, when none are\) and leave other people's names, counts and items out of the answer: a name from a list or a result is said only when the user asked about that person\./,
    /- Say a number as what its field means\. What is free, left or available of a workspace, a quota or a project is the remaining amount that thing's own record reports, never a size or per-unit figure of a node type or a catalogue entry \(a type's 8 GPUs is not 8 free GPUs in a workspace\)\./,
    /read the record that has the remainder before you say how much is free or whether something fits; and when you cannot, say what the figure is, not that it is what is free\./,
    // A group the user names is the scope they asked for: the nearest case "my ..." must leave alone.
    /A group the user names \(my team's jobs, 我们组的任务, my workspace's\) is the scope they asked for: answer for the group, not narrowed to the user, and name its members only when asked\./,
    // "我是谁" with no question mark was answered with who the assistant is, 12 of 12 times.
    /Who the user is themselves \(我是谁, who am I, my account or role\) is asked about them, never about you, with or without a question mark: call that same self read first, and give their name from it in the first line\./,
    /Start the item when they ask for the change, except one you know the user may not make because it needs a permission or role they lack: that is answered with the refusal \(what it needs, who can grant it, what they can do instead\), never started and never put to them on a card\./,
    // The work-first rule gives way for such a change: the grant is read first, and the item starts only after the user confirms.
    /call work_create before you look anything up, except for a change you have reason to think needs a permission or role the user may lack \(the Platform knowledge notes, where the turn has them, say which\): look up what they hold first, and start that item only after what you read shows they hold it and they have confirmed it; and when what you read shows that work is needed, say what you found and what you would do, and let the user confirm it\./,
  ]) assert.match(system, rule);
  assert.equal(prompts.ROUTER_READ_PROMPT_VERSION, "router-read-v27");
  // With platform knowledge, the work-first rule says the index read is no lookup in its sense (it closes nothing: knowledge_read stays open
  // after a lookup) and comes first; without it, the rule says nothing of an index.
  const withKnowledge = prompts.renderRouterPrompt({ servers: ["safe"], github: [], knowledge: true });
  assert.match(withKnowledge, /call work_create before you look anything up \(reading the Platform knowledge index is no lookup in this sense: it closes nothing, and comes first, as that section says\), except for a change you have reason to think/);
  assert.doesNotMatch(system, /reading the Platform knowledge index/);
  // The rules are the read section's: a turn with no lookups has none of them, and the section holds no platform's own names.
  assert.doesNotMatch(prompts.renderRouterPrompt(), /Say a number as what its field means/);
  assert.deepEqual(catalogNamesIn(prompts.ROUTER_OWN_SCOPE_RULE + prompts.ROUTER_REMAINDER_RULE), []);
});

test("KT8 the read section: how a scheduled run is going is read from its scheduler, never from a board of results alone", async () => {
  const readTools = await import("../src/assistant/read-tools.js");
  const rule = prompts.renderRunStateRule(["dispatron", "pulse"]);
  for (const part of [
    /How a scheduled run is going \(a daily CI, a nightly, a top-model or release plan, one of its runs: did it start, is it still running, did it finish or fail, why, will it retry\): read the scheduler that runs it, in your first lookups\./,
    /"no data" there never means a run has not started, has not finished or failed, so never answer how a run is going from a board alone\./,
    // The nearest questions the rule must leave to the board.
    /Which model did best, by how much, and what was used are the board's to answer,/,
    /for a release test also get_releases: take the newest release and say its verdict\./,
    // A run that succeeded may be yellow: "how often was it green" was answered with the runs that succeeded (router-read-v24).
    /over several days get_plans_plan_id_trend, where a run's colour is its level, never its state/,
    /A plan's own settings \(retry, resume, notification\) are read from that plan \(get_plans, then get_plans_plan_id\) before you say what they are or which to change\./,
    // How many there are is the read's own total, also for one state (router-read-v23).
    /so are the upstream pull requests it tracks: read upstream_prs, not GitHub alone \(matched counts them all, or with a state those of that state\), then upstream_pr for one \(whether it rebases cleanly\)\./,
  ]) assert.match(rule, part);
  assert.ok(prompts.renderRouterPrompt({ servers: ["dispatron", "pulse"], github: [] }).includes(rule));
  assert.ok(!prompts.renderRouterPrompt().includes(rule), "a turn with no lookups has no such rule");
  // The scheduler's reads it names are reads the router is offered.
  const named = catalogNamesIn(rule);
  assert.deepEqual([...named].sort(), ["get_plans", "get_plans_plan_id", "get_plans_plan_id_trend", "get_releases", "get_runs", "upstream_pr", "upstream_prs"]);
  for (const t of named) {
    const server = t.startsWith("upstream_") ? "pulse" : "dispatron";
    assert.ok(readTools.ROUTER_READ_TOOLS[server].includes(t), t);
  }
  // Each server's reads are named only in a turn that has them; the rule about a board alone always stands.
  const without = (servers: string[]) => prompts.renderRouterPrompt({ servers, github: [] });
  assert.deepEqual(catalogNamesIn(prompts.renderRunStateRule(["pulse"])).sort(), ["upstream_pr", "upstream_prs"]);
  assert.deepEqual(catalogNamesIn(prompts.renderRunStateRule(["dispatron"])).sort(), ["get_plans", "get_plans_plan_id", "get_plans_plan_id_trend", "get_releases", "get_runs"]);
  assert.deepEqual(catalogNamesIn(prompts.renderRunStateRule([])), []);
  assert.doesNotMatch(without(["safe"]), /upstream_prs|get_releases/);
  assert.match(without(["safe"]), /never answer how a run is going from a board alone\. Which model did best, by how much, and what was used are the board's to answer\./);
});
