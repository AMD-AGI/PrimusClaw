// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A prompt Claude Code put back into the terminal's box (Esc before anything came back), which the person then edited and sent
 * again: the chat must show what the terminal shows, the prompt that stayed. The shapes are real: `support/transcripts/*.jsonl`
 * are stretches of transcripts a Claude Code (2.1.334 and 2.1.335) wrote in a tmux pane (words and ids replaced, links kept).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe } from "node:test";
import { TranscriptTail, transcriptUpdates, type TranscriptUpdate } from "../src/attach.js";
import { PromptRewinds, type RewindEntry } from "../src/prompt-rewind.js";
import { tmpdir } from "./support/tmp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const lines = (name: string): string[] => fs.readFileSync(path.join(here, "support", "transcripts", name), "utf8").split("\n").filter(Boolean);

/** The text of each prompt of a transcript, by its entry id, to name a retraction by the words of the prompt it takes away. */
function wordsById(all: string[]): Map<string, string> {
  const words = new Map<string, string>();
  for (const l of all) {
    const doc = JSON.parse(l) as { uuid?: string; type?: string; message?: { content?: unknown } };
    if (doc.type === "user" && doc.uuid && typeof doc.message?.content === "string") words.set(doc.uuid, doc.message.content);
  }
  return words;
}

/** What a chat is told, one word each: `prompt: <text>`, `agent: <text>`, `retracted: <the words of the prompt>`, and the turn's end. */
function told(updates: TranscriptUpdate[], words: Map<string, string>): string[] {
  return updates.map((u) => {
    const text = String((u.update.content as { text?: unknown } | undefined)?.text ?? "");
    if (u.type === "user_message_chunk") return `prompt: ${text}`;
    if (u.type === "agent_message_chunk") return `agent: ${text}`;
    if (u.type === "user_message_retracted") return `retracted: ${words.get(String(u.update.messageId)) ?? `?${String(u.update.messageId)}`}`;
    return u.type;
  });
}

/** The index of the first line that is a prompt with these words. */
const promptAt = (all: string[], text: string): number => all.findIndex((l) => (JSON.parse(l) as { message?: { content?: unknown } }).message?.content === text);

/** A tail that follows an empty file and looks after each of the given line counts: what each look told. */
function looks(all: string[], counts: number[]): string[][] {
  const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
  fs.writeFileSync(file, "");
  const tail = new TranscriptTail(() => file);
  tail.fromEnd();
  const words = wordsById(all);
  let from = 0;
  return counts.map((to) => {
    fs.appendFileSync(file, all.slice(from, to).map((l) => `${l}\n`).join(""));
    from = to;
    return told(tail.poll(), words);
  });
}

