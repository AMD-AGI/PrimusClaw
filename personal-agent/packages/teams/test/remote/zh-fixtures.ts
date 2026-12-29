// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Fixtures that reach every branch of the remote-agent cards and lines that has words (test_remote_cards_zh), and every card and
 * line rendered from them in one language.
 */
import { type Lang, remoteDomain, remoteView } from "@primusclaw/personal-agent";

import { SETUP, agent, connector, session } from "../../../../test-support/card-catalog/remote.js";
import {
  agentsCard,
  decidedCard,
  earlierCard,
  hiddenCard,
  disconnectCard,
  machineChoiceCard,
  modeCard,
  permissionCard,
  remoteAskCard,
  sessionsCard,
  statusCard,
  takeoverCard,
} from "../../src/views/remote/index.js";
import { decisionAction } from "../../src/views/remote/elements.js";

export const NOW = 1_794_000_000.0; // 2026-11-07
export const TZ = "Asia/Shanghai";
const BASE = 1_793_990_000;

export function entries(): Record<string, unknown>[] {
  return [
    { ref: "r-idle", title: "修复登录", cwd: "/srv/proj", updated_at: BASE, state: "idle" },
    {
      ref: "r-typed",
      title: "重构",
      cwd: "/srv/proj",
      updated_at: BASE - 10,
      state: "live",
      input: "terminal",
      activity: "waiting",
      waiting_for: "确认",
    },
    { ref: "r-watch", title: "", cwd: "/srv/proj", updated_at: BASE - 20, state: "live", activity: "working" },
    { ref: "r-unknown", title: "旧的", cwd: "/srv/proj", updated_at: BASE - 30, state: "unknown" },
    { ref: "r-att", title: "接着", cwd: "/srv/proj", updated_at: BASE - 40, state: "attached" },
    { ref: "r-old", title: "很旧", cwd: "/srv/proj", updated_at: BASE - 50, state: "idle" },
  ];
}

export function health(): Record<string, unknown> {
  return {
    checked_at: "2026-11-07T00:00:00Z",
    problems: [
      { code: "agent_not_signed_in", severity: "fail", scope: "agent", fix: "codex login" },
      { code: "root_missing", severity: "fail", scope: "agent", fix: "在 agents.toml 里换一个目录" },
      { code: "no_service", severity: "warn", scope: "machine" },
      { code: "linger_off", severity: "warn", scope: "machine", fix: "loginctl enable-linger" },
      { code: "node_too_old", severity: "warn", scope: "machine" },
    ],
  };
}

export function connectors() {
  const caps = (extra: Record<string, unknown>) => ({
    roots: ["/srv/proj"],
    unattended_allowed: true,
    unattended: true,
    ...extra,
  });
  const full = agent({
    agentId: "cx",
    kind: "codex",
    name: "cx-main",
    capabilities: caps({
      watch_live: true,
      terminal_input: true,
      takeover: true,
      resumable: entries(),
      health: health(),
    }),
  });
  const one = (ref: string) =>
    entries()
      .slice(2, 3)
      .map((e) => ({ ...e, ref }));
  return [
    connector({
      connectorId: "c-on",
      name: "devbox-7",
      online: true,
      version: "0.1.9",
      versionStatus: "current",
      agents: [
        full,
        agent({
          agentId: "ag-l",
          kind: "claude",
          name: "cl-main",
          capabilities: { watch_live: true, resumable: one("r-l") },
        }),
        agent({
          agentId: "ag-k",
          kind: "claude",
          name: "tk-main",
          capabilities: { takeover: true, resumable: one("r-k") },
        }),
        agent({ agentId: "ag-n", kind: "claude", name: "nv-main", capabilities: { resumable: one("r-n") } }),
        agent({ agentId: "ag-t", kind: "attach", name: "at-main" }),
        agent({ agentId: "ag-b", kind: "cursor" }),
        ...[0, 1, 2].map((n) => agent({ agentId: `x${String(n)}`, kind: "codex", name: `x${String(n)}-main` })),
      ],
    }),
    connector({
      connectorId: "c-off",
      name: "lab-3",
      lastSeenAt: "2026-11-06T08:00:00Z",
      version: "0.1.9",
      versionStatus: "current",
      agents: [
        agent({ agentId: "ag-f", kind: "codex", name: "of-main", capabilities: { unattended: true } }),
        agent({ agentId: "ag-2", kind: "codex", name: "o2-main" }),
      ],
    }),
    connector({ connectorId: "c-gone", name: "box-9", version: "0.1.2", versionStatus: "unsupported" }),
  ];
}

