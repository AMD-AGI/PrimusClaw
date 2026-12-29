// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a chat shows while a remote agent works: its own text as it streams, its thoughts as dim italic lines, one line for the
 * plan, a line for a step that failed and one running line for the step running now (in words, `stepWords`: never a tool's bare
 * name). Bounded like Claw's own live view (the newest part that fits is kept). Credentials are masked at render time over the
 * whole text, so a secret split across two chunks is still caught.
 */
import type { RemoteStep, ToolUpdate } from "../remote/events.js";
import { splitErrorTail } from "../public-error/classify.js";
import { masked as redactText, neutral } from "../remote/inert.js";
import type { Lang } from "../locales/lang.js";
import { ACTIVE_STEPS_MAX, BLOCK_KEEP_CHARS, THOUGHT_MAX, TOOL_TITLE_MAX } from "../remote/limits.js";
import { cpLength, cpSlice, pyLstrip, pyStrip, squashSpaces } from "../text/py-text.js";
import { remoteText } from "../locales/remote.js";
import { stepKind, stepWords } from "../turn/step-labels.js";
import { inertAnswer } from "../remote/links/answer.js";

/** The live view of a turn shows at most this much below its header. */
export const LIVE_MAX_CHARS = 2500;
/** Blocks a live view keeps (a long turn does not grow it without bound). */
export const LIVE_KEEP_BLOCKS = 40;
/** The mark of the one line of the step that is running now. */
export const RUNNING_MARK = "⏳";
/** The steps-so-far line names at most this many kinds of step (the most used first); the others are counted as "+N". */
export const STEPS_LINE_TOOLS = 4;
/** Step ids remembered for counting (a turn of hours does not grow it without bound; an older step seen again is not counted again
 * only while it is remembered). */
const COUNTED_KEEP = 2000;

type BlockKind = "message" | "thought" | "failed" | "plan" | "note";
interface Block {
  readonly kind: BlockKind;
  text: string;
}

const STYLE_CHARS = /[*_`~]/g;

/** The newest paragraphs that fit `budget` characters, "..." when older ones were left out, and an unclosed code fence closed. */
export function boundedBody(paragraphs: readonly string[], budget: number): string {
  let body = "";
  let clipped = false;
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    const paragraph = paragraphs[i] ?? "";
    const joined = body ? `${paragraph}\n\n${body}` : paragraph;
    if (cpLength(joined) <= budget) {
      body = joined;
      continue;
    }
    clipped = true;
    if (!body) body = pyLstrip(cpSlice(paragraph, -budget));
    break;
  }
  if (clipped) body = `...\n\n${body}`;
  if (body.split("```").length % 2 === 0) body = clipped ? `\`\`\`\n${body}` : `${body}\n\`\`\``;
  return body;
}

/** Whether a step is something of the turn itself (its words, a step, a question, its start or end, what was typed at the
 * terminal): once one shows, the message no longer waits for the terminal. */
function showsTheTurn(step: RemoteStep): boolean {
  return (
    step.chunk !== null ||
    step.tool !== null ||
    (step.permission !== null && Object.keys(step.permission).length > 0) ||
    step.finished ||
    step.started ||
    Boolean(step.plan) ||
    step.typed !== null
  );
}

export class RemoteLiveView {
  /** The first line of every render: who is working. */
  readonly header: string;
  private readonly blocks: Block[] = [];
  /** Tool call id -> the words of the steps in flight, oldest first. */
  private readonly active = new Map<string, string>();
  /** How the step that ended last ended: what the floating status says until the next one begins ("" for none yet). */
  private past = "";
  /** The next text starts a new block (a tool ran since the last one). */
  private split = true;
  /** What a step does -> how many of the turn's did it, in the order they first ran. */
  private readonly perKind = new Map<string, number>();
  /** The step ids already counted. */
  private readonly counted = new Set<string>();
  /** Why the message waits, while it waits for a terminal on the machine (`terminal_input_queued`, said in the chat's language by
   * the runner): the floating status says it, not only "Thinking…", until anything of the turn shows. */
  private waiting = "";

  constructor(
    label: string,
    readonly lang: Lang = "en",
  ) {
    this.header = remoteText.in(lang).liveHeader({ label });
  }

  /** Fold one step in; true when what `render` returns changed. */
  apply(step: RemoteStep): boolean {
    const before = this.render();
    const waited = this.waiting;
    if (step.queued !== null) this.waiting = step.waitLine ?? step.note ?? "";
    else if (showsTheTurn(step)) this.waiting = "";
    if (step.chunk) this.addText(step.chunk.kind, step.chunk.text);
    else if (step.tool) {
      this.count(step.tool.id, step.tool.name ?? "");
      this.trackTool(step.tool);
    } else if (step.endsSeq !== null && !step.finished) {
      this.active.clear(); // (the turn in front is over, and with it what it ran: this one has run nothing yet)
      this.past = "";
      this.split = true;
    } else if (step.plan) this.setPlan(step.plan);
    else if (step.note) {
      this.blocks.push({ kind: "note", text: step.note });
      this.split = true;
    }
    this.blocks.splice(0, Math.max(0, this.blocks.length - LIVE_KEEP_BLOCKS));
    return this.render() !== before || this.waiting !== waited;
  }

