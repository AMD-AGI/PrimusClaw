// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A question left on a terminal's screen that nobody has been told of.
 *
 * Claude Code asks its question in the terminal and, with the approval hooks, the connector also puts it on the phone as a card
 * (approvals.ts). The card ends (the hour is up, the turn went on, the hook was stopped) and the question stays on the screen: Claude
 * Code shows its own dialog again only if asked again, and a subagent's dialog, or any dialog of a process whose registry row cannot be
 * read, is never reported by Claude Code as "waiting" either. So nothing says that the terminal still waits for its person, for
 * hours (one such dialog stood for 41 hours).
 *
 * This reads the screen, as `terminal_input` does before it types (terminal-input.ts `dialogOnScreen`, `dialogSummary`), and
 * says that the conversation waits (attach.ts reports `activity: "waiting"` with the one-line summary), which is what Claw tells its
 * owner once a wait has lasted a minute. Only for a process that runs in a tmux pane the connector may read, and only a question that has
 * stood on the screen for {@link SETTLE_MS} and has no card waiting on the phone: the card is the news while it lasts (Claw would count the
 * wait as told and say nothing again when the card ends), and a person at the terminal answers within seconds. Reads are cheap (one
 * `tmux capture-pane`), and made for a pane at most once in {@link LOOK_EVERY_MS}, for at most {@link MAX_PANES} panes. Nothing is ever
 * typed or pressed here.
 */
import { dialogOnScreen, dialogSummary, findPane, tmuxRunner, type PaneLookup, type TmuxRunner } from "./terminal-input.js";

/** What a look at a process's pane found: a question or a menu on the screen, nothing of the kind, or no way to read it. */
export type PaneLook =
  | { kind: "dialog"; /** The one-line scrubbed summary (terminal-input.ts `dialogSummary`), null when none can be made. */ summary: string | null; /** A permission question (a tool call, an edit), as against another question or a plan. */ permission: boolean }
  | { kind: "none" }
  | { kind: "unreadable" };

export interface ScreenDialog { summary: string | null; permission: boolean }