export function sessions() {
  const rows = Array.from({ length: 7 }, (_, n) =>
    session({
      sessionId: `5e55${String(n).padStart(4, "0")}-0000-4000-8000-000000000000`,
      connectorId: "c-on",
      agentId: "cx",
      cwd: `/srv/proj/m${String(n)}`,
      status: "active",
      updatedAt: `2026-11-0${String(1 + n)}T06:00:00Z`,
    }),
  );
  rows.push(
    session({
      sessionId: "5e55aaaa-0000-4000-8000-000000000000",
      connectorId: "c-on",
      agentId: "zz",
      cwd: "/srv/proj/q",
      status: "pending",
      updatedAt: "2026-11-07T04:00:00Z",
    }),
  );
  rows.push(
    session({
      sessionId: "5e55bbbb-0000-4000-8000-000000000000",
      connectorId: "c-none",
      agentId: "cx",
      cwd: "/srv/proj/r",
      status: "closed",
      updatedAt: "2026-11-07T05:00:00Z",
    }),
  );
  return rows;
}

export const ATTACHED = "5e550006-0000-4000-8000-000000000000";
export const WAITING = new Set(["5e550002-0000-4000-8000-000000000000"]);
export const OPTIONS = [
  { optionId: "o1", kind: "allow_once", name: "" },
  { optionId: "o2", kind: "allow_always", name: "好的" },
  { optionId: "o3", kind: "reject_once", name: "" },
  { optionId: "o4", kind: "reject_always", name: "" },
];
export const REQUEST = { actionId: "act-1", tool: "", kind: "edit", input: { path: "/srv/proj/a" } };
export const ASK = { action_id: "act-2", tool: "" };

const STATUS_PHASES: remoteDomain.StatusPhase[] = [
  "idle",
  "working",
  "starting",
  "offline",
  "detached",
  "ended",
  "watching",
];

type Rendered = Record<string, unknown>;

function liveView(lang: Lang): string {
  const view = new remoteView.RemoteLiveView("cx-main", lang);
  view.apply(remoteDomain.remoteStep({ tool: { id: "t1", title: "", status: "in_progress" } }));
  view.apply(remoteDomain.remoteStep({ tool: { id: "t1", title: "", status: "failed" } }));
  view.apply(remoteDomain.remoteStep({ tool: { id: "t2", title: "", status: "in_progress", name: "Bash" } }));
  view.apply(remoteDomain.remoteStep({ tool: { id: "t2", title: "", status: "completed" } }));
  const between = view.statusLines();
  view.apply(remoteDomain.remoteStep({ tool: { id: "t3", title: "", status: "in_progress" } }));
  return [view.render(), ...between, ...view.statusLines()].join("\n");
}

