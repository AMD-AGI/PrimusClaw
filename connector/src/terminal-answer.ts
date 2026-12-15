// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Answering the permission prompt that is on a terminal's screen when its card is answered on the phone.
 *
 * A card answered from the phone is given to the waiting hook (approvals.ts), and Claude Code takes the hook's decision and closes its
 * own dialog. When the dialog is still on the screen after that (a subagent's prompt, a hard prompt that bypass mode keeps), the person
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
 *  - the prompt is on the screen the moment the card is answered, and still on two reads a moment apart right before the key, no newer
 *    request was asked since by anything that may run in that pane (a command that comes again right after it was approved is a new
 *    request, which nobody has answered), and the conversation of the request is still the last to have asked in that pane (another
 *    session under the same terminal, after `/clear` or `/resume`, is not this request's screen).
 * After the key the screen is read again: the prompt gone is `answered`; still there is `still_showing` (never pressed again).
 *
 * It never types anything but that one digit, never into a pane it did not prove, never twice for one request.
 *
 * Known limit: the requests that may still have a prompt on a screen are remembered in the connector's memory (approvals.ts), so a
 * connector restart forgets them.
 */
import { randomUUID } from "node:crypto";
import { dialogOnScreen, type PaneRef, type TmuxRunner } from "./terminal-input.js";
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
}

const QUESTION_RE = /^\s*Do you want to (?:proceed|make this edit|create)\b.*\?\s*$|^\s*Would you like to proceed\??\s*$/;
const OPTION_RE = /^\s*(?:[❯>]\s*)?(\d{1,2})\.\s+(\S.*?)\s*$/;
const TITLE_RE = /^\s*(Bash command)(?: · from the (\S.*?) agent)?\s*$/;
const DASHED_RE = /^\s*╌{4,}\s*$/;
const RULE_RE = /^\s*─{8,}(?: +\S.*? +─+)?\s*$/;
const FOOTER_RE = /Esc to cancel/;

const plainLines = (screen: string): string[] => screen.replace(OSC_RE, "").replace(SGR_RE, "").split("\n").map((l) => l.replace(/\s+$/, ""));

/**
 * The permission prompt at the bottom of a screen, or null when the screen shows none that has this shape: a title line, the request,
 * a question, numbered options and the `Esc to cancel` footer, in that order, the footer among the screen's last lines.
 */
export function parsePrompt(screen: string): ParsedPrompt | null {
  const lines = plainLines(screen);
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === "") last--;
  // The footer is the screen's last text line.
  let footer = -1;
  for (let i = last; i >= 0 && i >= last - 3; i--) if (FOOTER_RE.test(lines[i]!)) { footer = i; break; }
  if (footer < 0) return null;
  // The options just above it, then the question just above them.
  let i = footer - 1;
  while (i >= 0 && lines[i]!.trim() === "") i--;
  const options: ParsedPrompt["options"] = [];
  while (i >= 0) {
    const m = OPTION_RE.exec(lines[i]!);
    if (!m) break;
    options.unshift({ n: Number(m[1]), label: m[2]! });
    i--;
  }
  if (options.length < 2 || options.some((o, k) => o.n !== k + 1)) return null;
  while (i >= 0 && lines[i]!.trim() === "") i--;
  if (i < 0 || !QUESTION_RE.test(lines[i]!)) return null;
  const question = i;
  // The title: the nearest line above that names the tool (a prompt's own first line), the request between it and the question.
  let t = question - 1;
  while (t >= 0 && !TITLE_RE.test(lines[t]!) && !RULE_RE.test(lines[t]!)) t--;
  if (t < 0 || !TITLE_RE.test(lines[t]!)) return null;
  // (a reason Claude Code gives for asking is drawn after a box character: `│ Dangerous rm operation ...`; not the request)
  const body = lines.slice(t + 1, question).filter((l) => l.trim() !== "" && !/^\s*│/.test(l) && !DASHED_RE.test(l) && !/^\s*Tip:/i.test(l));
  return { title: lines[t]!.trim(), body, options };
}

const stripWs = (s: string): string => s.replace(/\s+/g, "");

/**
 * Whether `p` is the prompt for `req`; why not otherwise, and whether it is nevertheless this request's own prompt (it shows its
 * command) that cannot be told for sure: a doubt worth saying, unlike another command's prompt. Only a Bash command is matched.
 */
export function promptIs(p: ParsedPrompt, req: PromptRequest): { ok: true } | { ok: false; why: string; ours: boolean } {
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
  if (req.sub) {
    if (from === null || (req.agentType !== null && from !== req.agentType)) return { ok: false, why: "agent", ours: true };
  } else if (from !== null) {
    return { ok: false, why: "agent", ours: true };
  }
  const rest = shown.slice(0, at) + shown.slice(at + cmd.length);
  const description = typeof req.input.description === "string" ? stripWs(req.input.description) : "";
  if (rest !== "" && rest !== description) return { ok: false, why: "other_text", ours: true };
  return { ok: true };
}