const SGR_RE = /\x1b\[[0-9;:]*m/g;
const PERMISSION_RE = /Do you want to (?:proceed|make this edit|create)\b/;
/** How many of a screen's last lines a question is looked for in to tell what kind it is. */
const BOTTOM_LINES = 30;

/** What a screen (`capture-pane -p -e`) shows of a question. */
export function readPane(screen: string): PaneLook {
  if (!dialogOnScreen(screen)) return { kind: "none" };
  // (the question is drawn at the bottom: what the conversation said above it, which may quote one, is not it)
  const bottom = screen.replace(SGR_RE, "").split("\n").filter((l) => l.trim() !== "").slice(-BOTTOM_LINES).join("\n");
  return { kind: "dialog", summary: dialogSummary(screen), permission: PERMISSION_RE.test(bottom) };
}

/** The pane the process `pid` runs in (proven by that pane's tmux server, as for typing), read once. Read-only. */
export async function lookAtPane(
  pid: number, cli: string, find: (pid: number, cli: string) => Promise<PaneLookup> = findPane, tmux: (cli: string, socket: string) => TmuxRunner = tmuxRunner,
): Promise<PaneLook> {
  let found: PaneLookup;
  try { found = await find(pid, cli); } catch { return { kind: "unreadable" }; }
  if (!found.ok) return { kind: "unreadable" };
  try {
    return readPane(await tmux(cli, found.pane.socket).run(["capture-pane", "-p", "-e", "-t", found.pane.pane]));
  } catch {
    return { kind: "unreadable" };
  }
}

/** A pane is read at most this often, whoever asks. */
export const LOOK_EVERY_MS = 5_000;
/** A question is told only once it has stood on the screen this long without a break (a person at the terminal answers in less). */
export const SETTLE_MS = 10_000;
/** At most this many panes are read in one go; the ones read longest ago (or never) first, so that no pane waits for ever behind the others. */
export const MAX_PANES = 8;
/** A question seen last this long ago, and not read since, is not a wait any more (the pane could not be read: nothing is known of it). */
export const STALE_MS = 60_000;

export interface ScreenWatchDeps {
  now(): number;
  /** One read of the pane the process runs in. */
  look(pid: number): Promise<PaneLook>;
  /** Whether a card of this conversation waits on the phone. */
  cardOut(ref: string): boolean;
}

interface Seen {
  ref: string;
  /** When the pane was last read, and when it was last read successfully. */
  at: number;
  good: number;
  /** The question on the screen now and since when (the first read that showed it, unbroken), or null. */
  dialog: ScreenDialog | null;
  since: number;
}

/** Remembers what the panes of the processes holding conversations show, and which of them wait. */
export class ScreenWatch {
  private readonly seen = new Map<number, Seen>();
  private readonly reading = new Map<number, Promise<void>>();

  constructor(private readonly d: ScreenWatchDeps) {}

  /**
   * Read the panes of these processes (pid to the conversation it holds), each unless it was read less than {@link LOOK_EVERY_MS} ago;
   * a process that is not named any more is forgotten. Never rejects.
   */
  async look(panes: ReadonlyMap<number, string>): Promise<void> {
    for (const pid of [...this.seen.keys()]) if (!panes.has(pid)) this.seen.delete(pid);
    const now = this.d.now();
    const due = [...panes].filter(([pid]) => { const s = this.seen.get(pid); return s === undefined || now - s.at >= LOOK_EVERY_MS; })
      .sort(([a], [b]) => (this.seen.get(a)?.at ?? -Infinity) - (this.seen.get(b)?.at ?? -Infinity) || a - b)
      .slice(0, MAX_PANES);
    await Promise.all(due.map(([pid, ref]) => this.read(pid, ref)));
    // (a read already under way, for a look that came while it was: waited for, not started again)
    await Promise.all([...panes.keys()].map((pid) => this.reading.get(pid)));
  }

  /** Read the panes already known again (those that are due): what a periodic look does between two reports. */
  async again(): Promise<void> {
    await this.look(new Map([...this.seen].map(([pid, s]) => [pid, s.ref])));
  }

  private read(pid: number, ref: string): Promise<void> {
    const running = this.reading.get(pid);
    if (running) return running;
    const run = (async () => {
      let found: PaneLook;
      try { found = await this.d.look(pid); } catch { found = { kind: "unreadable" }; }
      const now = this.d.now();
      const prev = this.seen.get(pid);
      if (found.kind === "unreadable") {
        // (nothing is known: what was seen stays, until it is too old to stand for anything)
        this.seen.set(pid, prev ? { ...prev, ref, at: now } : { ref, at: now, good: 0, dialog: null, since: now });
        return;
      }
      const dialog: ScreenDialog | null = found.kind === "dialog" ? { summary: found.summary, permission: found.permission } : null;
      // The same question unbroken, of the same conversation, keeps its time; another one (or none, then one) starts it again.
      const same = prev?.dialog && dialog && prev.ref === ref && prev.dialog.summary === dialog.summary && prev.dialog.permission === dialog.permission;
      this.seen.set(pid, { ref, at: now, good: now, dialog, since: same ? prev!.since : now });
    })().finally(() => { this.reading.delete(pid); });
    this.reading.set(pid, run);
    return run;
  }

  /** The question the process's screen has shown for long enough, when no card of its conversation is out; else null. */
  waiting(pid: number): ScreenDialog | null {
    const s = this.seen.get(pid);
    if (!s || s.dialog === null) return null;
    const now = this.d.now();
    if (now - s.good > STALE_MS || now - s.since < SETTLE_MS) return null;
    return this.d.cardOut(s.ref) ? null : s.dialog;
  }

  /** What is told of the panes now, as one string: it differs from an earlier one when what the phone shows has to change. */
  print(): string {
    return [...this.seen.keys()].flatMap((pid) => {
      const w = this.waiting(pid);
      return w ? [`${pid}:${w.permission ? "p" : "i"}:${w.summary ?? ""}`] : [];
    }).sort().join("|");
  }
}