  /** The few short lines of Teams' floating status while the agent works: why the message still waits for the terminal, where
   * its plan stands, and the step running now, or between two steps the one that ended last (never a line that says less than the
   * one before it: a phone shows only its start). Its words are streamed into the answer's bubble, not into the status. */
  statusLines(): string[] {
    const lines: string[] = this.waiting ? [this.waiting] : [];
    const plan = this.blocks.find((b) => b.kind === "plan")?.text ?? "";
    if (plan) lines.push(plan);
    const now = this.runningLine() ?? this.past;
    if (now) lines.push(now);
    // (the floating status is the agent's words too: its plan's line, a step's title)
    return lines.map(inertAnswer);
  }

  /** `So far: Running a command ×3, Reading a file ×2`: the turn's steps, by what they do (the most frequent first); null before
   * the first named one. For the progress message, which has room for it beside the step running now. */
  stepsLine(): string | null {
    if (this.perKind.size === 0) return null;
    const ranked = [...this.perKind.entries()].sort((a, b) => b[1] - a[1]); // (stable: a tie keeps the order they first ran)
    const shown = ranked.slice(0, STEPS_LINE_TOOLS).map(([kind, n]) => `${kind} ×${String(n)}`);
    const others = ranked.slice(STEPS_LINE_TOOLS).reduce((sum, [, n]) => sum + n, 0);
    if (others > 0) shown.push(`+${String(others)}`);
    return remoteText.in(this.lang).stepsSoFar({ steps: shown.join(this.lang === "zh" ? "、" : ", ") });
  }

  /** A step seen for the first time is counted under what its tool does (one the event does not name is not counted). */
  private count(id: string, name: string): void {
    if (!name || (id && this.counted.has(id))) return;
    if (id) {
      this.counted.add(id);
      for (const oldest of this.counted) {
        if (this.counted.size <= COUNTED_KEEP) break;
        this.counted.delete(oldest);
      }
    }
    const kind = stepKind(name, this.lang);
    this.perKind.set(kind, (this.perKind.get(kind) ?? 0) + 1);
  }

  /** The header and the newest part of the turn that fits. */
  render(): string {
    const body = boundedBody(this.paragraphs(), LIVE_MAX_CHARS);
    return [this.header, body].filter((part) => part).join("\n\n");
  }

  private addText(kind: "message" | "thought", text: string): void {
    const last = this.blocks.at(-1);
    if (last && last.kind === kind && !this.split) {
      last.text = cpSlice(last.text + text, -BLOCK_KEEP_CHARS);
    } else {
      this.blocks.push({ kind, text: cpSlice(pyLstrip(text), -BLOCK_KEEP_CHARS) });
      this.split = false;
    }
  }

  private trackTool(tool: ToolUpdate): void {
    const { id, status } = tool;
    const text = remoteText.in(this.lang);
    const known = this.active.get(id) ?? "";
    // (an update that names nothing new says the step it is of: the words of its beginning stay)
    const words = (tool.title || !known ? stepWords(tool, this.lang) : "") || known;
    if (status === "completed" || status === "failed") {
      this.active.delete(id);
      const title = neutral(words || text.aStep, TOOL_TITLE_MAX);
      this.past = status === "failed" ? text.stepFailed({ title }) : words ? text.stepDone({ title }) : "";
      if (status === "failed") this.blocks.push({ kind: "failed", text: words || text.aStep });
    } else {
      // (a known id keeps its place: the newest in flight is the one that started last)
      this.active.set(id, words || text.aStep);
      for (const oldest of this.active.keys()) {
        if (this.active.size <= ACTIVE_STEPS_MAX) break;
        this.active.delete(oldest);
      }
    }
    this.split = true;
  }

  private setPlan(line: string): void {
    const plan = this.blocks.find((b) => b.kind === "plan");
    if (plan) plan.text = line;
    else this.blocks.push({ kind: "plan", text: line });
  }

  private runningLine(): string | null {
    const titles = [...this.active.values()];
    const newest = titles.at(-1);
    return newest === undefined ? null : `${RUNNING_MARK} ${neutral(newest, TOOL_TITLE_MAX)}`;
  }

  private paragraph(block: Block): string {
    switch (block.kind) {
      case "message": // (the raw error of a failed model call is cut off here as in the answer)
        return pyStrip(inertAnswer(splitErrorTail(redactText(block.text)).kept));
      case "thought": {
        const flat = inertAnswer(squashSpaces(redactText(block.text).replace(STYLE_CHARS, " ")));
        const clipped = cpLength(flat) <= THOUGHT_MAX ? flat : "…" + pyLstrip(cpSlice(flat, -(THOUGHT_MAX - 1)));
        return pyStrip(clipped) ? `_\u{1f4ad} ${pyStrip(clipped)}_` : "";
      }
      case "failed":
        return remoteText.in(this.lang).stepFailed({ title: neutral(block.text, TOOL_TITLE_MAX) });
      default:
        return block.text;
    }
  }

  private paragraphs(): string[] {
    const out = this.blocks.map((b) => this.paragraph(b)).filter((p) => p);
    const steps = this.stepsLine();
    if (steps) out.push(steps);
    const running = this.runningLine();
    if (running) out.push(running);
    // (the plan's line, a note, a step's title: whatever of the agent's reaches the progress message, its addresses are words)
    return out.map(inertAnswer);
  }
}