/** The option that answers: exactly `Yes` for allow once, the one option that starts with `No` for deny; null when the screen has no such. */
export function optionFor(p: ParsedPrompt, answer: ScreenAnswer): { n: number; label: string } | null {
  const hits = p.options.filter((o) => (answer === "allow" ? o.label === "Yes" : /^No\b/.test(o.label)));
  return hits.length === 1 && hits[0]!.n >= 1 && hits[0]!.n <= 9 ? hits[0]! : null;
}

export type ScreenRead =
  /** No permission prompt (nor any other dialog) on the screen. */
  | { kind: "none" }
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
  // The same prompt for two pending requests (the same command from the same agent twice): which one is on the screen is not known.
  if (others.some((o) => promptIs(prompt, o).ok)) return { kind: "unsure", why: "ambiguous" };
  const option = optionFor(prompt, answer);
  return option ? { kind: "match", n: option.n, label: option.label } : { kind: "unsure", why: "option" };
}

/** What became of one answer. `answered`, `still_showing`, `unsure` and `send_failed` are said to the person; the others are not news. */
export type AnswerResult =
  | { result: "answered"; label: string }
  | { result: "still_showing"; label: string }
  | { result: "unsure"; why: string }
  | { result: "send_failed" }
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
}

export interface ScreenAnswererDeps {
  audit(event: string, detail: Record<string, unknown>): void;
  timing?: AnswerTiming;
  sleep?: (ms: number) => Promise<void>;
}

/** Reads a pane and presses the one key, one answer at a time per pane. */
export class ScreenAnswerer {
  private readonly timing: AnswerTiming;
  private readonly sleep: (ms: number) => Promise<void>;
  /** One answer at a time on a pane: two cards answered together are answered one after the other, each against its own screen. */
  private readonly lanes = new Map<string, Promise<void>>();

  constructor(private readonly d: ScreenAnswererDeps) {
    this.timing = d.timing ?? ANSWER_TIMING;
    this.sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  async answer(job: AnswerJob): Promise<AnswerResult> {
    const found = await job.pane;
    if (!found.ok) return this.done(job, { result: "off", why: found.why });
    return this.lane(`${found.pane.socket}\u0000${found.pane.pane}`, () => this.run(job, found.pane, found.tmux));
  }

  private async lane<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.lanes.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.lanes.set(key, tail);
    try { return await run; } finally { if (this.lanes.get(key) === tail) this.lanes.delete(key); }
  }

  private async screen(tmux: TmuxRunner, pane: PaneRef): Promise<string | null> {
    // (plain text, wrapped rows joined: no escape sequences to read through)
    try { return await tmux.run(["capture-pane", "-p", "-J", "-t", pane.pane]); } catch { return null; }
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
    // The same prompt, still, a moment later: right before the key.
    await this.sleep(this.timing.stableMs);
    if (job.changed(pane)) return this.done(job, { result: "changed" });
    const second = await this.screen(tmux, pane);
    if (second === null) return this.done(job, { result: "unreadable" });
    const again = readScreen(second, job.req, job.answer, job.others(pane));
    if (again.kind === "none") return this.done(job, { result: "cleared" });
    if (again.kind === "other") return this.done(job, { result: "other_request" });
    if (again.kind === "unrelated") return this.done(job, { result: "unrelated" });
    if (again.kind !== "match" || again.n !== seen.n) return this.done(job, { result: "unsure", why: again.kind === "unsure" ? again.why : "changed" });
    if (job.changed(pane)) return this.done(job, { result: "changed" });
    // The one key, a digit, as its own byte: the option's number. Audited before it is pressed, and once.
    const id = randomUUID();
    this.d.audit("terminal_answer_send", { request: job.requestId, action_id: job.actionId, answer: job.answer, option: again.label.slice(0, 40), key: String(again.n), pane: pane.pane, send: id });
    try {
      await tmux.run(["send-keys", "-t", pane.pane, "-H", (0x30 + again.n).toString(16)]);
    } catch (e) {
      this.d.audit("terminal_answer_send_failed", { request: job.requestId, send: id, error: errMessage(e).slice(0, 200) });
      return this.done(job, { result: "send_failed" });
    }
    await this.sleep(this.timing.afterMs);
    const after = await this.screen(tmux, pane);
    if (after === null) return this.done(job, { result: "unreadable" });
    const now = readScreen(after, job.req, job.answer, job.others(pane));
    // The prompt is gone when the screen shows no prompt of this request any more (another request's, or none, is not it).
    return this.done(job, now.kind === "match" || now.kind === "unsure" ? { result: "still_showing", label: again.label } : { result: "answered", label: again.label });
  }
}
