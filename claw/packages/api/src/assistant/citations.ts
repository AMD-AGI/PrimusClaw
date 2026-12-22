// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Where the router's answer came from (`CLAW_ASSISTANT_CITATIONS`): the sources a `say` cites, from the turn's own lookups only.
 *
 * The model writes [1], [2] in its text and names each number's address in `say`'s `sources`. Those addresses are never taken as
 * sources here. Brain keeps what the turn's lookups returned (`ExecuteRequest.cite`: a search's pages, a page fetched whole, the
 * objects this API's GitHub server listed; a page fetched only at an address one of those returned or the user wrote) and sends
 * `say` the entries that matched, in the MCP request's `_meta`, which the model
 * cannot write; an address no lookup returned is dropped there and counted. What arrives is checked again here before it is
 * stored with the message and sent to the channel (`AssistantSayPayload.sources`):
 *
 *  - each entry's number is 1..`CITE_MAX_PER_CALL`, once, and appears in the text as `[n]` on its own, in a text that can make no
 *    link at all (`citedNumbers`);
 *  - its address can be a source (`citeableUrl`: http or https, a host, no credentials as a user or a parameter) and has nothing
 *    a redaction would mask;
 *  - its title is a page's or a pull request's own words, which anyone may have written: it is cut to one plain line of
 *    `SAY_SOURCE_TITLE_MAX` code points with every control, format and direction character, HTML tag and character reference,
 *    markup and link character, leading block marker (heading, list, quote), address and token-like run taken out, and redacted
 *    before and after, so a channel shows it as text and never as markup, a link or an instruction. No summary of a page is kept.
 *  - all of them together stay under `SAY_SOURCES_MAX_BYTES`, so a message with its sources fits a channel's request.
 *
 * The text is never changed: it may already be on the user's screen (`stream_tool_text`).
 */
import {
  ASSISTANT_MCP_SERVER, CITE_DROPPED_META, CITE_MAX_PER_CALL, CITE_OFFERED_META, CITE_SOURCES_META, GITHUB_MCP_SERVER, citeableUrl, isCiteSourceKind,
  type CitedSource,
} from "@claw/protocol";
import { CLAW_ASSISTANT_CITATIONS, CLAW_ASSISTANT_CITE_LINK_SERVERS, CLAW_ASSISTANT_ENABLED } from "../config.js";
import { redactPublicJson } from "../events/redaction.js";
import { knowledgeOn } from "./knowledge-setting.js";
import { TOOL_NAME_PREFIX, TURN_STATE_HEADER, WORK_EVENT_PREFIX } from "./prompts.js";

/** The longest title a cited source is shown with, in code points. */
export const SAY_SOURCE_TITLE_MAX = 80;
/** What a message's sources may take, as JSON: with the longest text, the payload stays well under a channel's 16 KiB. */
export const SAY_SOURCES_MAX_BYTES = 8000;

export function assistantCitationsOn(): boolean {
  return CLAW_ASSISTANT_ENABLED && CLAW_ASSISTANT_CITATIONS;
}

/** The most addresses of the user's message a turn may confirm as sources by reading them (`userAddresses`). */
export const USER_ADDRESSES_MAX = 20;
/** An autolink as CommonMark writes one, `<https://…>` (a chat client writes a link's address so): the address is all of it. */
const AUTOLINK = /<(https?:\/\/[^\s<>]*)>/gi;
/** What separates the pieces of a message an address may run through: whitespace (as CommonMark counts it). An address also ends at `<`. */
const SPACE = /[ \t\n\r\f\v]/;
/** Where an http or https address may start in a piece of a message. */
const ADDRESS_START = /https?:\/\//gi;
/** What may stand right before an address GitHub's autolinks take (besides nothing: the start of a piece). */
const ADDRESS_BEFORE = new Set(["*", "_", "~", "("]);
/** What GitHub's autolinks leave out of an address that ends with it: the punctuation that ends a sentence, and emphasis. */
const TRAILING = new Set(["?", "!", ".", ",", ":", "*", "_", "~"]);
/** At most this many addresses are read in a message (each autolink, each place an address starts): bounded work. */
const ADDRESS_STARTS_MAX = 64;

/**
 * An address GitHub's autolinks take, from its start to the end of its piece of text: without the punctuation that ends a sentence,
 * and without a `)` at its end that closes nothing inside it (`(https://x/a)`, `[docs](https://x/a)`). Never cut anywhere else:
 * `https://x/path_(ticket-12)` stays whole, and one with a character no source address holds is no source at all.
 */
