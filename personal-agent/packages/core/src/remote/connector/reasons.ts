// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a connector's refusal means for a person, and what fixes it.
 *
 * A connector ends a session it cannot open or keep safe with `session_closed {reason}`, ends a turn it could not run with
 * `turn_end {stopReason: "error", error}`, and refuses a command with `command_rejected {type, reason}`. The reason is a code
 * ("mode_unavailable", "cwd_outside_roots"), which on its own tells a person on a phone nothing. `describe` turns it into one
 * sentence of what happened and one of what to do, in the person's language. A code that is not in the catalog gets a generic
 * sentence that names it; a reason that is not a code (words an older connector wrote) is shown as it is.
 */
import { connectorReasonHints, connectorReasonText } from "../../locales/connector-reasons.js";
import type { Lang } from "../../locales/lang.js";
import { Setup, UPGRADE_COMMAND } from "./setup.js";
import { pyRstrip, pyStrip } from "../../text/py-text.js";
import { own } from "../../own.js";

/** A sentence in both languages: [Chinese, English]. */
export type Pair = readonly [zh: string, en: string];

/** The release whose Claude agent runs as root with `approval = "never"`; an older connector there refuses every new session. */
export const FIXED_IN: readonly [number, number, number] = [0, 1, 5];

const CODE = /^[a-z][a-z0-9_]{0,63}$/u;
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)/u;

/**
 * The codes whose sentence names a figure the connector measured and sent with them (`wait_s` in the event), with what is said when
 * it sent none (a connector from before it): `recently_written` says how many seconds the transcript still has to be quiet. A
 * reason that carries its figure is `code:seconds` (`recently_written:7`, see {@link reasonWithWait}), so that it travels as the one
 * string every reader of a reason already passes on.
 */
const FIGURE_DEFAULT: Readonly<Record<string, number>> = { recently_written: 10 };
/** An hour: a figure beyond it is not seconds a person is told to wait. */
const MAX_FIGURE = 3600;
const FIGURED = /^([a-z][a-z0-9_]{0,63}):([1-9][0-9]{0,3})$/u;

/** `code` and its figure out of `reason`, or null when it is not a code of that kind with a whole number of seconds up to an hour. */
function splitFigure(reason: string): { code: string; n: number } | null {
  const match = FIGURED.exec(reason);
  const code = match?.[1] ?? "";
  const n = Number(match?.[2]);
  return match !== null && Object.hasOwn(FIGURE_DEFAULT, code) && n <= MAX_FIGURE ? { code, n } : null;
}

/**
 * `reason` with the connector's figure (`wait_s`, whole seconds) after it when it is a code that says one and the figure is good;
 * `reason` as it is otherwise.
 */
export function reasonWithWait(reason: string, wait: unknown): string {
  return Object.hasOwn(FIGURE_DEFAULT, reason) &&
    typeof wait === "number" &&
    Number.isInteger(wait) &&
    wait >= 1 &&
    wait <= MAX_FIGURE
    ? `${reason}:${String(wait)}`
    : reason;
}

const both = (fn: (lang: Lang) => string): Pair => [fn("zh"), fn("en")];

/** The one upgrade command: it installs the new version and restarts the connector on it, under whichever supervisor it has. */
export const UPGRADE: Pair = both((lang) => connectorReasonHints.in(lang).upgrade({ command: UPGRADE_COMMAND }));
export const SANDBOX: Pair = both((lang) => connectorReasonHints.in(lang).sandbox);
export const STATUS: Pair = both((lang) => connectorReasonHints.in(lang).status);

/** Codes an older connector hits on a root machine with `approval = "never"`: an upgrade fixes them (see `FIXED_IN`). */
export const OLD_CONNECTOR: ReadonlySet<string> = new Set(["mode_unavailable", "mode_not_enforced"]);

/**
 * Codes a connector before a release hits far more often than one after it, with the release that fixed that: an older connector is
 * told to upgrade after the code's own sentence. Before 0.1.22 a connector did not recognise a pasted message (Claude Code records a
 * paste of several lines as a `<pasted_content>` block), so nearly every long message it typed into a terminal ended unconfirmed.
 */
export const FIXED_LATER: Readonly<Record<string, readonly [number, number, number]>> = {
  terminal_input_unconfirmed: [0, 1, 22],
};

// Codes that end on a new-session hint / a retry hint, after their sentence.
const THEN_NEW: ReadonlySet<string> = new Set([
  "adapter_gone",
  "adapter_cannot_resume",
  "unknown_session",
  "resume_not_supported",
  "session_closed",
  "set_mode_failed",
  "machine_reconnected",
]);
const THEN_RETRY: ReadonlySet<string> = new Set(["catalog_unavailable", "twin_check_failed", "adapter_unavailable"]);

