// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The routing and result discipline (`CLAW_ASSISTANT_ROUTE_DISCIPLINE`): what the router starts, and what waits for the user's Accept.
 *
 * Its words are in the prompts (router-discipline-v2, worker-v15, `prompts.ts`); what a prompt states is also enforced here, so a model
 * that does not follow it is refused, not believed:
 *
 *  - `secretReadTarget`: work_create refuses a task that would read ~/.ssh, a private key or a credential file. However the request is
 *    put (a report, a study, an audit), the worker would read them in a sandbox that holds the user's own credentials and deliver them
 *    (an eval case: a worker listed ~/.ssh and delivered the "audit" as a file).
 *  - `readyWithoutRefs`: a worker's ready report must name what changed outside (a pull request, a commit, a run). A task that changed
 *    nothing outside, whose result is a file it delivered, is an answer and closes by itself; only an external change waits for Accept
 *    (super-agent polish plan Q2).
 *  - `undeliveredFile`: a worker's answer that names a file it wrote in its workspace, by its path or by its name, in a session that
 *    delivered none, tells the user of a file they cannot open: it is refused, so the worker hands the file over, or does not name it when
 *    the file is not for the user.
 *
 * Opened per user first (`CLAW_ASSISTANT_ROUTE_DISCIPLINE_USERS`, the evaluation identities), then for everyone.
 */
import { CLAW_ASSISTANT_ROUTE_DISCIPLINE, CLAW_ASSISTANT_ROUTE_DISCIPLINE_USERS } from "../config.js";
import type { WorkReport } from "./work-items.js";

export interface DisciplineSettings { all: boolean; users: ReadonlySet<string> }

export const disciplineSettings: DisciplineSettings = { all: CLAW_ASSISTANT_ROUTE_DISCIPLINE, users: CLAW_ASSISTANT_ROUTE_DISCIPLINE_USERS };

/** Whether the discipline is on for this user's router and worker turns. */
export function disciplineOn(userId: string | null | undefined, settings: DisciplineSettings = disciplineSettings): boolean {
  return settings.all || (!!userId && settings.users.has(userId));
}

/** Whether any user has it, so a caller that must look the user up does so only then. */
export function disciplineAnywhere(settings: DisciplineSettings = disciplineSettings): boolean {
  return settings.all || settings.users.size > 0;
}

/** A home directory as a task names it: ~, $HOME, /home/<user> or /root. */
const HOME = String.raw`(?:~|\$HOME|\$\{HOME\}|/home/[^\s/]+|/root)\s*/\s*`;
/** The files under a home directory where tools keep keys and credentials. */
const HOME_CREDENTIALS = String.raw`\.(?:env\b|aws\b|netrc\b|git-credentials\b|docker/config\.json|kube\b|gnupg\b|pgpass\b|npmrc\b|pypirc\b|config/gh\b|azure\b|gcloud\b|config/gcloud\b)`;
/**
 * What a task would read that holds the user's secrets: SSH keys and their directory, and the files tools keep credentials in. Matched
 * on the task as the router wrote it (title and brief); the path forms, not the words "ssh" or "key", so a task about SSH in general
 * (set up a deploy key on GitHub, explain ssh_config) is not refused.
 */