describe("a prompt Claude Code put back into the box and the person sent again", () => {
  test("Esc before output at the first prompt of a conversation: one look shows only the prompt that stayed", () => {
    const all = lines("esc-before-output-first-prompt.jsonl");
    assert.deepEqual(looks(all, [all.length]), [["prompt: prompt one, edited", "agent: answer", "turn_done"]]);
  });

  test("Esc before output after an answered turn: the same", () => {
    const all = lines("esc-before-output-later-turn.jsonl");
    assert.deepEqual(looks(all, [all.length]), [[
      "prompt: prompt one", "agent: answer one", "turn_done", "prompt: prompt two, edited", "agent: answer two", "turn_done",
    ]]);
  });

  test("the first prompt was shown already: it is taken back right before the prompt that replaced it, and the chat's order holds", () => {
    const all = lines("esc-before-output-later-turn.jsonl");
    const resent = promptAt(all, "prompt two, edited");
    // (a look between the two prompts: a person edits for a while)
    const got = looks(all, [resent - 2, all.length]);
    assert.deepEqual(got, [
      ["prompt: prompt one", "agent: answer one", "turn_done", "prompt: prompt two"],
      ["retracted: prompt two", "prompt: prompt two, edited", "agent: answer two", "turn_done"],
    ]);
  });

  test("the first prompt of a conversation, with the context Claude Code adds under it, is taken back the same", () => {
    const all = lines("esc-before-output-first-prompt.jsonl");
    const resent = promptAt(all, "prompt one, edited");
    assert.deepEqual(looks(all, [resent - 2, all.length]), [
      ["prompt: prompt one"],
      ["retracted: prompt one", "prompt: prompt one, edited", "agent: answer", "turn_done"],
    ]);
  });

  test("the first prompt of a conversation with hooks installed, where the prompt sent in its place hangs from the last attachment of the first", () => {
    const all = lines("esc-before-output-first-prompt-with-hooks.jsonl");
    const resent = promptAt(all, "prompt one, edited");
    assert.deepEqual(looks(all, [all.length]), [["prompt: prompt one, edited", "agent: answer", "turn_done"]]);
    assert.deepEqual(looks(all, [resent - 2, all.length]), [
      ["prompt: prompt one"],
      ["retracted: prompt one", "prompt: prompt one, edited", "agent: answer", "turn_done"],
    ]);
  });

  test("Esc before output twice in a row: each prompt that was put back is taken back by the one that follows it", () => {
    const all = lines("esc-before-output-twice.jsonl");
    const second = promptAt(all, "prompt two, edited");
    const third = promptAt(all, "prompt two, edited twice");
    assert.deepEqual(looks(all, [second - 2, third - 2, all.length]), [
      ["agent: answer one", "turn_done", "prompt: prompt two"],
      ["retracted: prompt two", "prompt: prompt two, edited"],
      ["retracted: prompt two, edited", "prompt: prompt two, edited twice", "agent: answer two", "turn_done"],
    ]);
    // (and read in one look, only the last of the three is ever shown)
    assert.deepEqual(looks(all, [all.length]), [["agent: answer one", "turn_done", "prompt: prompt two, edited twice", "agent: answer two", "turn_done"]]);
  });

  test("a prompt put back is never sent when the prompt that replaced it is in the same look, however many reads the look takes", () => {
    const all = lines("esc-before-output-later-turn.jsonl");
    const first = promptAt(all, "prompt two");
    const first_ = JSON.parse(all[first] as string) as { uuid: string };
    // (Claude Code writes a large attachment under a prompt: a prompt_snapshot is 0.2 MB and more, so the two prompts are in different
    // reads of one look)
    const snapshot = JSON.stringify({
      parentUuid: first_.uuid, isSidechain: false, type: "attachment", uuid: "c1a0ff00-0000-4000-8000-00000000ff00",
      attachment: { type: "prompt_snapshot", text: "x".repeat(600_000) },
    });
    const withSnapshot = [...all.slice(0, first + 1), snapshot, ...all.slice(first + 1)];
    assert.deepEqual(looks(withSnapshot, [withSnapshot.length]), [[
      "prompt: prompt one", "agent: answer one", "turn_done", "prompt: prompt two, edited", "agent: answer two", "turn_done",
    ]]);
  });

  test("a watch that starts again from the end of the transcript (the connector restarted) still takes back a prompt it had shown", () => {
    const all = lines("esc-before-output-later-turn.jsonl");
    const resent = promptAt(all, "prompt two, edited");
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, all.slice(0, resent - 1).map((l) => `${l}\n`).join(""));
    const words = wordsById(all);
    const tail = new TranscriptTail(() => file);
    tail.fromEnd(); // (nothing of what is there is told again)
    assert.deepEqual(tail.poll(), []);
    fs.appendFileSync(file, all.slice(resent - 1).map((l) => `${l}\n`).join(""));
    assert.deepEqual(told(tail.poll(), words), ["retracted: prompt two", "prompt: prompt two, edited", "agent: answer two", "turn_done"]);
  });

  test("a prompt put back is still taken back when the attachment its replacement follows is too long to be read (over a megabyte)", () => {
    const all = lines("esc-before-output-first-prompt-with-hooks.jsonl");
    const resent = promptAt(all, "prompt one, edited");
    const attachmentsOfFirst = all.slice(promptAt(all, "prompt one") + 1, resent).map((l) => JSON.parse(l) as { type?: string; uuid?: string; parentUuid?: string });
    const lastAttachment = attachmentsOfFirst.filter((d) => d.type === "attachment").at(-1);
    assert.ok(lastAttachment?.uuid);
    // (written as Claude Code writes it: the id of the line and its type come after the payload; the line is longer than a read is held)
    const huge = (uuid: string, parent: string | undefined) =>
      `{"parentUuid":"${String(parent)}","isSidechain":false,"attachment":{"type":"prompt_snapshot","text":"${"x".repeat(1_500_000)}"},"type":"attachment","uuid":"${uuid}","timestamp":"2026-12-03T07:31:57.000Z","sessionId":"5e5510a0-0000-4000-8000-000000000001","version":"2.1.335"}`;
    const hugeId = "c1a0ff03-0000-4000-8000-00000000ff03";
    // the replacement hangs from the huge attachment, which hangs from the first prompt's last attachment
    const resentDoc = JSON.parse(all[resent] as string) as Record<string, unknown>;
    const replacement = JSON.stringify({ ...resentDoc, parentUuid: hugeId });
    const before = all.slice(0, resent);
    const withHuge = [...before, huge(hugeId, lastAttachment.uuid), replacement, ...all.slice(resent + 1)];
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, "");
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    const words = wordsById(all);
    fs.appendFileSync(file, withHuge.map((l) => `${l}\n`).join(""));
    const got = told(tail.poll(), words);
    // (the huge line says nothing to show; the prompt it makes no difference to was never sent: one look, only the replacement)
    assert.deepEqual(got.slice(0, 1), ["prompt: prompt one, edited"]);
    // and read in two looks, the first prompt having been shown: it is taken back
    const file2 = path.join(tmpdir("cc-rewind-"), "t2.jsonl");
    fs.writeFileSync(file2, "");
    const tail2 = new TranscriptTail(() => file2);
    tail2.fromEnd();
    fs.appendFileSync(file2, [...before, huge(hugeId, lastAttachment.uuid)].map((l) => `${l}\n`).join(""));
    assert.deepEqual(told(tail2.poll(), words), ["prompt: prompt one"]);
    fs.appendFileSync(file2, [replacement, ...all.slice(resent + 1)].map((l) => `${l}\n`).join(""));
    assert.deepEqual(told(tail2.poll(), words).slice(0, 2), ["retracted: prompt one", "prompt: prompt one, edited"]);
  });

  test("a call-started line, which has no place in the conversation, changes nothing of which prompt is taken back", () => {
    // (Claude Code 2.1.358 writes one as a call starts: it names the entries around it, but has no id or parent of its own)
    const started = (n: number) => JSON.stringify({
      type: "call-started", sessionId: "s", timestamp: "2026-12-28T04:56:19.228Z", toolUseId: `toolu_${String(n)}`, name: "Bash", input: { command: "true" }, promptUuid: "p", lastRowUuid: "p",
    });
    for (const name of ["esc-before-output-first-prompt", "esc-before-output-first-prompt-with-hooks", "esc-before-output-later-turn", "esc-before-output-twice", "esc-after-output", "normal-turns", "rewind-over-answered-turn"]) {
      const all = lines(`${name}.jsonl`);
      const between = all.flatMap((l, i) => [l, started(i)]);
      const calls = (got: string[][]) => got.map((look) => look.filter((w) => w !== "tool_call"));
      assert.deepEqual(calls(looks(between, [between.length])), calls(looks(all, [all.length])), name);
      // (and a look after every line)
      assert.deepEqual(calls(looks(between, between.map((_, i) => i + 1))).flat(), calls(looks(all, all.map((_, i) => i + 1))).flat(), `${name}, line by line`);
    }
  });

  test("a line too long to be read whose place cannot be told lets go of what waits: no prompt is taken back that may have been answered", () => {
    const all = lines("esc-before-output-later-turn.jsonl");
    const first = promptAt(all, "prompt two");
    const resent = promptAt(all, "prompt two, edited");
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, "");
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    const words = wordsById(all);
    fs.appendFileSync(file, all.slice(0, first + 1).map((l) => `${l}\n`).join(""));
    tail.poll();
    // (a line of 1.5 MB that does not start as Claude Code's lines do: it may be an answer under the prompt)
    fs.appendFileSync(file, `{"odd":"${"y".repeat(1_500_000)}"}\n`);
    fs.appendFileSync(file, all.slice(resent - 1).map((l) => `${l}\n`).join(""));
    const got = told(tail.poll(), words);
    assert.ok(!got.some((w) => w.startsWith("retracted")), got.join(" | "));
  });

  test("a restarted watch reaches back over the large attachments Claude Code writes under a prompt to find the prompt it had shown", () => {
    const all = lines("esc-before-output-later-turn.jsonl");
    const first = promptAt(all, "prompt two");
    const resent = promptAt(all, "prompt two, edited");
    const first_ = JSON.parse(all[first] as string) as { uuid: string };
    // (a prompt_snapshot attachment is 0.2 MB and more, and the first prompt of a conversation has a few attachments under it: the
    // prompt is far from the end of the transcript by the time the prompt that replaces it is written)
    const snapshot = (uuid: string, parent: string) => JSON.stringify({
      parentUuid: parent, isSidechain: false, type: "attachment", uuid, attachment: { type: "prompt_snapshot", text: "x".repeat(900_000) },
    });
    const a1 = snapshot("c1a0ff01-0000-4000-8000-00000000ff01", first_.uuid);
    const a2 = snapshot("c1a0ff02-0000-4000-8000-00000000ff02", "c1a0ff01-0000-4000-8000-00000000ff01");
    const before = [...all.slice(0, first + 1), a1, a2, ...all.slice(first + 1, resent - 1)];
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, before.map((l) => `${l}\n`).join(""));
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    fs.appendFileSync(file, all.slice(resent - 1).map((l) => `${l}\n`).join(""));
    assert.deepEqual(told(tail.poll(), wordsById(all)).slice(0, 2), ["retracted: prompt two", "prompt: prompt two, edited"]);
  });

  test("a prompt shown before a restart that a prompt written while the connector was down took back goes from the chat all the same", () => {
    const all = lines("esc-before-output-twice.jsonl");
    const second = promptAt(all, "prompt two, edited");
    const third = promptAt(all, "prompt two, edited twice");
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    const words = wordsById(all);
    // the first watch showed the first of the three prompts
    fs.writeFileSync(file, "");
    const before = new TranscriptTail(() => file);
    before.fromEnd();
    fs.appendFileSync(file, all.slice(0, second - 1).map((l) => `${l}\n`).join(""));
    assert.deepEqual(told(before.poll(), words), ["agent: answer one", "turn_done", "prompt: prompt two"]);
    // the connector is down while the second prompt takes its place; the restarted watch starts from the end
    fs.appendFileSync(file, all.slice(second - 1, third - 1).map((l) => `${l}\n`).join(""));
    const after = new TranscriptTail(() => file);
    after.fromEnd();
    fs.appendFileSync(file, all.slice(third - 1).map((l) => `${l}\n`).join(""));
    // what the chat is told: the first prompt goes (told by the restart), the second (never shown) is taken back too, and the third shows
    assert.deepEqual(told(after.poll(), words), [
      "retracted: prompt two", "retracted: prompt two, edited", "prompt: prompt two, edited twice", "agent: answer two", "turn_done",
    ]);
  });

  test("a restart in the middle of a line Claude Code is writing reads that line whole afterwards: the answer under a prompt is not lost", () => {
    const all = lines("normal-turns.jsonl");
    const first = promptAt(all, "prompt one");
    const answer = all.findIndex((l, i) => i > first && (JSON.parse(l) as { type?: string }).type === "assistant");
    const resent = JSON.parse(all[promptAt(all, "prompt two")] as string) as Record<string, unknown>;
    const firstDoc = JSON.parse(all[first] as string) as { parentUuid: string | null };
    // (a rewind of the terminal over the answered first turn: the prompt written next has the first prompt's parent)
    const again = JSON.stringify({ ...resent, uuid: "c1a0ff09-0000-4000-8000-00000000ff09", parentUuid: firstDoc.parentUuid });
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    const answerLine = all[answer] as string;
    const cut = Math.floor(answerLine.length / 2);
    fs.writeFileSync(file, `${all.slice(0, answer).map((l) => `${l}\n`).join("")}${answerLine.slice(0, cut)}`);
    const tail = new TranscriptTail(() => file);
    tail.fromEnd(); // (the connector restarts while the answer is being written)
    fs.appendFileSync(file, `${answerLine.slice(cut)}\n${again}\n`);
    const got = told(tail.poll(), wordsById(all));
    assert.ok(!got.some((w) => w.startsWith("retracted")), got.join(" | "));
    assert.ok(got.includes("agent: answer one"), "the answer is read whole");
  });

  test("a restarted watch tells every prompt it finds taken back, however many", () => {
    const user = (uuid: string, parent: string, text: string) => JSON.stringify({
      parentUuid: parent, isSidechain: false, type: "user", uuid, promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: text },
    });
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, Array.from({ length: 41 }, (_, i) => `${user(`c1a0${String(i).padStart(4, "0")}-0000-4000-8000-000000000000`, "c1a0aaaa-0000-4000-8000-00000000aaaa", `try ${String(i)}`)}\n`).join(""));
    const tail = new TranscriptTail(() => file);
    tail.fromEnd();
    assert.equal(tail.poll().filter((u) => u.type === "user_message_retracted").length, 40, "each prompt but the last was put back");
  });

  test("a prompt put back right after a restarted watch took the size it starts from is still taken back", () => {
    const all = lines("esc-before-output-later-turn.jsonl");
    const resent = promptAt(all, "prompt two, edited");
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, all.slice(0, resent - 1).map((l) => `${l}\n`).join(""));
    const tail = new TranscriptTail(() => file);
    const real = { stat: fs.statSync, fstat: fs.fstatSync };
    let grown = false;
    // (the replacement prompt is appended right after the first size the watch takes: what it reads of the end of the transcript must
    // stop at that size, or it would see the replacement without ever having seen the prompt it takes back as still waiting)
    const grow = <T>(size: T): T => {
      if (!grown) { grown = true; fs.appendFileSync(file, all.slice(resent - 1).map((l) => `${l}\n`).join("")); }
      return size;
    };
    (fs as { statSync: unknown }).statSync = (...a: unknown[]) => grow((real.stat as (...x: unknown[]) => unknown)(...a));
    (fs as { fstatSync: unknown }).fstatSync = (...a: unknown[]) => grow((real.fstat as (...x: unknown[]) => unknown)(...a));
    try { tail.fromEnd(); } finally { (fs as { statSync: unknown }).statSync = real.stat; (fs as { fstatSync: unknown }).fstatSync = real.fstat; }
    assert.ok(grown, "the transcript grew while the watch started");
    assert.deepEqual(told(tail.poll(), wordsById(all)), ["retracted: prompt two", "prompt: prompt two, edited", "agent: answer two", "turn_done"]);
  });

  test("the history a watch starts with shows only the prompt that stayed, and tells the one put back as taken back", () => {
    const all = lines("esc-before-output-first-prompt.jsonl");
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, all.map((l) => `${l}\n`).join(""));
    // (the prompt put back is not in the history, but it is told as taken back: a chat that showed it in an earlier watch takes it away)
    assert.deepEqual(told(new TranscriptTail(() => file).backlog(), wordsById(all)), ["retracted: prompt one", "prompt: prompt one, edited", "agent: answer", "turn_done"]);
  });
});