function writtenAddress(rest: string): string {
  let end = rest.length;
  let open = 0;
  let close = 0;
  for (let i = 0; i < end; i += 1) {
    if (rest[i] === "(") open += 1;
    else if (rest[i] === ")") close += 1;
  }
  while (end > 0) {
    const c = rest[end - 1];
    if (TRAILING.has(c)) end -= 1;
    else if (c === ")" && close > open) { end -= 1; close -= 1; }
    else break;
  }
  return rest.slice(0, end);
}

/**
 * The addresses the user wrote in the message a turn answers (`prompt`, as the turn was sent it), each one that can be a source
 * (`citeableUrl`), at most `USER_ADDRESSES_MAX`: a page `web_fetch` reads is a source only at one of these or at one a search or
 * GitHub lookup of the turn returned (`ExecuteRequest.cite.user_urls`). Each is a whole link of the text as GitHub's markdown makes
 * them, never a part of one: an autolink `<https://…>`, or an address its autolinks take (at the start of a piece of text between
 * whitespace, or after `(`, `*`, `_`, `~`; up to the end of the piece or a `<`, `writtenAddress`). So an address inside another's
 * query (`https://a/?url=https://b/`), or right after a letter, `=` or `<`, is none. A worker's report (`[work_event]`) is not the user's words,
 * and neither is the state Claw adds after them (`TURN_STATE_HEADER`).
 */
export function userAddresses(prompt: string): string[] {
  if (prompt.startsWith(WORK_EVENT_PREFIX)) return [];
  const out: string[] = [];
  const add = (address: string): boolean => {
    if (citeableUrl(address) && !out.includes(address)) out.push(address);
    return out.length < USER_ADDRESSES_MAX;
  };
  let starts = 0;
  // Each autolink is read whole, and leaves a `<` where it stood: an address before it ends there, and none starts right after it.
  const words = prompt.split(TURN_STATE_HEADER, 1)[0].replace(AUTOLINK, (_whole, address: string) => {
    if ((starts += 1) <= ADDRESS_STARTS_MAX) add(address);
    return "<";
  });
  for (const piece of words.split(SPACE)) {
    let taken = 0;   // where the last address read from this piece ends: a start before that is inside it
    for (const m of piece.matchAll(ADDRESS_START)) {
      if (m.index < taken || (m.index > 0 && !ADDRESS_BEFORE.has(piece[m.index - 1]))) continue;
      if ((starts += 1) > ADDRESS_STARTS_MAX) return out;
      const lt = piece.indexOf("<", m.index);
      taken = lt < 0 ? piece.length : lt;
      if (!add(writtenAddress(piece.slice(m.index, taken)))) return out;
    }
  }
  return out;
}

/**
 * `CLAW_ASSISTANT_CITE_LINK_SERVERS` read: server name to the https prefix its pages have (ending in `/`). An entry that is not
 * `name=https://host/path/` is left out.
 */
export function citeLinkServers(raw: string = CLAW_ASSISTANT_CITE_LINK_SERVERS): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of raw.split(",")) {
    const at = entry.indexOf("=");
    const name = entry.slice(0, at).trim();
    const prefix = entry.slice(at + 1).trim();
    if (at <= 0 || !name || !prefix.endsWith("/")) continue;
    const url = citeableUrl(prefix);
    if (url?.protocol === "https:" && !url.search && !url.hash && url.toString() === prefix) out[name] = prefix;
  }
  return out;
}

/**
 * A router turn's `ExecuteRequest.cite`, or null with citations off: its `say` cites, from Brain's web tools and, when the turn
 * has the user's GitHub, this API's GitHub server; a page read is a source only at an address one of those returned or the
 * user wrote in `prompt` (`userAddresses`). Of `readServers` (the plugin's servers the turn reads), those named in
 * `CLAW_ASSISTANT_CITE_LINK_SERVERS` are link servers: the pages their results name as `html_url` can be cited.
 */