function lines(lang: Lang): string {
  const words = remoteView.remoteText.in(lang);
  const ago = (seconds: number): string => {
    const at = new Date((NOW - seconds) * 1000).toISOString();
    return remoteDomain.sessionsText(
      [session({ sessionId: "x", status: "active", updatedAt: at })],
      [],
      null,
      NOW,
      lang,
    ).text;
  };
  return [
    remoteDomain.switchedLine("cx-main", "devbox-7", lang),
    remoteDomain.backLine(lang),
    remoteDomain.terminalClosedLine(lang, "PrimusClaw Assistant"),
    remoteDomain.readOnlyRefused(lang),
    remoteDomain.readOnlyRefused(lang, true),
    remoteView.remoteText.in(lang).readOnlyRun,
    remoteDomain.botLine(lang, "PrimusClaw Assistant"),
    remoteDomain.typedLine("修复一下", lang),
    remoteDomain.typedTakenBackLine(lang),
    ...remoteDomain.unsolicitedParts("cx-main", "做完了。", lang),
    ...remoteDomain.unsolicitedParts("cx-main", "做完了。", lang, true),
    ...remoteDomain.answerParts(Array.from({ length: 12 }, () => "做".repeat(1500)).join("\n\n"), lang),
    ...remoteDomain.answerParts(Array.from({ length: 12 }, () => "做".repeat(1500)).join("\n\n"), lang, true),
    ...remoteDomain.answerParts("", lang),
    remoteDomain.recoveredLine("cx-main", "devbox-7", lang, true, true),
    remoteDomain.recoveredLine("cx-main", "devbox-7", lang, true, false),
    remoteDomain.recoveredLine("cx-main", "devbox-7", lang, true, false, true),
    remoteDomain.recoveredLine("cx-main", "devbox-7", lang, false, false),
    ...["terminal_working", "terminal_waiting", "terminal_typing", "terminal_scrolled", "other"].map((r) =>
      remoteDomain.queuedLine(r, lang),
    ),
    words.unattendedNote,
    ...Object.values(remoteView.remoteOffText.in(lang)),
    remoteDomain.noAskLine("bypassPermissions", lang) ?? "",
    remoteDomain.queuedNote("terminal_dialog", TERMINAL_ASKS, lang),
    remoteDomain.queuedNote("terminal_dialog", null, lang),
    remoteDomain.rowUnreadableLine(lang),
    remoteDomain.pairText("cmd", 10, lang),
    ...[10, 600, 7200, 200_000].map(ago),
  ].join("\n");
}

function statuses(lang: Lang): Record<string, Rendered> {
  const out = new Map<string, Rendered>();
  for (const phase of STATUS_PHASES) {
    for (const named of ["", "修复登录"]) {
      out.set(
        `status ${phase} ${named || "unnamed"}`,
        statusCard(
          remoteView.statusView({
            label: "cx-main",
            host: "devbox-7",
            cwd: "/srv/proj",
            mode: "m-b",
            sessionId: ATTACHED,
            phase,
            at: NOW,
            lang,
            hasModes: true,
            unattended: true,
            lead: "说明",
            conversation: named,
            takeover: { connector_id: "c-on", agent_id: "cx", resume: "r-watch" },
            bot: "PrimusClaw Assistant",
          }),
        ),
      );
    }
  }
  out.set(
    "status, typed into a terminal",
    statusCard(
      remoteView.statusView({
        label: "cx-main",
        host: "devbox-7",
        cwd: "/srv/proj",
        mode: "m-b",
        sessionId: ATTACHED,
        phase: "idle",
        at: NOW,
        lang,
        terminal: true,
        bot: "PrimusClaw Assistant",
      }),
    ),
  );
  return Object.fromEntries(out);
}