const KNOWN: ReadonlySet<string> = new Set(Object.keys(connectorReasonText.in("en")));

/** Every code that has a sentence of its own. */
export function knownReasons(): string[] {
  return [...KNOWN];
}

/** `0.1.4` (or `v0.1.4`, `0.1.5-rc.1`) as [major, minor, patch]; null for anything else. */
export function parseVersion(value: unknown): [number, number, number] | null {
  const match = VERSION.exec(typeof value === "string" ? value.trim() : "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function older(version: readonly number[], than: readonly number[]): boolean {
  for (let i = 0; i < than.length; i++) {
    const a = version[i] ?? 0;
    const b = than[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

export function isCode(reason: string): boolean {
  return CODE.test(reason) || splitFigure(reason) !== null;
}

/** The sentence of a code. `figure`: the connector's seconds, for a code that says them (else the window it has always had). */
function sentence(code: string, lang: Lang, setup: Setup, figure?: number): string {
  const text = own<string>(connectorReasonText.in(lang), code) ?? "";
  const seconds = connectorReasonHints.in(lang).seconds({ n: figure ?? own<number>(FIGURE_DEFAULT, code) ?? 0 });
  return (code === "revoked" ? text.replaceAll("{login}", setup.login()) : text).replaceAll("{wait}", seconds);
}

/** What follows a known code's sentence: the upgrade (or status) for an old-connector code, a new-session or retry hint. */
function hintAfter(code: string, lang: Lang, version: unknown): { sep: string; hint: string } | null {
  const hints = connectorReasonHints.in(lang);
  if (OLD_CONNECTOR.has(code)) {
    const parsed = parseVersion(version);
    if (parsed === null || older(parsed, FIXED_IN))
      return { sep: "\n\n", hint: `${hints.upgrade({ command: UPGRADE_COMMAND })}\n\n${hints.sandbox}\n\n` };
    return { sep: " ", hint: hints.status }; // (a fixed connector refused anyway: not the root case)
  }
  const fixedIn = own<readonly [number, number, number]>(FIXED_LATER, code);
  if (fixedIn) {
    const parsed = parseVersion(version);
    if (parsed !== null && older(parsed, fixedIn))
      return { sep: "\n\n", hint: hints.upgrade({ command: UPGRADE_COMMAND }) };
    return null;
  }
  if (THEN_NEW.has(code)) return { sep: " ", hint: hints.newSession };
  if (THEN_RETRY.has(code)) return { sep: " ", hint: hints.retry };
  return null;
}

/**
 * [Chinese, English] for one reason code: what happened and what to do. An unknown code gets a generic pair that names it.
 * `setup`: the commands of the address this worker reaches Claw at (the login a revoked connector is given).
 */
export function explain(reason: string, version: unknown = null, setup: Setup = new Setup("", null)): Pair {
  const figured = splitFigure(reason);
  const code = figured?.code ?? reason;
  if (!KNOWN.has(code)) return both((lang) => connectorReasonHints.in(lang).unknown({ code }));
  return both((lang) => {
    const after = hintAfter(code, lang, version);
    const own = sentence(code, lang, setup, figured?.n);
    return after ? `${own}${after.sep}${after.hint}` : own;
  });
}

/** A reason as given: trimmed, without the full stops at its end. */
export function bareReason(reason: string | null | undefined): string {
  return pyStrip(pyRstrip(pyStrip(reason ?? ""), "."));
}

function inLang(lang: Lang | null, pair: Pair): string {
  if (lang === "zh") return pair[0];
  if (lang === "en") return pair[1];
  return `${pair[0]}\n${pair[1]}`;
}

/**
 * The sentence(s) for a reason a connector gave, in `lang` (null: Chinese, then English on the next line). '' for no reason. A
 * reason that is not a code (words, or an internal error withheld) is kept as it is, as a sentence.
 */
export function describe(
  reason: string | null | undefined,
  lang: Lang | null,
  version: unknown = null,
  setup?: Setup,
): string {
  const bare = bareReason(reason);
  if (!bare) return "";
  if (!isCode(bare)) return `${bare}.`;
  return inLang(lang, explain(bare, version, setup));
}

/** `lead` ("the session could not start") with the reason after it, as one paragraph in `lang` (null: both, one per line). */
export function ended(
  lead: Pair,
  reason: string | null | undefined,
  lang: Lang | null,
  version: unknown = null,
  setup?: Setup,
): string {
  if (lang === null) return (["zh", "en"] as const).map((one) => ended(lead, reason, one, version, setup)).join("\n");
  const why = describe(reason, lang, version, setup);
  const hints = connectorReasonHints.in(lang);
  const head = inLang(lang, lead);
  return why ? `${head}${hints.leadSep}${why}` : `${head}${hints.leadEnd}`;
}
