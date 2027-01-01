// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A long answer cut inside a code block: every message that carries a part of the block shows it as code. */

import assert from "node:assert/strict";
import { it } from "node:test";

import { answerParts as remoteParts } from "../../src/remote/answer.js";
import { blocks, carryCode } from "../../src/text/code-blocks.js";
import { answerParts, replyParts, WHOLE_CUT_NOTE, wholeParts } from "../../src/turn/answer-parts.js";

/** `parts` as cut out of the text they are of, a line break between each two (`sep`). */
const carry = (parts: readonly string[], sep = "\n"): string[] => carryCode(parts, parts.join(sep));
const line = (n: number): string => `    step_${String(n)} = run(${String(n)})  # ${"x".repeat(60)}`;
const lines = (from: number, to: number): string =>
  Array.from({ length: to - from }, (_, i) => line(from + i)).join("\n");
/** What the messages show as code, joined: the lines of every fenced block without its fences. */
const codeOf = (parts: readonly string[]): string =>
  parts
    .flatMap((part) => blocks(part).filter(([, isCode]) => isCode))
    .map(([block]) => block.replace(/^.*\n/u, "").replace(/\n?(?:`{3,}|~{3,})\s*$/u, ""))
    .join("\n");

for (const [name, cut] of [
  ["the assistant's reply", (text: string) => wholeParts(text)],
  ["a session's answer", (text: string) => answerParts(text, "https://l")],
  ["a remote agent's answer", (text: string) => remoteParts(text)],
] as const)
  it(`${name}: a script longer than a message is code in every message, no line lost or moved`, () => {
    const script = lines(0, 60);
    const parts = cut(`Here it is:\n\n\`\`\`python\n${script}\n\`\`\`\n\nRun it with \`python3 a.py\`.`);
    assert.equal(parts.length, 2);
    assert.equal(codeOf(parts), script);
    assert.ok(parts[0]?.endsWith("\n```"));
    assert.ok(parts[1]?.startsWith("```python\n    step_"));
    assert.ok(parts[1]?.endsWith("```\n\nRun it with `python3 a.py`."));
  });

it("an answer shortened inside a code block has its note outside the block", () => {
  const text = `\`\`\`\n${lines(0, 200)}\n\`\`\``;
  for (const last of [wholeParts(text)[2], answerParts(text, "https://l")[2], remoteParts(text)[2]]) {
    const [block, after] = blocks(last ?? "");
    assert.equal(block?.[1], true);
    assert.equal(after?.[1], false);
  }
  assert.ok(wholeParts(text)[2]?.endsWith(`\n\`\`\`${WHOLE_CUT_NOTE}`));
});

it("the rest of a reply opens again the block that the words already shown end in, and leaves those words alone", () => {
  const shown = `\`\`\`sh\n${lines(0, 50)}\n`;
  const parts = replyParts(`${shown}${lines(50, 60)}\n\`\`\``, shown);
  assert.equal(parts[0], shown);
  assert.deepEqual(parts.slice(1), [`\`\`\`sh\n${lines(50, 60)}\n\`\`\``]);
  // the words shown lack the closing fence only: nothing is left to say
  assert.deepEqual(replyParts(`${shown}\`\`\``, shown), [shown]);
});

it("a cut right after a block's opening line, or right before its end, leaves no empty block", () => {
  assert.deepEqual(carry(["text\n```py", "a = 1\n```"]), ["text", "```py\na = 1\n```"]);
  assert.deepEqual(carry(["```py\na = 1", "```\n\nafter"]), ["```py\na = 1\n```", "after"]);
  assert.deepEqual(carry(["```py\na = 1", "```"]), ["```py\na = 1\n```"]);
});