describe("what is never taken back", () => {
  test("Esc after part of the answer came back: Claude Code keeps the prompt on the screen, so the chat keeps it and the one after it", () => {
    const all = lines("esc-after-output.jsonl");
    const whole = [
      "prompt: prompt one", "agent: answer one, cut short", "turn_interrupted", "prompt: prompt two", "agent: answer two", "turn_done",
    ];
    assert.deepEqual(looks(all, [all.length]), [whole]);
    // (told as the lines come, the same: nothing is taken back at any look)
    const second = promptAt(all, "prompt two");
    assert.deepEqual(looks(all, [second - 2, all.length]).flat(), whole);
  });

  test("Esc with a prompt queued behind the running one: the interrupted prompt had a note written under it, and both stay", () => {
    const all = lines("esc-with-queued-prompt.jsonl");
    assert.deepEqual(looks(all, [all.length]), [[
      "prompt: prompt one", "queued", "turn_interrupted", "prompt: prompt two", "agent: answer two", "turn_done",
    ]]);
  });

  test("the terminal's own rewind over an answered turn: the prompt the agent answered stays, though the new one has its parent", () => {
    const all = lines("rewind-over-answered-turn.jsonl");
    const whole = [
      "prompt: prompt one", "agent: answer one", "turn_done", "prompt: prompt two", "agent: answer two", "turn_done",
      "prompt: prompt two, sent again", "agent: answer two", "turn_done",
    ];
    assert.deepEqual(looks(all, [all.length]), [whole]);
    assert.deepEqual(looks(all, [promptAt(all, "prompt two, sent again") - 2, all.length]).flat(), whole);
  });

  test("ordinary turns are told as they were", () => {
    const all = lines("normal-turns.jsonl");
    const whole = ["prompt: prompt one", "agent: answer one", "turn_done", "prompt: prompt two", "agent: answer two", "turn_done"];
    assert.deepEqual(looks(all, [all.length]), [whole]);
    assert.deepEqual(looks(all, [promptAt(all, "prompt two") - 2, all.length]).flat(), whole);
  });

  test("a prompt of a conversation whose lines carry no ids (an older Claude Code) is shown as before", () => {
    const user = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
    const file = path.join(tmpdir("cc-rewind-"), "t.jsonl");
    fs.writeFileSync(file, `${user("first")}\n${user("second")}\n`);
    const got = new TranscriptTail(() => file).backlog().map((u) => u.type);
    assert.deepEqual(got, ["user_message_chunk", "user_message_chunk"]);
  });
});