export function routerCite(
  githubServers: Record<string, unknown>, prompt: string, on: boolean = assistantCitationsOn(),
  readServers: readonly string[] = [], linkServers: Record<string, string> = citeLinkServers(), knowledge: boolean = knowledgeOn(),
): { tools: string[]; source_servers: string[]; user_urls?: string[]; link_servers?: Record<string, string> } | null {
  if (!on) return null;
  const userUrls = userAddresses(prompt);
  const links = Object.fromEntries(readServers.filter((s) => Object.hasOwn(linkServers, s)).map((s) => [s, linkServers[s]]));
  return {
    tools: [`${TOOL_NAME_PREFIX}say`],
    // The user's GitHub, and the assistant's own server where the turn reads platform knowledge: the documentation pages of what its
    // `knowledge_read` returned (`knowledge.ts`).
    source_servers: [...(Object.hasOwn(githubServers, GITHUB_MCP_SERVER) ? [GITHUB_MCP_SERVER] : []), ...(knowledge ? [ASSISTANT_MCP_SERVER] : [])],
    ...(userUrls.length ? { user_urls: userUrls } : {}),
    ...(Object.keys(links).length ? { link_servers: links } : {}),
  };
}

/**
 * What became of the sources a `say` was sent: the counter's `outcome` label. `unreferenced`: the text writes no `[n]` for it;
 * `suppressed_link_text`: it does, but the text can make a link (`makesLink`), so it cites nothing.
 */
export const SAY_SOURCE_OUTCOMES = [
  "cited", "dropped_not_in_turn", "dropped_invalid", "dropped_over_cap", "unreferenced", "suppressed_link_text",
] as const;
export type SaySourceOutcome = (typeof SAY_SOURCE_OUTCOMES)[number];

export interface SaySources {
  /** The sources the message carries, by number. */
  sources: CitedSource[];
  counts: Record<SaySourceOutcome, number>;
}

/**
 * Every character that is not part of a title a person reads, by its Unicode category: controls (C0, DEL, C1), format characters
 * (zero-width, direction marks, embeddings, overrides, isolates, the BOM, ...), lone surrogates, private use, unassigned, and the
 * line and paragraph separators.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu;
/** An HTML character reference (`&lt;`, `&#60;`), which a renderer would turn back into markup. */
const ENTITY = /&#?[a-z0-9]+;/gi;
/** What makes a line a block in markdown, at its start: a heading, a list item, a quote. */
const BLOCK = /^(?:#+|[-+*>]+|\d+[.)])(?:\s+|$)/;
/** An HTML tag. */
const TAG = /<[^>]*>/g;
/** A markdown link: its label stays. */
const LINK = /\[([^\]]*)\]\([^)]*\)/g;
/**
 * Characters that make markdown emphasis, code, a table, HTML or a link. With every bracket gone no link can be made, so a title
 * keeps its parentheses (`perf(api): ...`). A `#` is a heading only at the start, and goes there.
 */
const MARKUP = /[\[\]<>*_~|`\\]/g;
/** A run of 32 or more token characters (a key, a signature, a hash) in a title: never part of a title worth showing. */
const TOKEN_RUN = /[A-Za-z0-9+=_%-]{32,}/g;
/** An address written into a title. */
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/\S*|\bwww\.\S+/gi;

const redact = (text: string): string => String(redactPublicJson(text) ?? "");

/** A source's title as it may be shown: one plain line, no markup and no address, at most `SAY_SOURCE_TITLE_MAX` code points. */
export function sourceTitle(raw: unknown, url: URL): string {
  // Redacted first, while a credential still has its own shape (the markup below takes its `_` and its prefix with it), and again
  // last, on what is shown.
  let plain = redact((typeof raw === "string" ? raw : "").replace(INVISIBLE, " "))
    // An `&` left after the references is shown as the full-width ＆, which nothing decodes (`&#60img` without its `;` is markup too).
    .replace(TAG, " ").replace(ENTITY, " ").replace(/&/g, "\uff06").replace(LINK, " $1 ").replace(ADDRESS, " ").replace(TOKEN_RUN, " ").replace(MARKUP, " ")
    .replace(/\s+/g, " ").trim();
  for (let block = plain.match(BLOCK); block; block = plain.match(BLOCK)) plain = plain.slice(block[0].length).trimStart();
  const cut = Array.from(plain).slice(0, SAY_SOURCE_TITLE_MAX).join("").trim();
  return redact(cut) || url.host;
}