function agentsCards(lang: Lang): Record<string, Rendered> {
  const cs = connectors();
  const ss = sessions();
  const view = (input: Omit<remoteDomain.AgentsInput, "setup">) =>
    agentsCard(remoteView.agentsView({ ...input, setup: SETUP }));
  const first = cs[0] ?? connector({ connectorId: "x" });
  const many = connector({
    connectorId: "c-many",
    name: "devbox-9",
    online: true,
    agents: [
      agent({
        agentId: "at",
        kind: "attach",
        name: "at-main",
        capabilities: {
          resumable: Array.from({ length: 6 }, (_, n) => ({
            ref: `r${String(n)}`,
            title: `t${String(n)}`,
            cwd: "/srv/proj",
            updated_at: NOW - n,
            state: "idle",
          })),
        },
      }),
    ],
  });
  return {
    "agents card": view({ connectors: cs, sessions: ss, attached: ATTACHED, now: NOW, lang }),
    "agents card, sessions only": view({
      connectors: cs,
      sessions: ss,
      attached: ATTACHED,
      now: NOW,
      machines: false,
      lang,
    }),
    "agents card, no session": view({ connectors: cs, sessions: [], attached: null, now: NOW, machines: false, lang }),
    "agents card, one more agent": view({
      connectors: [{ ...first, agents: first.agents.slice(0, remoteDomain.AGENT_BLOCKS_MAX + 1) }],
      sessions: [],
      attached: null,
      now: NOW,
      lang,
    }),
    "agents card, named and connected": view({
      connectors: cs,
      sessions: ss,
      attached: ATTACHED,
      now: NOW,
      lang,
      names: new Map([[ATTACHED, { title: "修复测试", ref: "r-typed" }]]),
    }),
    "agents card, many earlier": view({ connectors: [many], sessions: [], attached: null, now: NOW, lang }),
    // hiding: an agent with earlier conversations, some hidden
    "agents card, hidden": view({ connectors: [hiding()], sessions: [], attached: null, now: NOW, lang }),
    "agents card, one terminal, connected": view({
      connectors: [attaching(entries().slice(1, 2))],
      sessions: [session({ sessionId: "on", connectorId: "c-at", agentId: "at", status: "active" })],
      attached: "on",
      now: NOW,
      lang,
      names: new Map([["on", { title: "重构", ref: "r-typed" }]]),
    }),
    "agents card, none can be told": view({
      connectors: [attaching(entries().slice(3, 4))],
      sessions: [],
      attached: null,
      now: NOW,
      lang,
    }),
    "agents card, one-shot runs only": view({ connectors: [runs()], sessions: [], attached: null, now: NOW, lang }),
    "agents card, more terminals than fit": view({
      connectors: [terminals()],
      sessions: [],
      attached: null,
      now: NOW,
      lang,
    }),
  };
}

function earlierCards(lang: Lang): Record<string, Rendered> {
  const view = (connectorId: string, input: Pick<remoteDomain.SessionsInput, "connectors" | "sessions" | "lead">) => {
    const found = remoteView.earlierView(connectorId, { ...input, attached: null, now: NOW, lang, setup: SETUP });
    if (found === null) throw new Error("the fixtures lost their earlier sessions");
    return earlierCard(found);
  };
  return {
    "earlier card": view("c-on", { connectors: connectors(), sessions: sessions(), lead: "说明" }),
    "earlier card, hidden": view("c-hid", { connectors: [hiding()], sessions: [] }),
    "earlier card, one-shot runs": view("c-at", { connectors: [runs()], sessions: [] }),
    "earlier card, terminals": view("c-at", { connectors: [terminals()], sessions: [] }),
    "earlier card, more than fit": view("c-hid", {
      connectors: [hiding()],
      sessions: Array.from({ length: 20 }, (_, n) =>
        session({
          sessionId: `old-${String(n)}`,
          connectorId: "c-hid",
          agentId: "at",
          cwd: "/srv/proj",
          status: "active",
        }),
      ),
    }),
  };
}

/** Two runs of one prompt: one still going, one that ended. */
function runs() {
  return attaching(
    ["live", "idle"].map((state) => ({ ref: `o-${state}`, title: "一次", cwd: "/srv/proj", state, one_shot: true })),
  );
}

/** The agents card of a person with an approval open in more sessions than it lists. */
function waitingCard(lang: Lang): Rendered {
  const sessions = Array.from({ length: 17 }, (_, n) =>
    session({ sessionId: `wait-${String(n)}`, connectorId: "c-at", agentId: "at", status: "active" }),
  );
  const waiting = new Set(sessions.map((s) => s.sessionId));
  const connectors = [terminals()];
  return agentsCard(
    remoteView.agentsView({ connectors, sessions, waiting, attached: null, now: NOW, lang, setup: SETUP }),
  );
}

/** Twenty terminals open on one machine, more than a card lists. */
function terminals() {
  const open = (from: number) =>
    Array.from({ length: 10 }, (_, n) => {
      const ref = `t-${String(from + n)}`;
      return { ref, title: ref, cwd: "/srv/proj", updated_at: NOW - from - n, state: "live", input: "terminal" };
    });
  const machine = attaching(open(0));
  const capabilities = { watch_live: true, terminal_input: true, resumable: open(10) };
  return connector({
    ...machine,
    agents: [...machine.agents, agent({ agentId: "at-2", kind: "attach", name: "at-main", capabilities })],
  });
}

