// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Answering the permission prompt that is on a terminal's screen when its card is answered on the phone.
 *
 * A card answered from the phone is given to the waiting hook (approvals.ts), and Claude Code takes the hook's decision and closes its
 * own dialog. When the dialog is still on the screen after that (a hard prompt that bypass mode keeps, for one), the person
 * who answered on the phone is left with a prompt on a terminal nobody looks at. This module reads the pane and, only when the screen
 * shows the permission prompt for exactly the request that was answered, presses the one key of the option the person chose, then
 * reads the screen again to see that the prompt went.
 *
 * Nothing is typed unless every one of these holds, and a doubt on any of them means no key at all (the card then says the prompt is to
 * be answered in the terminal):
 *  - the tool is `Bash` (the one prompt whose screen is recorded and matched here), the answer is *allow once* or *deny*;
 *  - the process is in a tmux pane that this user's tmux server proves runs it (terminal-input.ts `findPane`);
 *  - the prompt on the screen is a permission prompt for a Bash command: its title (`Bash command`, with `· from the <type> agent` for
 *    a subagent's, and not for the main conversation's), the command it shows (all of it, whitespace aside) and nothing else of the
 *    request's own are the pending request's, and no other Bash request that may have its prompt in that pane (pending, still opening,
 *    answered a moment ago, or dropped - timed out, its hook gone, its session closed, or answered here with its prompt left on the screen -
 *    with no sign that its prompt is gone, of whatever
 *    conversation: after `/clear` or `/resume` another session shows its prompts in the same pane, and a request whose pane is not known
 *    may be in any pane) shows the same;
 *  - the option to press is found by its words on the screen (exactly `Yes` for allow once, the one that starts with `No` for deny),
 *    and is pressed by its number, as a single key;
 *  - no text is being written on the dialog (words added to an answer with Tab to amend, or the highlight on the `don't ask again`
 *    rule, which is a text field), and the pane is not in a tmux mode (copy mode), which
 *    would take the key; the mode is read with the last look at the screen, and checked by tmux again in the one command that sends
 *    the key, which then sends nothing;
 *  - the prompt is on the screen the moment the card is answered, and still on two reads a moment apart right before the key, no newer
 *    request was asked since by anything that may run in that pane (a command that comes again right after it was approved is a new
 *    request, which nobody has answered), and the conversation of the request is still the last to have asked in that pane (another
 *    session under the same terminal, after `/clear` or `/resume`, is not this request's screen).
 * After the key the screen is read again: the prompt gone is `answered`; still there is `still_showing` (never pressed again).
 *
 * A request released to the terminal (approvals.ts: a subagent's, whose dialog Claude Code draws only once its hook has exited) has no
 * hook to give the decision to, so this key is the only way its card's answer is applied. Its prompt may not be there yet (queued
 * behind another's, another view open) or may stand above an input box that holds unsent text, where a digit goes into the box, or
 * be covered by a menu that text opened (`@`, `/`), be scrolled by copy mode, have text being written on it, or not be read whole
 * for a while (a window made small). So the pane is looked at again, about every 2 s and every 5 s after half a minute, until its
 * prompt is the one shown and can be answered, the request ends, or its card's time is up; the person is told once when it has
 * waited 10 s. A newer request in the pane does not hold it back when its prompt can be told apart by its command and agent; one
 * that cannot (`ambiguous`, on two reads) means no key, and is the one doubt that ends the wait.
 *
 * It never types anything but that one digit, never into a pane it did not prove, never twice for one request.
 *
 * Known limit: the requests that may still have a prompt on a screen are remembered in the connector's memory (approvals.ts), so a
 * connector restart forgets them.
 */
import { randomUUID } from "node:crypto";
import { aboveBoxFooter, dialogOnScreen, idleScreen, normalScreen, type PaneRef, type TmuxRunner } from "./terminal-input.js";
import { errMessage } from "./util.js";

const SGR_RE = /\x1b\[[0-9;:]*m/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** What the person chose on the card, as far as a screen can carry it: allow this once, or deny. */
export type ScreenAnswer = "allow" | "deny";

/** The pending request a prompt is matched against. */
export interface PromptRequest {
  tool: string;
  /** The request's input, as the hook was handed it. */
  input: Record<string, unknown>;
  /** Claude Code's name for the subagent that asked (`general-purpose`), null when the main conversation asked or none was named. */
  agentType: string | null;
  /** Whether a subagent asked (its dialog says so in its title). */
  sub: boolean;
}

/** A permission prompt as Claude Code draws it, read from a screen. */
export interface ParsedPrompt {
  /** The line above the command: `Bash command`, with ` · from the general-purpose agent` for a subagent's. */
  title: string;
  /** What the prompt shows of the request between its title and its question, as text (rules and reasons left out). */
  body: string[];
  options: Array<{ n: number; label: string }>;
  /** The number of the option the highlight (`❯`) is on; none above an input box. */
  highlighted?: number;
  /** Drawn above an input box that holds unsent text: it cannot be answered until the box is sent or cleared. */
  blocked?: true;
  /** Text is being written on the dialog itself (Tab to amend, or the highlight on a rule that can be edited): a digit would go into it. */
  amending?: true;
  /** Its place among the dialogs that wait, as the title's row says it (`1 of 2`): the one shown, and how many. */
  queue?: { at: number; of: number };
}

const QUESTION_RE = /^\s*Do you want to (?:proceed|make this edit|create)\b.*\?\s*$|^\s*Would you like to proceed\??\s*$/;
// (what stands before the number, the number, what stands before the label, the label)
const OPTION_RE = /^(\s*(?:[❯>]\s*)?)(\d{1,2})(\.\s+)(\S.*?)\s*$/;
// (from 2.1.354 the title's row may carry a hint and the place in the queue at its right: `ctrl+x r to report unwanted prompt · 1 of 2`,
// cut short on a narrow terminal)
const TITLE_RE = /^\s*(Bash command)(?: · from the (\S.*?) agent)?(?:\s{2,}\S.*?)?\s*$/;
const DASHED_RE = /^\s*╌{4,}\s*$/;
const RULE_RE = /^\s*─{8,}(?: +\S.*? +─+)?\s*$/;
// (`Esc to cancel · Tab to amend` up to 2.1.325, `tab to amend · esc to cancel` from 2.1.354)
const FOOTER_RE = /esc to cancel/i;
/** The place in the queue at the right of the title's row. */
const QUEUE_RE = /(?:\s{2}|· )(\d{1,3}) of (\d{1,3})$/;

const plainLines = (screen: string): string[] => screen.replace(OSC_RE, "").replace(SGR_RE, "").split("\n").map((l) => l.replace(/\s+$/, ""));

/**
 * The permission prompt at the bottom of a screen, or null when the screen shows none that has this shape: a title line, the request,
 * a question, numbered options and the `esc to cancel` footer, in that order, the footer among the screen's last lines. Also the one
 * drawn above an input box that holds unsent text (`blocked`), whose footer says to send or clear the box first.
 */
export function parsePrompt(screen: string): ParsedPrompt | null {
  const lines = plainLines(screen);
  const above = aboveBoxFooter(screen);
  if (above >= 0) {
    const p = promptAt(lines, above);
    return p ? { ...p, blocked: true } : null;
  }
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === "") last--;
  // The footer is the screen's last text line.
  for (let i = last; i >= 0 && i >= last - 3; i--) {
    if (!FOOTER_RE.test(lines[i]!)) continue;
    const p = promptAt(lines, i);
    return p && amending(p, lines, i) ? { ...p, amending: true } : p;
  }
  return null;
}

/**
 * Whether words are being added to an answer (Tab on an option; measured on 2.1.354): the option then reads `Yes, ...` or `No, ...`
 * (a placeholder until words are typed), words left there keep that label, and no plain `Yes` or `No` stands beside it. The rows
 * decide. Only where they cannot (no plain word and no such row, as beside an older Claude Code's own `No, and tell ... (esc)`)
 * does the footer: it offers `tab to amend` unless words are being written. The footer alone says nothing, as it also leaves that
 * out while the highlight is on an option other than Yes and No.
 *
 * A digit answers with the highlight on `No` or on `switch to auto mode`, but not on `Yes, and don't ask again for: ...`: that
 * option's rule is a text field, and the digit goes into the rule (both measured on 2.1.354).
 */
function amending(p: ParsedPrompt, lines: string[], footer: number): boolean {
  if (p.options.some((o) => o.n === p.highlighted && /don[’']t ask again/i.test(o.label))) return true;
  // (`Yes, and don't ask again ...` stands beside a plain `Yes`)
  const side = (word: string) => p.options.some((o) => o.label === word) ? "plain"
    : p.options.some((o) => o.label.startsWith(`${word}, `) && !/\(esc\)$/.test(o.label)) ? "words" : "unknown";
  const sides = [side("Yes"), side("No")];
  if (sides.includes("words")) return true;
  if (sides.every((x) => x === "plain")) return false;
  let from = footer;
  while (from > 0 && !OPTION_RE.test(lines[from]!)) from--;
  return !/tab to amend/i.test(lines.slice(from + 1).join(" "));
}

/**
 * The options of a prompt, from the rows between its question and its footer; null when they are anything but options numbered from 1
 * without a gap. A pane too narrow for an option has it go on in rows indented as far as its label or further, which belong to it
 * (measured on 2.1.354 at 60 and 72 columns). An option's own row has its number in the first one's column, so a continuation that
 * reads like one (`2. No` in a long rule, or in words typed there) is not taken for an option.
 */
function optionsOf(rows: string[]): Pick<ParsedPrompt, "options" | "highlighted"> | null {
  const options: ParsedPrompt["options"] = [];
  let highlighted: number | undefined;
  let column = -1;
  let indent = 0;
  for (const row of rows) {
    const m = OPTION_RE.exec(row);
    if (m && (column < 0 || m[1]!.length === column)) {
      if (Number(m[2]) !== options.length + 1) return null;
      column = m[1]!.length;
      indent = column + m[2]!.length + m[3]!.length;
      options.push({ n: Number(m[2]), label: m[4]! });
      if (m[1]!.trim() !== "") highlighted = options.length;
    } else {
      const last = options.at(-1);
      if (!last || row.trim() === "" || row.length - row.trimStart().length < indent) return null;
      last.label += ` ${row.trim()}`;
    }
  }
  return options.length >= 2 ? { options, ...(highlighted ? { highlighted } : {}) } : null;
}

/** The prompt whose footer is line `footer`. */
function promptAt(lines: string[], footer: number): ParsedPrompt | null {
  let end = footer;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  // The question above the options: indented less than any row of an option, so that words in one are not taken for it.
  let question = end - 1;
  while (question >= 0 && !(QUESTION_RE.test(lines[question]!) && /^\s{0,2}\S/.test(lines[question]!))) question--;
  if (question < 0) return null;
  let first = question + 1;
  while (first < end && lines[first]!.trim() === "") first++;
  const chosen = optionsOf(lines.slice(first, end));
  if (!chosen) return null;
  // The title: the nearest line above that names the tool (a prompt's own first line), the request between it and the question.
  let t = question - 1;
  while (t >= 0 && !TITLE_RE.test(lines[t]!) && !RULE_RE.test(lines[t]!)) t--;
  if (t < 0 || !TITLE_RE.test(lines[t]!)) return null;
  const title = lines[t]!.trim();
  const place = QUEUE_RE.exec(title);
  return { title, body: bodyOf(lines.slice(t + 1, question)), ...chosen, ...(place ? { queue: { at: Number(place[1]), of: Number(place[2]) } } : {}) };
}

/**
 * The request's own lines of what stands between a prompt's title and its question. The command is between the first and the last
 * dashed rule, where a command of several rows (several lines, or one the pane is too narrow for) has each of them after a box
 * character. Outside the rules that character marks a reason Claude Code gives for asking (`│ Dangerous rm operation ...`), and `⚠` a
 * notice of its own (`⚠ Claude Code will automatically block this request in 1:59`): neither is the request. Below the last rule stand
 * only such reasons and notices, some with no mark at all (`This shell -c script runs rm and could not be checked`, measured on
 * 2.1.355), so nothing there is the request's; the request's description stands above the first one.
 */
function bodyOf(between: string[]): string[] {
  const rules = between.flatMap((l, k) => (DASHED_RE.test(l) ? [k] : []));
  const first = rules[0] ?? between.length;
  const last = rules.at(-1) ?? -1;
  return between.flatMap((l, k) => {
    if (l.trim() === "" || DASHED_RE.test(l)) return [];
    if (k > first && k < last) return [l.replace(/^\s*│ ?/, "")];
    if (first < last && k > last) return [];
    return /^\s*(?:[│⚠]|Tip:)/i.test(l) ? [] : [l];
  });
}

/** What a `Bash` prompt says where the request gave no description. */
const NO_DESCRIPTION = "Run shell command";

const stripWs = (s: string): string => s.replace(/\s+/g, "");

/**
 * Whether `p` is the prompt for `req`; why not otherwise, and whether it is nevertheless this request's own prompt (it shows its
 * command) that cannot be told for sure: a doubt worth saying, unlike another command's prompt. Only a Bash command is matched.
 *
 * `named`: the title names the subagent by something else than its type. A subagent that was given a name has that one in the title,
 * while its hooks carry only the type (measured on 2.1.355), so the name is not proof of another's prompt, nor of this one's.
 */
export function promptIs(p: ParsedPrompt, req: PromptRequest): { ok: true; named?: true } | { ok: false; why: string; ours: boolean } {
  if (req.tool !== "Bash") return { ok: false, why: "tool_not_supported", ours: false };
  const command = typeof req.input.command === "string" ? req.input.command : "";
  if (command.trim() === "") return { ok: false, why: "no_command", ours: false };
  const t = TITLE_RE.exec(p.title);
  if (!t) return { ok: false, why: "title", ours: false };
  // What the prompt shows is the command (all of it, line breaks and indentation aside) and, at most, the request's own description.
  const shown = stripWs(p.body.join(""));
  const cmd = stripWs(command);
  const at = shown.indexOf(cmd);
  // (a command the prompt shows cut short, or changed at its end, is still this request's prompt: it starts as this command does)
  if (at < 0) return { ok: false, why: "command", ours: shown.includes(cmd.slice(0, Math.min(cmd.length, 24))) };
  const from = t[2] ?? null;
  const named = req.sub && from !== null && req.agentType !== null && from !== req.agentType;
  if (req.sub) {
    if (from === null) return { ok: false, why: "agent", ours: true };
  } else if (from !== null) {
    return { ok: false, why: "agent", ours: true };
  }
  const rest = shown.slice(0, at) + shown.slice(at + cmd.length);
  // (a request with no description is shown with Claude Code's own words for one, measured on 2.1.354)
  const described = typeof req.input.description === "string" ? stripWs(req.input.description) : "";
  const description = described || stripWs(NO_DESCRIPTION);
  if (rest !== "" && rest !== description) return { ok: false, why: "other_text", ours: true };
  return named ? { ok: true, named } : { ok: true };
}

/** Whether `p` is the prompt for `req` and not rather that of one of `others`, whose type the title names. */
export function promptOf(p: ParsedPrompt, req: PromptRequest, others: PromptRequest[]): boolean {
  const mine = promptIs(p, req);
  return mine.ok && !(mine.named && others.some((o) => isTyped(p, o)));
}

/** Whether `p` is the prompt for `req`, its title naming the agent as the request does. */
function isTyped(p: ParsedPrompt, req: PromptRequest): boolean {
  const r = promptIs(p, req);
  return r.ok && !r.named;
}

/** The option that answers: exactly `Yes` for allow once, the one option that starts with `No` for deny; null when the screen has no such. */
export function optionFor(p: ParsedPrompt, answer: ScreenAnswer): { n: number; label: string } | null {
  const hits = p.options.filter((o) => (answer === "allow" ? o.label === "Yes" : /^No\b/.test(o.label)));
  return hits.length === 1 && hits[0]!.n >= 1 && hits[0]!.n <= 9 ? hits[0]! : null;
}

export type ScreenRead =
  /** No permission prompt (nor any other dialog) on the screen. */
  | { kind: "none" }
  /** This request's prompt, above an input box that holds unsent text: no key answers it now. */
  | { kind: "blocked" }
  /** A prompt for this request, and the key that answers. */
  | { kind: "match"; n: number; label: string }
  /** The prompt of another pending request of this pane. */
  | { kind: "other" }
  /** A dialog that shows another command or is not a Bash prompt: not this request's, and nothing to say about it. */
  | { kind: "unrelated" }
  /** This request's own prompt (or a dialog that cannot be told apart from it) that cannot be answered for sure. */
  | { kind: "unsure"; why: string };

/** What a screen shows, against this request and the other pending requests of the same pane. */
export function readScreen(screen: string, req: PromptRequest, answer: ScreenAnswer, others: PromptRequest[] = []): ScreenRead {
  const prompt = parsePrompt(screen);
  if (!prompt) {
    if (!dialogOnScreen(screen)) return { kind: "none" };
    // A dialog this module does not know the shape of: nothing is pressed, and it is said when it shows this request's command (at the
    // bottom of the screen, where a dialog is drawn), because then it is most likely this request's own prompt, left there.
    const command = req.tool === "Bash" && typeof req.input.command === "string" ? stripWs(req.input.command) : "";
    const bottom = stripWs(plainLines(screen).filter((l) => l.trim() !== "").slice(-20).join(""));
    return command !== "" && bottom.includes(command.slice(0, Math.min(command.length, 24))) ? { kind: "unsure", why: "unrecognised_prompt" } : { kind: "unrelated" };
  }
  const mine = promptIs(prompt, req);
  if (!mine.ok) {
    // Another pending request's prompt is that request's to answer, not a doubt about this one.
    if (others.some((o) => promptIs(prompt, o).ok)) return { kind: "other" };
    return mine.ours ? { kind: "unsure", why: mine.why } : { kind: "unrelated" };
  }
  // (the same command from two subagents, and the title names the other's type)
  if (mine.named && others.some((o) => isTyped(prompt, o))) return { kind: "other" };
  if (prompt.blocked) return { kind: "blocked" };
  // The same prompt for two pending requests (the same command from the same agent twice): which one is on the screen is not known.
  if (others.some((o) => (mine.named ? promptIs(prompt, o).ok : isTyped(prompt, o)))) return { kind: "unsure", why: "ambiguous" };
  if (prompt.amending) return { kind: "unsure", why: "amending" };
  const option = optionFor(prompt, answer);
  return option ? { kind: "match", n: option.n, label: option.label } : { kind: "unsure", why: "option" };
}

/**
 * What became of one answer. `answered`, `still_showing`, `unsure`, `send_failed` and `not_applied` (a released request's time ran out
 * before its prompt could be answered; approvals.ts says it too of one that ended after its wait was said) are said to the person; the others are not news (`ended`: a released request ended meanwhile).
 */
export type AnswerResult =
  | { result: "answered"; label: string }
  | { result: "still_showing"; label: string }
  | { result: "unsure"; why: string }
  | { result: "send_failed" }
  | { result: "not_applied" }
  | { result: "ended" }
  | { result: "cleared" }
  | { result: "other_request" }
  | { result: "unrelated" }
  | { result: "changed" }
  | { result: "unreadable" }
  | { result: "off"; why: string };

export interface AnswerTiming {
  /** After the hook was given the decision: how long Claude Code gets to close its dialog by itself before the screen is read. */
  settleMs: number;
  /** Between the two reads that must show the same prompt right before the key. */
  stableMs: number;
  /** After the key, before the screen is read to see that the prompt went. */
  afterMs: number;
}

export const ANSWER_TIMING: AnswerTiming = { settleMs: 800, stableMs: 150, afterMs: 700 };

/** How a released request's answer waits for its prompt. */
export interface WaitTiming {
  /** Between two looks, and once {@link slowAfterMs} has passed. */
  pollMs: number;
  slowPollMs: number;
  slowAfterMs: number;
  /** The person is told once that the answer waits, when it has for this long. */
  sayAfterMs: number;
  /** A prompt seen before is gone once the normal screen has shown for this long, over two reads. */
  goneMs: number;
  /**
   * One that waited behind another dialog and was never seen itself is not coming any more once the normal screen has shown for this
   * long: it is drawn as soon as the one before it goes. (Not so for one with no dialog before it: Claude Code keeps every dialog back
   * while a `!` command runs in the foreground, under an empty input box; measured on 2.1.355.)
   */
  neverMs: number;
}

export const WAIT_TIMING: WaitTiming = { pollMs: 2_000, slowPollMs: 5_000, slowAfterMs: 30_000, sayAfterMs: 10_000, goneMs: 1_000, neverMs: 8_000 };

/** A request released to the terminal (approvals.ts): its hook is gone, and its prompt is drawn there, or waits behind another. */
export interface ReleasedWait {
  /** Why there is nothing to wait for any more: the request ended by an event, or its card's time is up; null while there is. */
  over(): "ended" | "expired" | null;
  /** Whether its prompt was already seen on the screen, and whether another's was while it waited. */
  seen: boolean;
  behind: boolean;
  /** Said once, when the answer has waited {@link WaitTiming.sayAfterMs}. */
  waiting(why: "input_not_empty" | "not_on_screen"): void;
}

export interface AnswerJob {
  /** The pending request's id and the card's action id: what the audit names. */
  requestId: string;
  actionId: string;
  req: PromptRequest;
  answer: ScreenAnswer;
  /**
   * The other Bash requests that may have their prompt on that pane (whatever conversation they belong to: after `/clear` or `/resume` a
   * different session shows its prompts in the same pane), as they are when the screen is read.
   */
  others: (pane: PaneRef) => PromptRequest[];
  /**
   * Whether the screen of that pane may show a prompt that is not this request's: a newer request was asked since the card was answered
   * by anything that may run in that pane, or another conversation is the latest to have asked there.
   */
  changed: (pane: PaneRef) => boolean;
  /** The pane of the process that asked, looked up when it asked (the hook was alive then). */
  pane: Promise<{ ok: true; pane: PaneRef; tmux: TmuxRunner } | { ok: false; why: string }>;
  /** A released request: the answer waits for its prompt instead of pressing only what is on the screen now. */
  wait?: ReleasedWait;
}

export interface ScreenAnswererDeps {
  audit(event: string, detail: Record<string, unknown>): void;
  timing?: AnswerTiming;
  waitTiming?: WaitTiming;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** What a waiting answer has seen so far. */
interface Waited {
  seen: boolean;
  /** Whether another dialog was seen while this one waited. */
  behind: boolean;
  /** Since when the normal screen has shown, without a break. */
  normalSince: number | null;
  /** Whether the last read could not tell this request's prompt from another's: final once a second read cannot either. */
  ambiguous: boolean;
  /** Whether the last read showed text being held: in the input box under a question, or on the question itself. */
  blocked: boolean;
}

/** What tmux prints instead of sending the key to a pane that is in one of its modes. */
const NOT_SENT = "claw-key-not-sent";

/** The doubts that are about this request's own prompt: it was seen, though it cannot be answered now. */
const OWN_DOUBTS: readonly string[] = ["other_text", "option", "unrecognised_prompt", "ambiguous", "amending"];

/** Reads a pane and presses the one key, one answer at a time per pane. */
export class ScreenAnswerer {
  private readonly timing: AnswerTiming;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly waitTiming: WaitTiming;
  private readonly now: () => number;
  /** (a waiting answer's pause never keeps the process alive) */
  private readonly pause: (ms: number) => Promise<void>;
  /** One answer at a time on a pane: two cards answered together are answered one after the other, each against its own screen. */
  private readonly lanes = new Map<string, Promise<void>>();

  constructor(private readonly d: ScreenAnswererDeps) {
    this.timing = d.timing ?? ANSWER_TIMING;
    this.sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.pause = d.sleep ?? ((ms) => new Promise<void>((r) => { setTimeout(r, ms).unref(); }));
    this.waitTiming = d.waitTiming ?? WAIT_TIMING;
    this.now = d.now ?? (() => performance.now());
  }

  async answer(job: AnswerJob): Promise<AnswerResult> {
    const found = await job.pane;
    if (!found.ok) return this.done(job, { result: "off", why: found.why });
    const key = `${found.pane.socket}\u0000${found.pane.pane}`;
    if (job.wait) return this.waitFor(job, job.wait, key, found.pane, found.tmux);
    return this.lane(key, () => this.run(job, found.pane, found.tmux));
  }

  /**
   * A released request's answer: look until its prompt is the one on the screen and can be answered, the request ends, or its card's
   * time is up. The pane's lane is held for one look at a time, so that the answer for the prompt shown now is never behind one that
   * waits for its turn.
   */
  private async waitFor(job: AnswerJob, wait: ReleasedWait, key: string, pane: PaneRef, tmux: TmuxRunner): Promise<AnswerResult> {
    const t = this.waitTiming;
    const start = this.now();
    const state: Waited = { seen: wait.seen, behind: wait.behind, normalSince: null, ambiguous: false, blocked: false };
    let told = false;
    for (;;) {
      const over = wait.over();
      if (over === "ended") return this.done(job, { result: "ended" });
      if (over === "expired") return this.done(job, { result: "not_applied" });
      const r = await this.lane(key, () => this.look(job, wait, state, pane, tmux));
      if (r) return this.done(job, r);
      const waited = this.now() - start;
      if (!told && waited >= t.sayAfterMs && !wait.over()) {
        told = true;
        wait.waiting(state.blocked ? "input_not_empty" : "not_on_screen");
      }
      await this.pause(waited < t.slowAfterMs ? t.pollMs : t.slowPollMs);
    }
  }

  /** One look for a released request's prompt: what became of the answer, or null to look again. */
  private async look(job: AnswerJob, wait: ReleasedWait, state: Waited, pane: PaneRef, tmux: TmuxRunner): Promise<AnswerResult | null> {
    const first = await this.screen(tmux, pane);
    if (first === null) return null;
    state.blocked = aboveBoxFooter(first) >= 0;
    if (normalScreen(first)) {
      // Text in the box may have a menu over a question that still waits: the question is gone only when the box is empty.
      if (!idleScreen(first)) {
        state.blocked = true;
        state.normalSince = null;
        return null;
      }
      // Seen before and gone now: it was answered at the terminal. Behind another that is gone, and not drawn: it ended before its turn
      // came (its subagent was stopped).
      if (!state.seen && !state.behind) return null;
      state.normalSince ??= this.now();
      return this.now() - state.normalSince >= (state.seen ? this.waitTiming.goneMs : this.waitTiming.neverMs) ? { result: "cleared" } : null;
    }
    state.normalSince = null;
    if (job.changed(pane)) return null;
    const seen = readScreen(first, job.req, job.answer, job.others(pane));
    const ambiguous = seen.kind === "unsure" && seen.why === "ambiguous";
    const again = ambiguous && state.ambiguous;
    state.ambiguous = ambiguous;
    if ((seen.kind === "other" || seen.kind === "unrelated") && parsePrompt(first)) state.behind = true;
    if (seen.kind === "unsure" && seen.why === "amending") state.blocked = true;
    if (seen.kind === "blocked" || seen.kind === "match" || (seen.kind === "unsure" && OWN_DOUBTS.includes(seen.why))) state.seen = true;
    if (again) return { result: "unsure", why: "ambiguous" };
    if (seen.kind !== "match") return null;
    await this.sleep(this.timing.stableMs);
    const second = await this.screenForKey(tmux, pane);
    // (in copy mode the key would be swallowed: waited out, as another view is)
    if (second === null || second.inMode || wait.over() || job.changed(pane)) return null;
    const now = readScreen(second.text, job.req, job.answer, job.others(pane));
    if (now.kind !== "match" || now.n !== seen.n) return null;
    const pressed = await this.press(job, pane, tmux, now);
    return pressed === "in_mode" ? null : pressed;
  }

  private async lane<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.lanes.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.lanes.set(key, tail);
    try { return await run; } finally { if (this.lanes.get(key) === tail) this.lanes.delete(key); }
  }

  private async screen(tmux: TmuxRunner, pane: PaneRef): Promise<string | null> {
    // (wrapped rows joined; with the attributes, which tell a dimmed suggestion in the input box from text)
    try { return await tmux.run(["capture-pane", "-p", "-e", "-J", "-t", pane.pane]); } catch { return null; }
  }

  /**
   * The last look before a key: the screen, and whether the pane is in a tmux mode (copy mode: a turn of the mouse wheel is
   * enough), where the key would go to tmux and not to the terminal. One tmux command, so nothing comes between the two.
   */
  private async screenForKey(tmux: TmuxRunner, pane: PaneRef): Promise<{ inMode: boolean; text: string } | null> {
    try {
      const out = await tmux.run(["display-message", "-p", "-t", pane.pane, "#{pane_in_mode}", ";", "capture-pane", "-p", "-e", "-J", "-t", pane.pane]);
      const nl = out.indexOf("\n");
      return nl < 0 ? null : { inMode: out.slice(0, nl).trim() !== "0", text: out.slice(nl + 1) };
    } catch {
      return null;
    }
  }

  private done(job: AnswerJob, r: AnswerResult): AnswerResult {
    this.d.audit("terminal_answer", { request: job.requestId, action_id: job.actionId, answer: job.answer, result: r.result, ...("why" in r ? { why: r.why } : {}) });
    return r;
  }

  private async run(job: AnswerJob, pane: PaneRef, tmux: TmuxRunner): Promise<AnswerResult> {
    // The prompt must be on the screen now, the moment the card was answered: one that is not (already closed, or not drawn yet) is not
    // this answer's to press, and one that comes later is another request's.
    const armed = await this.screen(tmux, pane);
    if (armed === null) return this.done(job, { result: "unreadable" });
    const now0 = readScreen(armed, job.req, job.answer, job.others(pane));
    if (now0.kind === "none") return this.done(job, { result: "cleared" });
    if (now0.kind === "other") return this.done(job, { result: "other_request" });
    if (now0.kind === "unrelated") return this.done(job, { result: "unrelated" });
    // Claude Code takes the hook's decision and closes its own dialog; only a dialog that is still there is looked at.
    await this.sleep(this.timing.settleMs);
    if (job.changed(pane)) return this.done(job, { result: "changed" });
    const first = await this.screen(tmux, pane);
    if (first === null) return this.done(job, { result: "unreadable" });
    const seen = readScreen(first, job.req, job.answer, job.others(pane));
    if (seen.kind === "none") return this.done(job, { result: "cleared" });
    if (seen.kind === "other") return this.done(job, { result: "other_request" });
    if (seen.kind === "unrelated") return this.done(job, { result: "unrelated" });
    if (seen.kind === "unsure") return this.done(job, { result: "unsure", why: seen.why });
    if (seen.kind === "blocked") return this.done(job, { result: "unsure", why: "input_not_empty" });
    // The same prompt, still, a moment later: right before the key.
    await this.sleep(this.timing.stableMs);
    if (job.changed(pane)) return this.done(job, { result: "changed" });
    const second = await this.screenForKey(tmux, pane);
    if (second === null) return this.done(job, { result: "unreadable" });
    const again = readScreen(second.text, job.req, job.answer, job.others(pane));
    if (again.kind === "none") return this.done(job, { result: "cleared" });
    if (again.kind === "other") return this.done(job, { result: "other_request" });
    if (again.kind === "unrelated") return this.done(job, { result: "unrelated" });
    if (again.kind !== "match" || again.n !== seen.n) return this.done(job, { result: "unsure", why: again.kind === "unsure" ? again.why : "changed" });
    if (second.inMode) return this.done(job, { result: "unsure", why: "copy_mode" });
    if (job.changed(pane)) return this.done(job, { result: "changed" });
    const pressed = await this.press(job, pane, tmux, again);
    return this.done(job, pressed === "in_mode" ? { result: "unsure", why: "copy_mode" } : pressed);
  }

  /** `in_mode`: the pane had entered a tmux mode since the last look, and nothing was sent. */
  private async press(job: AnswerJob, pane: PaneRef, tmux: TmuxRunner, again: { n: number; label: string }): Promise<AnswerResult | "in_mode"> {
    // The one key, a digit, as its own byte: the option's number. Audited before it is pressed, and once.
    const id = randomUUID();
    this.d.audit("terminal_answer_send", { request: job.requestId, action_id: job.actionId, answer: job.answer, option: again.label.slice(0, 40), key: String(again.n), pane: pane.pane, send: id });
    try {
      // tmux checks the mode and sends the key in one command, so that no copy mode can begin between the two. The command it runs
      // is made of the pane's id (PANE_RE, terminal-input.ts) and the digit's hex alone, never of anything read from the screen.
      const out = await tmux.run(["if-shell", "-F", "-t", pane.pane, "#{pane_in_mode}", `display-message -p ${NOT_SENT}`, `send-keys -t ${pane.pane} -H ${(0x30 + again.n).toString(16)}`]);
      if (out.includes(NOT_SENT)) {
        this.d.audit("terminal_answer_not_sent", { request: job.requestId, send: id, why: "copy_mode" });
        return "in_mode";
      }
    } catch (e) {
      this.d.audit("terminal_answer_send_failed", { request: job.requestId, send: id, error: errMessage(e).slice(0, 200) });
      return { result: "send_failed" };
    }
    await this.sleep(this.timing.afterMs);
    const after = await this.screen(tmux, pane);
    if (after === null) return { result: "unreadable" };
    const now = readScreen(after, job.req, job.answer, job.others(pane));
    // The prompt is gone when the screen shows no prompt of this request any more (another request's, or none, is not it).
    return now.kind === "match" || now.kind === "unsure" || now.kind === "blocked" ? { result: "still_showing", label: again.label } : { result: "answered", label: again.label };
  }
}