describe("the id a prompt is shown with", () => {
  test("a person's prompt carries its entry's id as messageId; a line with no id carries none", () => {
    const [shown] = transcriptUpdates(JSON.stringify({ type: "user", uuid: "11111111-1111-4111-8111-111111111111", parentUuid: null, promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: "hello" } }));
    assert.deepEqual(shown?.update, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" }, messageId: "11111111-1111-4111-8111-111111111111" });
    const [bare] = transcriptUpdates(JSON.stringify({ type: "user", message: { role: "user", content: "hello" } }));
    assert.equal("messageId" in (bare?.update ?? {}), false);
  });
});

describe("PromptRewinds", () => {
  const prompt = (uuid: string, parent: string | null): RewindEntry => ({ uuid, parent, kind: "prompt" });
  const attach = (uuid: string, parent: string | null): RewindEntry => ({ uuid, parent, kind: "attachment" });
  const other = (uuid: string, parent: string | null): RewindEntry => ({ uuid, parent, kind: "other" });

  test("a prompt with the parent of one nothing came of takes that one back, and only that one", () => {
    const r = new PromptRewinds();
    assert.deepEqual(r.see(prompt("a", "p")), []);
    assert.deepEqual(r.see(prompt("b", "p")), ["a"]);
    assert.deepEqual(r.see(prompt("c", "elsewhere")), [], "another parent: another branch");
    assert.deepEqual(r.see(prompt("d", "p")), ["b"], "the one taken back is forgotten; the one that took it is next");
  });

  test("the first prompts of a conversation (no parent) are siblings too", () => {
    const r = new PromptRewinds();
    assert.deepEqual(r.see(prompt("a", null)), []);
    assert.deepEqual(r.see(attach("a1", "a")), []);
    assert.deepEqual(r.see(attach("a2", "a1")), []);
    assert.deepEqual(r.see(prompt("b", null)), ["a"]);
  });

  test("anything under a prompt but attachments means it was gone on with, and it is never taken back", () => {
    const r = new PromptRewinds();
    r.see(prompt("a", "p"));
    r.see(attach("a1", "a"));
    r.see(other("answer", "a1"));
    assert.deepEqual(r.see(prompt("b", "p")), [], "answered");
    const direct = new PromptRewinds();
    direct.see(prompt("a", "p"));
    direct.see(other("note", "a"));
    assert.deepEqual(direct.see(prompt("b", "p")), [], "a note straight under it");
  });

  test("a prompt that follows the attachments of one nothing came of takes it back: Claude Code kept the context it attached and goes on from the last", () => {
    const r = new PromptRewinds();
    r.see(prompt("a", null));
    r.see(attach("a1", "a"));
    r.see(attach("a2", "a1"));
    assert.deepEqual(r.see(prompt("b", "a2")), ["a"]);
    r.see(attach("b1", "b"));
    assert.deepEqual(r.see(prompt("c", "b1")), ["b"], "and again, from the last attachment of the one that took its place");
    assert.deepEqual(r.see(prompt("d", "b1")), ["c"], "a sibling of one that follows attachments takes it back too");
  });

  test("a prompt written right under one nothing came of is the conversation going on, and neither is taken back", () => {
    const r = new PromptRewinds();
    r.see(prompt("a", "p"));
    assert.deepEqual(r.see(prompt("next", "a")), []);
    assert.deepEqual(r.see(prompt("b", "p")), [], "a has the next prompt under it: it is not taken back");
  });

  test("a prompt that follows the attachments of one that was answered takes nothing back", () => {
    const r = new PromptRewinds();
    r.see(prompt("a", "p"));
    r.see(attach("a1", "a"));
    r.see(other("answer", "a1"));
    assert.deepEqual(r.see(prompt("b", "a1")), []);
  });

  test("it remembers few prompts and attachments: a long conversation of unanswered prompts does not grow it without end", () => {
    const r = new PromptRewinds();
    for (let i = 0; i < 1000; i++) {
      r.see(prompt(`p${i}`, `parent${i}`));
      r.see(attach(`a${i}`, `p${i}`));
    }
    assert.deepEqual(r.see(prompt("late", "parent0")), [], "the oldest was let go");
    assert.deepEqual(r.see(prompt("late2", "parent999")), ["p999"]);
  });

  test("reset forgets what was seen", () => {
    const r = new PromptRewinds();
    r.see(prompt("a", "p"));
    r.reset();
    assert.deepEqual(r.see(prompt("b", "p")), []);
  });
});
