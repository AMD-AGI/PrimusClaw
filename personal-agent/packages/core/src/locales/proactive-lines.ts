// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The lines the delivery of unasked messages says itself (teams_agent/proactive.py). */
import { defineCatalog } from "./catalog.js";

const releaseLines = {
  olderSaid: (p: { n: number }) =>
    `${String(p.n)} earlier messages from your assistant are not shown here. Send /board to see where your tasks stand.`,
  olderRemote: (p: { n: number }) =>
    `${String(p.n)} earlier messages from your remote agent are not shown here: \`/agent sessions\` takes you back to the session.`,
};

export const proactiveLines = defineCatalog({
  en: {
    lostTurnLead: (p: { bot: string; prompt: string }) =>
      `A restart of ${p.bot} interrupted the last turn. Here is the answer to what you asked, “${p.prompt}”:`,
    ...releaseLines,
    askerOn: (p: { agent: string; host: string }) => `${p.agent} on ${p.host}`,
    ranOutOne: (p: { who: string }) =>
      `While quiet hours or a pause were on, ${p.who} asked for your approval, and the request ran out before it reached you.`,
    ranOutMany: (p: { n: number; who: string }) =>
      `While quiet hours or a pause were on, ${String(p.n)} approval requests ran out before they reached you (the latest from ${p.who}).`,
    ranOutTerminal: " If a terminal is still asking, answer it there.",
  },
  zh: {
    lostTurnLead: (p) => `${p.bot} 重启打断了上一轮，这是你问的「${p.prompt}」的回答：`,
    ...releaseLines,
    askerOn: (p) => `${p.host} 上的 ${p.agent}`,
    ranOutOne: (p) => `免打扰或暂停通知期间，${p.who} 请你确认一个操作，请求在送到你这里之前就过期了。`,
    ranOutMany: (p) =>
      `免打扰或暂停通知期间，有 ${String(p.n)} 个确认请求在送到你这里之前就过期了（最近一个来自 ${p.who}）。`,
    ranOutTerminal: "如果终端里还停在确认框，请到终端里处理。",
  },
});