/** At a position: `[n]`. */
const CITE_AT = /\[(\d{1,2})\]/y;
/** A backslash escape, as markdown resolves it (`\.` is a `.` once shown). */
const ESCAPED = /\\([!-/:-@[-`{-~])/g;
/**
 * What makes a link where it stands, as CommonMark with GitHub's autolinks reads a text: an inline link or image (a `]` right before
 * `(`: `[1] (2 days ago)` is text), an autolink or an HTML tag (`<` before a letter, `/`, `!` or `?`: `p99 < 10ms` is text), an
 * address (`://`, `www.`, `mailto:`), an e-mail address (a local part right before `@` and a dotted domain after it: a mention
 * `@alice.smith` is text). A link reference definition makes one too (`definesLink`). A placeholder is none (`PLACEHOLDER`).
 */
const LINK_MAKING = /\]\(|<[a-z/!?]|:\/\/|www\.|(?:mailto|xmpp):|[a-z0-9._+-]@[a-z0-9_-]+\.[a-z0-9_-]/i;
/**
 * An angle-bracket placeholder, `<registry>`, `<id>`, `<Harbor 域名>`, as an answer about commands and paths writes them: a `<` and an
 * ASCII letter, then letters, digits, spaces and `_+-`, then `>`, at most 60 characters, whose first word is not `a` or `area`
 * (`LINKING_ELEMENT`). It can name no address: a link written in HTML or as an autolink needs a `=`, a `:`, an `@` or a `/` inside the
 * brackets (`<a href=x>`, `<https://x>`, `<mailto:x>`, `<a@b.co>`, `</a>`), and none of them is in it, and with no `.` it cannot hold
 * the `www.` that makes one either. An anchor with an attribute that has no value (`<a href>`, a link to the page it is on) is a link
 * with no `=` in it, so the elements `a` and `area` are left out. It is taken out, with nothing put in its place, before
 * `LINK_MAKING` reads the text, so what it was written between (`www<x>.evil.example`) is read as it would be without it, and nothing
 * `LINK_MAKING` finds is hidden inside it.
 */
const PLACEHOLDER = /<[A-Za-z][\p{L}\p{N} _+-]{0,59}>/gu;
/** The HTML elements that make a link, which a placeholder may not be named for: `<a href>` links to the page it is on. */
const LINKING_ELEMENT = /^(?:a|area)(?: |$)/i;
/** What may stand before a link reference definition's `[` on its line: indentation, a quote's `>`, a list item's marker. */
const LINE_LEAD = new Set([" ", "\t", ">", "*", "+", "-", ".", ")", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);

/**
 * Whether the text defines a link reference (`[1]: https://…`, `[^2]: …`), which makes every `[1]` of it a link: a `[` that opens
 * its line (only `LINE_LEAD` before it) closed by `]:`, its label holding no bracket and maybe running across lines. `Status [1]:
 * merged` defines nothing.
 */
function definesLink(text: string): boolean {
  let lead = true;
  let open = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "[") open = lead;
    else if (c === "]") {
      if (open && text[i + 1] === ":") return true;
      open = false;
    }
    lead = c === "\n" || (lead && LINE_LEAD.has(c));
  }
  return false;
}

/**
 * Whether the text can make a link (`LINK_MAKING`, `definesLink`), read as it is shown: with its backslash escapes resolved, and
 * without its placeholders (`PLACEHOLDER`). The personal agent reads a text by the same rule (`makesLink` of its `citations.ts`).
 */
export function makesLink(text: string): boolean {
  const shown = text.replace(ESCAPED, "$1");
  const bare = shown.replace(PLACEHOLDER, (tag) => (LINKING_ELEMENT.test(tag.slice(1, -1)) ? tag : ""));
  return LINK_MAKING.test(bare) || definesLink(shown);
}

/**
 * The numbers the text writes as `[n]` on their own, outside every bracket. An escaped bracket is no bracket; an unclosed `[`
 * leaves what follows it unwritten.
 */
function writtenNumbers(text: string): Set<number> {
  const out = new Set<number>();
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\\") { i += 1; continue; }
    if (c === "[") {
      CITE_AT.lastIndex = i;
      const m = depth === 0 ? CITE_AT.exec(text) : null;
      if (m) { out.add(Number(m[1])); i += m[0].length - 1; continue; }
      depth += 1;
    } else if (c === "]") {
      depth = Math.max(depth - 1, 0);
    }
  }
  return out;
}

/**
 * The numbers the text cites: the ones it writes as `[n]` on their own (`writtenNumbers`), and none at all in a text that can make a
 * link (`makesLink`). The router is told to put addresses in `sources` and never in the text, so no `[n]` can be, or be inside, a
 * link to an address of the model's.
 */
export function citedNumbers(text: string): Set<number> {
  return makesLink(text) ? new Set() : writtenNumbers(text);
}