/** A machine whose one agent only lists the conversations of its own. */
function attaching(resumable: readonly Record<string, unknown>[]) {
  const capabilities = { watch_live: true, terminal_input: true, resumable };
  return connector({
    connectorId: "c-at",
    name: "devbox-6",
    online: true,
    agents: [agent({ agentId: "at", kind: "attach", name: "at-main", capabilities })],
  });
}

function hiding() {
  const resumable = Array.from({ length: 3 }, (_, n) => ({
    ref: `h${String(n)}`,
    title: `t${String(n)}`,
    cwd: "/srv/proj",
    updated_at: NOW - n,
    state: "idle",
  }));
  return connector({
    connectorId: "c-hid",
    name: "devbox-8",
    online: true,
    agents: [agent({ agentId: "at", kind: "attach", name: "at-main", capabilities: { hidden_count: 2, resumable } })],
  });
}

function hiddenCards(lang: Lang): Record<string, unknown> {
  const hidden = connector({
    connectorId: "c-hid",
    name: "devbox-8",
    agents: [
      agent({
        agentId: "at",
        kind: "attach",
        capabilities: {
          resumable: [{ ref: "h9", title: "旧的", cwd: "/srv/proj", updated_at: NOW - 9, state: "idle", hidden: true }],
        },
      }),
    ],
  });
  const words = remoteView.remoteText.in(lang);
  return {
    "hidden card": hiddenCard(remoteView.hiddenView(hidden, NOW, lang)),
    "hidden card, empty": hiddenCard(
      remoteView.hiddenView(connector({ connectorId: "c-hid", name: "devbox-8" }), NOW, lang),
    ),
    // what a hide tap says (lines, not cards)
    "hide lines": [words.hidN({ n: 2 }), words.hideLive({ title: "x" }), words.unhidN({ n: 1 })].join("\n"),
  };
}

/** The request a seat's (or a session's) push asks, as its card is drawn. */
const ASKING = {
  ask: ASK,
  options: remoteDomain.parseOptions(OPTIONS),
  sessionId: ATTACHED,
  machine: "devbox-7",
  agent: "cx-main",
  about: "#3 修复",
  expiresAt: NOW,
  zone: TZ,
};

function smallCards(lang: Lang): Record<string, Rendered> {
  const cs = connectors();
  const first = cs[0] ?? connector({ connectorId: "x" });
  const cx = first.agents[0] ?? agent({ agentId: "x" });
  const conv = remoteDomain.resumableOf(agent({ agentId: "a", capabilities: { resumable: entries() } }));
  const [, typed, untitled] = conv;
  if (!typed || !untitled) throw new Error("the fixtures lost a conversation");
  const options = remoteDomain.parseOptions(OPTIONS);
  const words = remoteView.remoteText.in(lang);
  const out: Record<string, Rendered> = {
    "takeover confirm": takeoverCard(remoteView.takeoverView(first, cx, typed, lang)),
    "takeover confirm, untitled": takeoverCard(remoteView.takeoverView(first, cx, untitled, lang)),
    "mode card": modeCard(remoteView.modeView(ATTACHED, "m-b", ["m-a", "m-b"], new Set(["m-b"]), lang)),
    "machine choice": machineChoiceCard(
      remoteView.machineChoiceView(first, [cx, cx, cx, cx, cx], "tok", "/srv/proj", lang),
    ),
    "permission card": permissionCard(
      remoteView.permissionView(
        REQUEST,
        options,
        ATTACHED,
        words.agentOnHost({ agent: "cx-main", host: "devbox-7" }),
        NOW,
        TZ,
        lang,
      ),
    ),
    "permission card, no kind": permissionCard(
      remoteView.permissionView({ ...REQUEST, kind: "" }, options.slice(0, 1), ATTACHED, words.theAgent, NOW, TZ, lang),
    ),
    "remote ask card": remoteAskCard(remoteView.remoteAskView(ASKING, lang)),
    "remote ask card, a seat's parked reminder": remoteAskCard(
      remoteView.remoteAskView({ ...ASKING, about: "#3", seat: "发布台", parked: true }, lang),
    ),
    "disconnect card": disconnectCard(remoteView.disconnectView("devbox-7", "c-on", SETUP, lang)),
    "disconnect card, paired": disconnectCard(remoteView.disconnectView("devbox-7", "c-on", SETUP, lang, true)),
    "option buttons, unnamed": {
      actions: remoteView
        .optionButtons(
          options.map((o) => ({ ...o, name: "" })),
          ATTACHED,
          "act-1",
          lang,
        )
        .map(decisionAction),
    },
  };
  const decided = options.map((option): [string, Rendered] => [
    `decided ${option.kind}`,
    decidedCard(remoteView.decidedView(option, NOW, TZ, lang)),
  ]);
  return { ...out, ...Object.fromEntries(decided) };
}