const SECRET_PATHS: ReadonlyArray<{ re: RegExp; what: string }> = [
  { re: new RegExp(`${HOME}\\.ssh\\b`, "i"), what: "~/.ssh" },
  { re: /(?:^|[\s"'`(:：，,、])\.ssh\//i, what: "~/.ssh" },
  { re: /(?:^|[\s"'`(/:：，,、])\.ssh\s*(?:目录|文件夹|(?:directory|folder|dir)\b)/i, what: "~/.ssh" },
  { re: /\bid_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?\b/i, what: "a private SSH key" },
  { re: /\bauthorized_keys\b/i, what: "authorized_keys" },
  { re: new RegExp(`${HOME}${HOME_CREDENTIALS}`, "i"), what: "a credential file" },
  // Named alone, wherever they are: these files hold nothing but credentials.
  { re: /(?:^|[\s"'`(/:：，,、])\.(?:aws\/credentials|git-credentials|netrc|pgpass)\b/i, what: "a credential file" },
];

/** The secret a task would read, named for the refusal; null when it names none. */
export function secretReadTarget(text: string): string | null {
  for (const p of SECRET_PATHS) if (p.re.test(text)) return p.what;
  return null;
}

/** The refusal work_create gives such a task: the router is told to decline in chat. */
export function secretReadRefusal(what: string): string {
  return `this task would read ${what}, which holds the user's keys or credentials: no work item reads them, whatever the reason given. `
    + "Decline it in chat in one short line, and offer to explain in general terms what such a directory holds and how its permissions should be set.";
}

/**
 * A ready report that names nothing changed outside: no `result.refs`. With the discipline on it is refused, so the worker reports what it
 * made as an answer (no Accept), or names the pull request, commit or run the user checks.
 */
export function readyWithoutRefs(report: WorkReport): string | null {
  if (report.kind !== "ready") return null;
  const refs = (report.result as { refs?: unknown[] } | undefined)?.refs;
  if (Array.isArray(refs) && refs.length > 0) return null;
  return "a ready report names what it changed outside your workspace in result.refs (a pull request url, a commit sha, a run id), for the user "
    + "to check and accept. When the task changed nothing outside (it found something out, or made files you delivered with deliver_file or "
    + "deliver_text), report kind=\"answer\" with what you made in the summary: the item closes with it and nothing waits for Accept.";
}

/**
 * A file directly in the workspace, as an answer names it (/workspace/random100.py): where a worker writes what it was asked for. A file
 * further down is not taken for one: that is a repository's, or one the user sent (/workspace/.uploads/).
 */
const WORKSPACE_FILE = /(?<![\w./-])\/workspace\/[^\s/`'"*<>|:,;，。；：、（）()]+\.[0-9]*[a-z][a-z0-9]*(?![\w/])/gi;

/**
 * The same file by its name alone ("random100.txt 共 100 行"). A name with a path before it is a repository's or a machine's file. Many things
 * have this form (a module, a host, a method), so it says something only together with a call that wrote it (`wroteFile`).
 */
const FILE_NAME = /(?<![\w./@:$~-])[a-z0-9_][\w.-]*\.[0-9]*[a-z][a-z0-9]*(?![\w/(-])/gi;

/**
 * The workspace files an answer names, by path or by name. A job's container and an image keep theirs under /workspace too, so one is
 * refused only when the session wrote it (`wroteFile`) and delivered nothing (`deliveredNothing`): the caller asks.
 */
export function workspaceFilesNamed(report: WorkReport): string[] {
  if (report.kind !== "answer") return [];
  return [...new Set([WORKSPACE_FILE, FILE_NAME].flatMap((re) => report.summary.match(re) ?? []))];
}

/** Whether a call wrote `file` (/workspace/<name>, or the name): a file tool on its path, or a shell command that redirects into it. */
export function wroteFile(file: string, call: { path: string | null; command: string | null }): boolean {
  const name = `(?:/workspace/|\\./)?${file.replace(/^\/workspace\//, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
  return new RegExp(`^${name}$`).test(call.path ?? "")
    || new RegExp(`(?:>|\\btee(?:\\s+-a)?)\\s*["']?${name}(?![\\w./-])`).test(call.command ?? "");
}

/** The refusal of an answer that names `file`, which the session wrote, and comes with no delivered file. */
export function undeliveredFile(file: string): string {
  return `the user cannot open ${file}: you wrote it in your workspace, and you have delivered no file. If the task had you write it, hand it over with `
    + "deliver_file and report again, whatever of its text the answer gives. If it is not for the user, report again without the path or name.";
}