const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? Math.min(v, 1000) : 0);

/**
 * The sources a `say` carries, from the request `_meta` Brain sent (`ExecuteRequest.cite`) and the text, checked as the header
 * says, with what became of each. Never the model's own `sources` argument: without `_meta` (citations off, an older Brain) none.
 */
export function saySources(meta: unknown, text: string): SaySources {
  const counts: Record<SaySourceOutcome, number> = {
    cited: 0, dropped_not_in_turn: 0, dropped_invalid: 0, dropped_over_cap: 0, unreferenced: 0, suppressed_link_text: 0,
  };
  const sources: CitedSource[] = [];
  if (!meta || typeof meta !== "object") return { sources, counts };
  const m = meta as Record<string, unknown>;
  const dropped = m[CITE_DROPPED_META] && typeof m[CITE_DROPPED_META] === "object" ? m[CITE_DROPPED_META] as Record<string, unknown> : {};
  counts.dropped_not_in_turn += count(dropped.not_in_turn);
  counts.dropped_invalid += count(dropped.invalid);
  counts.dropped_over_cap += count(dropped.over_cap);
  const listed = Array.isArray(m[CITE_SOURCES_META]) ? m[CITE_SOURCES_META] as unknown[] : [];
  const written = writtenNumbers(text);
  const linked = makesLink(text);
  const seen = new Set<number>();
  let bytes = 2;
  for (const raw of listed) {
    if (seen.size >= CITE_MAX_PER_CALL) { counts.dropped_over_cap += 1; continue; }
    const e = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const n = e.n;
    const url = citeableUrl(e.url);
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > CITE_MAX_PER_CALL || seen.has(n)
      || !url || redact(e.url as string) !== e.url || !isCiteSourceKind(e.kind)) {
      counts.dropped_invalid += 1;
      continue;
    }
    seen.add(n);
    if (!written.has(n)) { counts.unreferenced += 1; continue; }
    if (linked) { counts.suppressed_link_text += 1; continue; }
    const source: CitedSource = { n, url: e.url as string, title: sourceTitle(e.title, url), kind: e.kind };
    const size = Buffer.byteLength(JSON.stringify(source)) + 1;
    if (bytes + size > SAY_SOURCES_MAX_BYTES) { counts.dropped_over_cap += 1; continue; }
    bytes += size;
    sources.push(source);
    counts.cited += 1;
  }
  sources.sort((a, b) => a.n - b.n);
  return { sources, counts };
}

/**
 * How many documentation pages Brain says the run's lookups kept, when this call is the one it asked to cite them
 * (`CITE_OFFERED_META`: the first citing call after a `knowledge_read`, once in the run); 0 for any other call. The number comes from
 * the request's `_meta`, as the sources do, and not from the model's arguments.
 */
export function offeredPages(meta: unknown): number {
  return meta && typeof meta === "object" ? count((meta as Record<string, unknown>)[CITE_OFFERED_META]) : 0;
}

/**
 * What a say is told when it was asked to cite the documentation pages its turn read (`offeredPages`) and its message cites none:
 * what to do, from why (an address or a link in the text makes every source of it void; the text writes no [n]; or no source was
 * passed), and that an answer which uses none of the pages is not asked again on the second call (Brain asks once in a run). The
 * router once answered with no source at all when told only to fix the sources (`CITATION_NEXT_STEP`), so it is told which step to
 * take and that this one is not a reason to leave the answer without.
 */
export function citationNeeded(text: string, pages: number): string {
  const linked = makesLink(text);
  const writes = writtenNumbers(text).size > 0;
  return `this turn read ${pages} documentation page${pages === 1 ? "" : "s"} of the platform's reference (the addresses in the cite lists of its knowledge_read results), and the message cites none of them. `
    + "Cite the page of each entry the answer used: write [1], [2] right after the sentence it supports, and pass those pages' addresses in say's sources, copied exactly from a cite list "
    + `(sources[0] is [1])${writes ? "" : "; the text writes no [n] now"}. `
    + (linked
      ? "The text can also make a link (an address, a markdown link or an HTML tag, in code too), and then none of its sources counts, because the user sees each [n] as the link to its source: "
        + "name a page in words, and leave every address and link out of the text. "
      : "")
    + "Then call say again. If the answer used none of those pages (it says the documentation does not state it, or it answers only from the user's own data), call say again with the same text: "
    + "that goes out as it is, and this is asked once.";
}