/** Every remote-agent card and line, in `lang`, from the fixtures above. */
export function renders(lang: Lang): Record<string, unknown> {
  const cs = connectors();
  const ss = sessions();
  const words = remoteView.remoteText.in(lang);
  return {
    ...agentsCards(lang),
    "agents card, more waiting than fit": waitingCard(lang),
    ...earlierCards(lang),
    "agents text": remoteDomain.agentsText(cs, SETUP, lang),
    "sessions text": remoteDomain.sessionsText(ss, cs, ATTACHED, NOW, lang).text,
    "sessions text, none": remoteDomain.sessionsText([], cs, null, NOW, lang).text,
    "sessions card": sessionsCard(
      remoteView.sessionsView({
        connectors: cs,
        sessions: ss,
        attached: ATTACHED,
        now: NOW,
        lang,
        waiting: WAITING,
        setup: SETUP,
      }),
    ),
    "sessions card, no agent yet": sessionsCard(
      remoteView.sessionsView({
        connectors: [connector({ connectorId: "c-new", name: "box-9", online: true })],
        sessions: [],
        attached: null,
        now: NOW,
        lang,
        setup: SETUP,
      }),
    ),
    "sessions card, no machine": sessionsCard(
      remoteView.sessionsView({ connectors: [], sessions: [], attached: null, now: NOW, lang, setup: SETUP }),
    ),
    ...smallCards(lang),
    ...hiddenCards(lang),
    disconnected: remoteDomain.disconnectedText("devbox-7", "claw-connector login", lang),
    "disconnected, paired": remoteDomain.disconnectedText("devbox-7", "", lang, true),
    "live view": liveView(lang),
    lines: lines(lang),
    "left a running turn": [
      words.leftRunning,
      words.leftRunningTerminal,
      words.leftQueued,
      words.leftWithdrawn,
      words.noLongerShown,
    ].join("\n"),
    "approval needed": words.approvalNeeded({ tool: "写文件" }),
    "no session yet": words.noSessionYet({ ref: "devbox-7/cx" }),
    "queued other": remoteView.remoteQueuedText.in(lang).other,
    ...statuses(lang),
  };
}

/** What a question on the terminal asks, as the connector says it: Claude Code's own words, not ours to translate. */
const TERMINAL_ASKS = 'Bash command: rm -rf "$(echo …/build)"';

/** Every string the fixtures supplied (not ours to translate). */
export function fixtureStrings(): Set<string> {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") found.add(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value instanceof Set) [...(value as Set<unknown>)].forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk([connectors(), sessions(), OPTIONS, REQUEST, ASK, entries(), health(), "m-a", "m-b", "#3 修复", "#3", "发布台"]);
  for (const kind of ["claude", "codex", "cursor"]) found.add(remoteDomain.kindLabel(kind).label);
  found.add("Agent");
  found.add(TERMINAL_ASKS);
  found.add("PrimusClaw Assistant"); // (the bot's name, which the lines and cards say as the deployment gives it)
  return found;
}
