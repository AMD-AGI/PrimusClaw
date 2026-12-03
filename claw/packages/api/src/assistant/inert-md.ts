// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Text a machine reported (a conversation's title, a folder, the machine's own name), made inert for a card the user reads as
 * markdown: every character markdown or HTML reads as markup is escaped, and a scheme's "://" is broken so nothing autolinks. A
 * title like "[Confirm](https://x)" is shown as those characters, never as a link or a button-looking word.
 *
 * `plainParens`: leave parentheses as they are, except the "(" right after a "]" (what would open a link's address, with the "]"
 * escaped as well, so no reader that skips the escapes sees one). For a name that has them in it ("Claude Code (dev pod, /home/u)"),
 * which a channel that shows the escapes, or a log, would otherwise print as "Claude Code \(dev pod, /home/u\)".
 */
export function inertMd(text: string | null | undefined, opts: { plainParens?: boolean } = {}): string {
  const markup = opts.plainParens ? /[\\`*_[\]<>|~]|(?<=\])\(/g : /[\\`*_[\]()<>|~]/g;
  return String(text ?? "")
    .replace(markup, (ch) => `\\${ch}`)
    .replace(/:\/\//g, ":/\u200b/")
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\u200b.`);
}
