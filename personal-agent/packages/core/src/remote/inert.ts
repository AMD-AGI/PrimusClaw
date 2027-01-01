// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Text an agent, its connector or a machine supplied is untrusted: it is shown only as inert text. `neutral` makes one short
 * line of it (credential shapes masked before the cut, so a cut cannot leave half a credential; no link or tag can be built
 * from it); `defang` keeps a JSON value whole but inert; `lit` is `neutral` for a card TextBlock, which reads markdown.
 */
import { redactText as redact } from "../security/redact.js";
import { DROPPED_BY_RICH_TEXT } from "../text/code-blocks.js";
import { neutral as neutralText } from "../text/neutral.js";
import { clipLine, pyStr } from "../text/py-text.js";
import { breakAddresses } from "./links/answer.js";
import { breakDomainsAndMails } from "./links/scans.js";

const MARKDOWN = /([\\`*_[\]<])/g;

/** `text` for a card TextBlock, which reads markdown: its markup characters escaped, so that `__init__.py` is not bold. */
export function plain(text: string): string {
  return text.replace(MARKDOWN, "\\$1");
}

/** One short line of untrusted text, safe in a card or a list (`text/neutral`), from whatever a connector reported: a value that
 * is not text is read as Python's `str(value or "")` would. */
export function neutral(text: unknown, limit = 200): string {
  // (a bidi override the rich text drops before reading would join `https:\u{202e}//` into an address there: dropped here first;
  // then no bare address the rich text or a client links by itself, `https://`, `www.`, a bare domain or a mail address,
  // escaped or not; then the cut)
  const flat = neutralText(
    pyStr(text).replace(DROPPED_BY_RICH_TEXT, (ch) => (ch.charCodeAt(0) <= 0x7f ? " " : "")),
    Infinity,
  );
  return clipLine(breakLinks(flat), limit);
}

/** `text` with no address a client links by itself (`https://`, `www.`, a bare domain, a mail address, escaped or not): a
 * zero-width space breaks each, which no one sees. Where the text is shown as it is (a short line, the window card's output, the
 * full output), not made words as an answer is. */
export function breakLinks(text: string): string {
  return breakDomainsAndMails(breakAddresses(text));
}

/** `neutral`, then markup escaped: text supplied by an agent, a machine or a session as it goes into a card TextBlock. */
export function lit(text: unknown, limit: number): string {
  return plain(neutral(text, limit));
}

/** `text` whole, but unable to make a markdown link or image (`](` gets a zero-width space inside) or a tag (`<`/`>` look-alikes). */
export function inertLinks(text: string): string {
  return text.replaceAll("](", "]\u{200b}(").replaceAll("<", "\u{2039}").replaceAll(">", "\u{203a}");
}

/** A copy of an agent's JSON with every string unable to make a link or a tag: `](` gets a zero-width space inside, and
 * `<`/`>` become look-alikes. Unlike `neutral` it keeps the text whole. */
export function defang(value: unknown): unknown {
  if (typeof value === "string") return inertLinks(value);
  if (Array.isArray(value)) return value.map(defang);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [defang(pyStr(k)) as string, defang(v)]));
  }
  return value;
}

/** `text` with credential-shaped values masked. */
export function masked(text: string): string {
  return redact(text).text;
}