it("a block is opened again with its own marks and its whole opening line, over any number of messages", () => {
  assert.deepEqual(carry(["~~~~ sh\na", "b\n~~~", "c\n~~~~\nend"]), [
    "~~~~ sh\na\n~~~~",
    "~~~~ sh\nb\n~~~\n~~~~",
    "~~~~ sh\nc\n~~~~\nend",
  ]);
  const opening = `\`\`\`${"i".repeat(200)}`;
  assert.deepEqual(carry([`${opening}\na`, "b"]), [`${opening}\na\n\`\`\``, `${opening}\nb\n\`\`\``]);
  assert.deepEqual(carry([`text\n${opening}`, "b\n```"]), ["text", `${opening}\nb\n\`\`\``]);
});

it("a cut inside a block's first or last line leaves no piece of that line in the code", () => {
  assert.deepEqual(carry(["text\n```py", "thon title=x\na = 1\n```"], ""), ["text", "```python title=x\na = 1\n```"]);
  assert.deepEqual(carry(["text\n``", "`python\na = 1\n```"], ""), ["text", "```python\na = 1\n```"]);
  assert.deepEqual(carry(["```py\na = 1\n``", "`\nafter"], ""), ["```py\na = 1\n```", "after"]);
  // a part that goes on with one block and ends in the first line of the next
  assert.deepEqual(carry(["```py\na = 1\n", "b = 2\n```\n~~~ s", "h\nls\n~~~"], ""), [
    "```py\na = 1\n```",
    "```py\nb = 2\n```",
    "~~~ sh\nls\n~~~",
  ]);
  // the words already shown end inside the opening line: they stay, and the code after them has the whole line
  const shown = `${"p".repeat(1600)}\n\nHere it is:\n\`\`\`py`;
  const text = `${shown}thon\n${lines(0, 25)}\n\`\`\``;
  assert.deepEqual(replyParts(text, shown), [shown, `\`\`\`python\n${lines(0, 25)}\n\`\`\``]);
});

it("a block whose opening line is too long to be said again stays as it was cut, and nothing of it is lost", () => {
  for (const chars of [600, 7000, 8900]) {
    const text =
      `Here it is:\n\`\`\`${"i".repeat(chars)}\na = 1\n\`\`\`\n${"p".repeat(chars > 1000 ? 0 : 2800)}`.trimEnd();
    const parts = wholeParts(text);
    assert.ok(parts.length > 1);
    assert.equal(parts.join("").replaceAll("\n", ""), text.replaceAll("\n", ""));
  }
  // the longest that is said again is 500 characters, its line break not counted
  const opened = (chars: number): string => `\`\`\`${"i".repeat(chars - 3)}`;
  assert.deepEqual(carry([`${opened(500)}\na`, "b\n```"]), [`${opened(500)}\na\n\`\`\``, `${opened(500)}\nb\n\`\`\``]);
  assert.deepEqual(carry([`${opened(501)}\na`, "b\n```"]), [`${opened(501)}\na`, "b\n```"]);
  // (counted as the cut counts them, a sign outside the basic plane as one)
  const signs = `\`\`\`${"🙂".repeat(497)}`;
  assert.deepEqual(carry([`${signs}\na`, "b\n```"]), [`${signs}\na\n\`\`\``, `${signs}\nb\n\`\`\``]);
  // beyond what three messages hold it is cut with the note, its start still said
  const [first = "", ...more] = wholeParts(`\`\`\`${"i".repeat(20_000)}\na = 1\n\`\`\``);
  assert.equal(first, `\`\`\`${"i".repeat(2997)}`);
  assert.ok(more.at(-1)?.endsWith(WHOLE_CUT_NOTE));
});

it("what is not cut, or holds no open block, is not changed", () => {
  assert.deepEqual(carry(["```py\na = 1"]), ["```py\na = 1"]);
  assert.deepEqual(carry(["one ```", "two\n```x```\nthree"]), ["one ```", "two\n```x```\nthree"]);
  assert.deepEqual(carry(["```\na\n```", "b"]), ["```\na\n```", "b"]);
});
