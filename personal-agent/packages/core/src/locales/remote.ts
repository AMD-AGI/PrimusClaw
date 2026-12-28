// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the remote-agent cards and lines say (Python `remote_view.WORDS`, `_HEALTH_WORDS`, `QUEUED_LINES`, `OFF_WORDS`,
 * `STOP_NOTES`), byte for byte. Parameters are text an agent, a machine or a session supplied, already made inert by the
 * caller.
 */
import { defineCatalog } from "./catalog.js";

/**
 * What a person is told while their message waits for a confirmation dialog on the terminal: it is the terminal's to answer, a
 * message cannot (it is typed in only once the dialog is gone), and how to answer it. The card is named as a way only "if there
 * is one": a request the connector could not put on a card has none.
 */
const DIALOG_WAITS = {
  en: "⏳ The terminal is waiting for your confirmation, which a message here cannot answer: use its approval card if there is one, otherwise answer in the terminal; your message is sent afterwards.",
  zh: "⏳ 终端在等你确认，在这里发消息答不了它：有审批卡就点卡片，没有就到终端里答；答完后，你的消息会自动发过去。",
};

/** Every fixed sentence of a remote-agent card or line. */
export const remoteText = defineCatalog({
  en: {
    liveHeader: (p: { label: string }) => `Working on it (${p.label})...`,
    aStep: "a step",
    stepFailed: (p: { title: string }) => `⚠️ ${p.title} failed, continuing`,
    /** The step that ended last, while the agent has not begun another. */
    stepDone: (p: { title: string }) => `✓ ${p.title} · thinking…`,
    /** The steps of the turn so far, by what they do ("Running a command ×3, Reading a file ×2"). */
    stepsSoFar: (p: { steps: string }) => `So far: ${p.steps}`,
    /** What a turn's stream ends with when the chat stops reading it before its end: the turn itself goes on. */
    noLongerShown: "Its progress is no longer shown here.",
    anAction: "an action",
    approvalNeeded: (p: { tool: string }) => `Approval needed: ${p.tool}`,
    agentOnHost: (p: { agent: string; host: string }) => `${p.agent} on ${p.host}`,
    theAgent: "The agent",
    asksPermission: (p: { who: string }) => `${p.who} asks permission.`,
    asksPermissionKind: (p: { kind: string; who: string }) => `${p.who} asks permission (${p.kind}).`,
    validUntil: (p: { until: string; zone: string }) => `Valid until ${p.until} (${p.zone}). After that it is refused.`,
    seatNeedsApproval: (p: { seat: string }) => `${p.seat} needs your approval`,
    stillWaiting: (p: { until: string; zone: string }) =>
      `Still waiting for your approval, until ${p.until} (${p.zone}) at the latest.`,
    alwaysChanges:
      "An always option changes what this agent may do on your machine from now on, not only for this request.",
    needsApproval: "Needs your approval",
    waitsForYou: (p: { about: string; who: string }) => `${p.who} waits for you: ${p.about}`,
    alwaysOption: (p: { name: string }) => `Always: ${p.name}`,
    allowOnce: "Allow once",
    allowAlways: "Always allow",
    rejectOnce: "Reject",
    rejectAlways: "Always reject",
    allowedOnce: "Allowed once",
    allowedAlways: "Allowed always",
    rejectedOnce: "Rejected",
    rejectedAlways: "Rejected always",
    decidedByYou: (p: { at: string; verdict: string }) => `${p.verdict} (you, ${p.at})`,
    disconnect: "Disconnect",
    keepIt: "Keep it",
    disconnectTitle: (p: { host: string }) => `Disconnect ${p.host}?`,
    disconnectAgain:
      "Its agents stop within a minute and its sessions close. To connect it again, send `/agent pair` for a one-line command, or run this on that machine:",
    disconnected: (p: { host: string; login: string }) =>
      `Disconnected ${p.host}. Its agents stop within a minute and its sessions are closed. To connect it again, send \`/agent pair\` for a one-line command, or run \`${p.login}\` on that machine.`,
    disconnectAgainPaired:
      "Its agents stop within a minute and its sessions close. To connect it again, ask here for a new pairing command (or send `/agent pair`) and run it on that machine.",
    disconnectedPaired: (p: { host: string }) =>
      `Disconnected ${p.host}. Its agents stop within a minute and its sessions are closed. To connect it again, ask here for a new pairing command (or send \`/agent pair\`) and run it on that machine.`,
    justNow: "just now",
    daysAgo: (p: { n: number }) => `${String(p.n)} d ago`,
    hoursAgo: (p: { n: number }) => `${String(p.n)} h ago`,
    minutesAgo: (p: { n: number }) => `${String(p.n)} min ago`,
    yourAgents: "Your agents",
    yourSessions: "Your sessions",
    online: "online",
    offline: "offline",
    offlineSince: (p: { stamp: string }) => `offline, last seen ${p.stamp}`,
    machineLine: (p: { name: string; state: string }) => `**${p.name}** (${p.state})`,
    noAgentReported: "no agent reported yet",
    startOneText:
      "Start one with `/agent new AGENT PATH`, for example `/agent new codex /home/me/repo`. A machine that is offline cannot take new work until its connector runs again: ",
    attached: "attached",
    statusActive: "active",
    statusClosed: "closed",
    aMachine: "a machine",
    factsSep: ", ",
    noSessionsText: "You have no remote sessions yet. Start one with `/agent new AGENT PATH`.",
    sessionLineText: (p: { cwd: string; facts: string; host: string; n: number; who: string }) =>
      `${String(p.n)}. ${p.who} on ${p.host} - \`${p.cwd}\` (${p.facts})`,
    goBackText: "Go back to one with `/agent attach N`.",
    sessionLine: (p: { facts: string; n: number; what: string }) =>
      `${String(p.n)}. ${p.what}${p.facts ? ` (${p.facts})` : ""}`,
    approval: "Approval",
    askMe: "Ask me for approval",
    noApproval: "No approval (unattended)",
    untitled: "Untitled conversation",
    takeOver: "Take over",
    takeOverConfirm: "Take over…",
    exitItFirst: "⏸ Still open in a terminal - exit it first.",
    earlierSessions: (p: { n: number }) => `Earlier sessions (${String(p.n)})`,
    earlierTitle: (p: { machine: string }) => `Earlier sessions on ${p.machine}`,
    olderSessions: (p: { n: number }) => `${String(p.n)} older sessions not shown.`,
    moreTerminals: (p: { n: number }) => `${String(p.n)} more open in a terminal: under Earlier sessions.`,
    moreWaiting: (p: { n: number }) => `${String(p.n)} more waiting for your approval: under Earlier sessions.`,
    folder: "Folder",
    subfolder: "Subfolder (optional)",
    subfolderExample: "for example src/app",
    folderOnMachine: "Folder on the machine",
    newSession: "New session",
    noTerminalOpen: "No terminal session is open.",
    noOtherTerminalOpen: "No other terminal session is open.",
    cannotTellOpen: "Cannot tell right now which sessions are open in a terminal: tap Refresh in a moment.",
    moreAgent: (p: { n: number }) => `${String(p.n)} more agent not shown: use \`/agent new AGENT PATH\`.`,
    moreAgents: (p: { n: number }) => `${String(p.n)} more agents not shown: use \`/agent new AGENT PATH\`.`,
    detach: "Detach",
    attach: "Attach",
    close: "Close",
    disconnectTerminal: "Disconnect (the terminal keeps it)",
    hide: "Hide",
    hideThese: (p: { n: number }) => `Hide these ${String(p.n)} earlier conversations`,
    hiddenCount: (p: { n: number }) => `${String(p.n)} conversations hidden (nothing deleted).`,
    showHidden: "Show hidden sessions",
    unhide: "Unhide",
    unhideAll: "Unhide all",
    backToList: "Back to the list",
    hiddenTitle: (p: { machine: string }) => `Hidden sessions on ${p.machine}`,
    nothingHidden: "Nothing is hidden on this machine.",
    hidN: (p: { n: number }) =>
      `Hid ${String(p.n)} conversations (nothing deleted; tap Show hidden sessions to bring them back).`,
    hideLive: (p: { title: string }) =>
      `“${p.title}” is open in a process there, so it is not hidden (it can only be disconnected).`,
    unhidN: (p: { n: number }) => `Showing ${String(p.n)} conversations again.`,
    newConversation: "New session",
    terminalGroup: "Also open in a terminal:",
    idleGroup: "Earlier conversations (no process runs them; take one over to go on here):",
    unknownGroup: "Not sure whether still open:",
    oneShotGroup: "Runs of a single prompt (no terminal):",
    stillRunning: "still running",
    noActiveSessions: "You have no active remote sessions. Send /agents to start one.",
    typingWorks: "Typing works too: /help lists the commands.",
    refresh: "Refresh",
    allAgents: "All agents",
    connectNewMachine: "Connect a new machine",
    noSessionYet: (p: { ref: string }) => `${p.ref} has no session yet. Start one with \`/agent new ${p.ref} PATH\`.`,
    takeOverTitle: "Take over the conversation from the terminal?",
    takeOverWhat: (p: { ref: string }) =>
      `It is open in a terminal on that machine. Taking it over first ends that terminal's process for it (a turn running there stops), then carries on with the same conversation here, with everything said so far. To go back to the terminal later, close the session here and run \`claude --resume ${p.ref}\` there: what you said on the phone is in it.`,
    oneSide: "Only one side can write to a conversation at a time.",
    takeOverOk: "Take over",
    cancel: "Cancel",
    waitingForYouMark: (p: { mark: string }) => `${p.mark} **Waiting for you**`,
    waitingWhy: (p: { why: string }) => ` (${p.why})`,
    workingMark: (p: { mark: string }) => `${p.mark} Working · `,
    phaseIdle: "idle; what you send goes to it",
    phaseWorking: "working",
    phaseStarting: "starting",
    phaseOffline: "the machine is offline; nothing can be sent",
    phaseWatching: "read-only: it is in use in a terminal, so you can only watch its output here",
    botLine: (p: { bot: string }) =>
      `To talk to ${p.bot}: start the message with @${p.bot}, or use a ${p.bot} / command. Requests sent on your behalf by your coordinator are handled by ${p.bot} too and never go to this session.`,
    readOnly:
      "It is in use in a terminal, so you can only watch; your message was not sent. To send from here without disturbing the terminal, open the conversation in tmux (this machine's connector needs 0.1.9 or newer), then tap Connect (the terminal keeps working) in the sessions list: messages are typed into that terminal.",
    readOnlyRun:
      "It is a run of a single prompt that has not ended yet, so you can only watch; your message was not sent. Once it has ended, send /agents and take it over under Earlier sessions to go on with it here.",
    readOnlyTakeoverTail: " Take over… on the status card also works, but it ends the terminal's session for it.",
    typedInTerminal: (p: { quoted: string }) => `🖥 **Typed in the terminal:**

${p.quoted}`,
    /** What a message that showed a prompt typed in the terminal is changed to when the terminal took the prompt back and the chat cannot delete it. */
    typedTakenBack: "🖥 _Taken back in the terminal._",
    shareConnect: "Connect (the terminal keeps working)",
    shareWatch: "Watch only (the terminal keeps working)",
    watchRun: "Watch only",
    shareNoteTyped:
      "Open in a terminal: once connected, what you send here is typed into that terminal, and its replies and what is typed there show up here; the terminal keeps working, and you can leave at any time",
    shareNoteNoTmux:
      "Open in a terminal: a message from here cannot be typed into it now, so you can watch. To send from here, open the conversation in tmux, and in that one terminal only",
    shareNoteOld:
      "Open in a terminal: this machine's connector cannot type into a terminal yet (it needs 0.1.9 or newer), so you can watch",
    terminalClosed: (p: { bot: string }) =>
      `The conversation was closed in the terminal, so the watch is over and your messages go to ${p.bot} again. Switch to it again to carry on with it.`,
    switched: (p: { where: string }) => `—— Now: ${p.where} ——`,
    recoveredWhere: (p: { host: string; label: string }) => `${p.label} on ${p.host}`,
    recoveredContinuing: (p: { where: string }) =>
      `✅ Recovered: the connector of ${p.where} restarted; it is going on from where it stopped, and what was waiting for your approval comes back as a new card.`,
    recoveredInterrupted: (p: { where: string }) =>
      `✅ Recovered: the connector of ${p.where} restarted and cut the last turn short; the session is still there, send "continue" to have it go on.`,
    recoveredTyped: (p: { where: string }) =>
      `✅ Recovered: the connector of ${p.where} restarted and stopped following what you sent. The terminal may still be running it: check the terminal before you send it again.`,
    recovered: (p: { where: string }) =>
      `✅ Recovered: the connector of ${p.where} restarted; the session is connected again, just keep writing.`,
    back: "—— Back to the assistant ——",
    leftRunning: "That turn goes on on the machine, uninterrupted; this chat no longer receives its output.",
    leftRunningTerminal: "That turn goes on in the terminal, uninterrupted; this chat no longer receives its output.",
    leftQueued:
      "Your last message was still waiting and had not been typed into the terminal. It will still be typed there when the terminal is free and run there; this chat no longer receives its output.",
    leftWithdrawn:
      "Your last message was still waiting and had not been typed into the terminal: it was taken back and will not be sent (had it been typed there at this very moment, it runs there as usual).",
    titleWatching: (p: { where: string }) => `Watching ${p.where} (read-only)`,
    titleExisting: (p: { named: string }) => `In your existing conversation “${p.named}”`,
    titleConnected: (p: { where: string }) => `Connected to ${p.where}`,
    titleDetached: "Back to the assistant",
    titleEnded: "The session has ended; back to the assistant",
    lastSession: (p: { where: string }) => `Last session: ${p.where}`,
    modeSuffix: (p: { mode: string }) => ` · mode ${p.mode}`,
    status: "Status: ",
    updated: (p: { stamp: string }) => `Updated ${p.stamp}`,
    goBackToIt: "Go back to it",
    sessions: "Sessions",
    switch: "Switch",
    backToAssistant: "Back to assistant",
    /** The session's own turn, never the assistant's (that is `/stop`). */
    stop: "Stop the session's turn",
    stopTerminal: "Stop the session's turn (interrupts the terminal)",
    mode: "Mode",
    runOnMachine: (p: { fix: string }) => `: on that machine run \`${p.fix}\``,
    fixWords: (p: { fix: string }) => `. Fix: ${p.fix}`,
    moreProblems: (p: { n: number }) => `${String(p.n)} more: run \`claw-connector doctor\` on that machine`,
    nWaiting: (p: { mark: string; n: number }) => `${p.mark} ${String(p.n)} waiting for you`,
    noAgentReportedShort: "no agent reported yet",
    waitingApprovalMark: (p: { mark: string }) => `${p.mark} **Waiting for your approval** · `,
    current: " (current)",
    switchToIt: "Switch to it",
    terminalOnly: "Open in a terminal: it can only be used there for now",
    noSession: "no session",
    backButton: "Back",
    whichMode: "Which mode?",
    unattendedSuffix: " (unattended)",
    setMode: "Set mode",
    whichAgent: (p: { host: string }) => `Which agent on ${p.host}?`,
    worksIn: (p: { path: string }) => `It will work in ${p.path}.`,
    moreNotShown: (p: { n: number }) => `${String(p.n)} more not shown: send /agents.`,
    unsolicitedTyped: (p: { label: string }) => `**${p.label}**, replying to what was typed in the terminal:`,
    unsolicitedOwn: (p: { label: string }) => `**${p.label}**, on its own:`,
    unattendedNote: "Unattended: runs without asking for approval",
    noAsk: (p: { name: string }) =>
      `⚠️ This terminal is in ${p.name} mode: what you send from here runs at once, with no approval card.`,
    dialogAsks: (p: { what: string }) => `${DIALOG_WAITS.en} It asks: ${p.what}`,
    dialogAsksBare: DIALOG_WAITS.en,
    rowUnreadable:
      "ℹ️ Claude Code's session record for this terminal cannot be read, so the connector recognizes the session only by the name on its input box, and a confirmation on the screen hides it. Exit Claude Code there and reopen this conversation with `claude --resume`: then it is recognized reliably.",
    noTextOutput: "Done. There was no text output.",
    answerShortened: "\n\n... (shortened: ask the agent to continue, or read the rest on your machine)",
    answerStartCut: "(shortened: what the agent wrote before this is on your machine)\n\n",
    pairBody: (p: {
      command: string;
      minutes: string;
    }) => `On the machine you want to connect, open a terminal in the folder the agents may work in and run this one line (it works once, within ${p.minutes} minutes):

\`\`\`
${p.command}
\`\`\`

It installs the connector, pairs the machine with you and keeps it running. I will tell you here when it is connected.`,
  },
  zh: {
    liveHeader: (p) => `正在处理（${p.label}）…`,
    aStep: "一个步骤",
    stepFailed: (p) => `⚠️ ${p.title} 失败了，继续执行`,
    stepDone: (p) => `✓ ${p.title} · 思考中…`,
    stepsSoFar: (p) => `已做：${p.steps}`,
    noLongerShown: "不再在这里显示进展。",
    anAction: "一个操作",
    approvalNeeded: (p) => `需要批准：${p.tool}`,
    agentOnHost: (p) => `${p.host} 上的 ${p.agent}`,
    theAgent: "这个 agent",
    asksPermission: (p) => `${p.who} 请求权限。`,
    asksPermissionKind: (p) => `${p.who} 请求权限（${p.kind}）。`,
    validUntil: (p) => `${p.until}（${p.zone}）前有效，过时自动拒绝。`,
    seatNeedsApproval: (p) => `${p.seat} 需要你批准`,
    stillWaiting: (p) => `还在等你批准，最晚到 ${p.until}（${p.zone}）。`,
    alwaysChanges: "选“始终允许”会改变这个 agent 以后在你机器上能做的事，不只是这一次。",
    needsApproval: "需要你批准",
    waitsForYou: (p) => `${p.who} 在等你：${p.about}`,
    alwaysOption: (p) => `始终：${p.name}`,
    allowOnce: "允许一次",
    allowAlways: "始终允许",
    rejectOnce: "拒绝",
    rejectAlways: "始终拒绝",
    allowedOnce: "已允许一次",
    allowedAlways: "已设为始终允许",
    rejectedOnce: "已拒绝",
    rejectedAlways: "已设为始终拒绝",
    decidedByYou: (p) => `${p.verdict}（你，${p.at}）`,
    disconnect: "断开",
    keepIt: "保留",
    disconnectTitle: (p) => `断开 ${p.host}？`,
    disconnectAgain:
      "它上面的 agent 会在一分钟内停止，会话会关闭。之后要再连，发 `/agent pair`（或说“连接我的开发环境”）拿一行命令；用登录方式连的机器也可以在那台机器上运行：",
    disconnected: (p) =>
      `已断开 ${p.host}。它上面的 agent 会在一分钟内停止，会话已关闭。要再连，发 \`/agent pair\`（或说“连接我的开发环境”）拿一行命令，或在那台机器上运行 \`${p.login}\`。`,
    disconnectAgainPaired:
      "它上面的 agent 会在一分钟内停止，会话会关闭。之后要再连，在这里说“连接我的开发环境”（或发 `/agent pair`），拿一行配对命令到那台机器上运行。",
    disconnectedPaired: (p) =>
      `已断开 ${p.host}。它上面的 agent 会在一分钟内停止，会话已关闭。要再连，在这里说“连接我的开发环境”（或发 \`/agent pair\`），拿一行配对命令到那台机器上运行。`,
    justNow: "刚刚",
    daysAgo: (p) => `${String(p.n)} 天前`,
    hoursAgo: (p) => `${String(p.n)} 小时前`,
    minutesAgo: (p) => `${String(p.n)} 分钟前`,
    yourAgents: "你的 agent",
    yourSessions: "你的会话",
    online: "在线",
    offline: "离线",
    offlineSince: (p) => `离线，最后在线 ${p.stamp}`,
    machineLine: (p) => `**${p.name}**（${p.state}）`,
    noAgentReported: "还没有报告任何 agent",
    startOneText:
      "用 `/agent new AGENT PATH` 开一个，例如 `/agent new codex /home/me/repo`。离线的机器要等它的连接器重新运行后才能接新任务：",
    attached: "已接入",
    statusActive: "活跃",
    statusClosed: "已关闭",
    aMachine: "一台机器",
    factsSep: "，",
    noSessionsText: "你还没有远程会话。用 `/agent new AGENT PATH` 开一个。",
    sessionLineText: (p) => `${String(p.n)}. ${p.host} 上的 ${p.who} - \`${p.cwd}\`（${p.facts}）`,
    goBackText: "用 `/agent attach N` 回到其中一个。",
    sessionLine: (p) => `${String(p.n)}. ${p.what}${p.facts ? `（${p.facts}）` : ""}`,
    approval: "审批",
    askMe: "执行前问我",
    noApproval: "不用批准（无人值守）",
    untitled: "未命名对话",
    takeOver: "接管",
    takeOverConfirm: "接管…",
    exitItFirst: "⏸ 还在终端里开着，先在终端里退出它。",
    earlierSessions: (p) => `较早的会话（${String(p.n)}）`,
    earlierTitle: (p) => `${p.machine} 上较早的会话`,
    olderSessions: (p) => `还有 ${String(p.n)} 个较早的会话没列出。`,
    moreTerminals: (p) => `还有 ${String(p.n)} 个终端开着的会话，在“较早的会话”里。`,
    moreWaiting: (p) => `还有 ${String(p.n)} 个等你批准的会话，在“较早的会话”里。`,
    folder: "目录",
    subfolder: "子目录（可选）",
    subfolderExample: "例如 src/app",
    folderOnMachine: "机器上的目录",
    newSession: "新会话",
    noTerminalOpen: "现在没有开着的终端会话。",
    noOtherTerminalOpen: "没有其他开着的终端会话。",
    cannotTellOpen: "暂时看不出哪些会话还开着，过一会儿点「刷新」再看。",
    moreAgent: (p) => `还有 ${String(p.n)} 个 agent 没列出：用 \`/agent new AGENT PATH\`。`,
    moreAgents: (p) => `还有 ${String(p.n)} 个 agent 没列出：用 \`/agent new AGENT PATH\`。`,
    detach: "断开接入",
    attach: "接入",
    close: "关闭",
    disconnectTerminal: "断开（终端照常用）",
    hide: "隐藏",
    hideThese: (p) => `隐藏这 ${String(p.n)} 段历史对话`,
    hiddenCount: (p) => `已隐藏 ${String(p.n)} 段对话（不删除）。`,
    showHidden: "显示隐藏的会话",
    unhide: "取消隐藏",
    unhideAll: "全部取消隐藏",
    backToList: "返回列表",
    hiddenTitle: (p) => `${p.machine} 上隐藏的会话`,
    nothingHidden: "这台机器上没有隐藏的会话。",
    hidN: (p) => `已隐藏 ${String(p.n)} 段对话（不删除；点「显示隐藏的会话」可以恢复）。`,
    hideLive: (p) => `「${p.title}」有进程在跑，不能隐藏（只能断开）。`,
    unhidN: (p) => `已恢复显示 ${String(p.n)} 段对话。`,
    newConversation: "新会话",
    terminalGroup: "也在终端里开着：",
    idleGroup: "历史对话（没有进程在跑，接管后在这里接着聊）：",
    unknownGroup: "拿不准是否还开着：",
    oneShotGroup: "一次性运行（不是终端会话）：",
    stillRunning: "还在运行",
    noActiveSessions: "你没有活跃的远程会话。发 /agents 开一个。",
    typingWorks: "也可以直接打字：发 /help 查看所有命令。",
    refresh: "刷新",
    allAgents: "全部 agent",
    connectNewMachine: "连接新机器",
    noSessionYet: (p) => `${p.ref} 还没有会话。用 \`/agent new ${p.ref} PATH\` 开一个。`,
    takeOverTitle: "接管终端里的会话？",
    takeOverWhat: (p) =>
      `它现在在这台机器的终端里开着。接管会先结束终端里的这个会话进程（终端里正在进行的那一轮会中断），然后在这里接着同一个会话往下聊，之前的对话都在。之后要回终端，在这里关掉会话，再在终端里用 \`claude --resume ${p.ref}\` 接回，手机上的对话也在里面。`,
    oneSide: "两边不能同时写同一个会话，所以只能二选一。",
    takeOverOk: "确认接管",
    cancel: "取消",
    waitingForYouMark: (p) => `${p.mark} **等你**`,
    waitingWhy: (p) => `（${p.why}）`,
    workingMark: (p) => `${p.mark} 正在做 · `,
    phaseIdle: "空闲，发消息就会交给它",
    phaseWorking: "正在处理",
    phaseStarting: "正在启动",
    phaseOffline: "机器离线，消息发不过去",
    phaseWatching: "只读旁观：终端里正在用，这里只能看它的输出",
    botLine: (p) =>
      `要跟 ${p.bot} 说：消息以 @${p.bot} 开头，或用 ${p.bot} 的 / 命令；协调者代发的请求也由 ${p.bot} 处理，不会发给这个会话。`,
    readOnly:
      "终端里正在用，这里只能看，你的消息没有发出去。要在手机上发消息又不影响终端：在 tmux 里打开这个会话（这台机器的连接器要 0.1.9 或更新），再到会话列表里点「连上（终端照常用）」，消息会打进那个终端。",
    readOnlyRun:
      "这是一次性运行，还没结束，这里只能看，你的消息没有发出去。等它结束，发 /agents，在「较早的会话」里接管它，就能在这里接着聊。",
    readOnlyTakeoverTail: "状态卡上的「接管…」也能用，但它会结束终端里的这个会话。",
    typedInTerminal: (p) => `🖥 **终端里输入：**

${p.quoted}`,
    typedTakenBack: "🖥 _终端里已撤回。_",
    shareConnect: "连上（终端照常用）",
    shareWatch: "只看（终端照常用）",
    watchRun: "只看",
    shareNoteTyped:
      "终端里正在用：连上后，你在这里发的消息会作为输入打进那个终端，回复和终端里敲的内容都会出现在这里；终端照常用，随时可以断开",
    shareNoteNoTmux:
      "终端里正在用：这里发的消息现在打不进那个终端，只能看。要能发：在 tmux 里打开这个会话，并且只在这一个终端里开着它",
    shareNoteOld: "终端里正在用：这台机器的连接器还不能往终端里输入（需要 0.1.9 或更新），现在只能看",
    terminalClosed: (p) => `终端里的会话已经退出，旁观结束，你的消息回到 ${p.bot}。要接着用它，再切过去就行。`,
    switched: (p) => `—— 现在是 ${p.where} ——`,
    recoveredWhere: (p) => `${p.host} 上的 ${p.label}`,
    recoveredContinuing: (p) =>
      `✅ 已恢复：${p.where} 的连接器重启过，正在从断点接着做；刚才等你批准的操作会重新发一张卡。`,
    recoveredInterrupted: (p) =>
      `✅ 已恢复：${p.where} 的连接器重启过，刚才那一轮被打断了；会话还在，发「继续」让它接着做。`,
    recoveredTyped: (p) =>
      `✅ 已恢复：${p.where} 的连接器重启过，发进终端的消息没能跟到结束。终端里可能还在执行，重发前先看终端。`,
    recovered: (p) => `✅ 已恢复：${p.where} 的连接器重启过，会话已重新接上，接着发消息就行。`,
    back: "—— 已回到助理 ——",
    leftRunning: "这一轮还在机器上接着跑，没有被打断；手机不再接收它的输出。",
    leftRunningTerminal: "这一轮还在终端里接着跑，没有被打断；手机不再接收它的输出。",
    leftQueued:
      "你刚才那条消息还在排队，没打进终端。断开后它仍会在终端空闲时打进去、在终端里运行，手机不再收到它的输出。",
    leftWithdrawn:
      "你刚才那条消息还在排队、没打进终端，已撤回，不会再发出（若它恰好在这一刻打进了终端，就在终端里照常运行）。",
    titleWatching: (p) => `只读旁观 ${p.where}`,
    titleExisting: (p) => `已接入已有会话「${p.named}」`,
    titleConnected: (p) => `已连到 ${p.where}`,
    titleDetached: "已回到助理",
    titleEnded: "会话已结束，已回到助理",
    lastSession: (p) => `上次的会话：${p.where}`,
    modeSuffix: (p) => ` · 模式 ${p.mode}`,
    status: "状态：",
    updated: (p) => `更新于 ${p.stamp}`,
    goBackToIt: "切回这个会话",
    sessions: "会话列表",
    switch: "切换会话",
    backToAssistant: "回到助理",
    stop: "停止会话当前任务",
    stopTerminal: "停止会话当前任务（会打断终端）",
    mode: "模式",
    runOnMachine: (p) => `：在那台机器上运行 \`${p.fix}\``,
    fixWords: (p) => `。修复：${p.fix}`,
    moreProblems: (p) => `还有 ${String(p.n)} 个问题：在那台机器上运行 \`claw-connector doctor\``,
    nWaiting: (p) => `${p.mark} 有 ${String(p.n)} 个会话在等你`,
    noAgentReportedShort: "还没有报告 agent",
    waitingApprovalMark: (p) => `${p.mark} **等你批准** · `,
    current: "（当前）",
    switchToIt: "切到它",
    terminalOnly: "终端里正在用，暂时只能在终端操作",
    noSession: "没有会话",
    backButton: "返回",
    whichMode: "选哪个模式？",
    unattendedSuffix: "（无人值守）",
    setMode: "设置模式",
    whichAgent: (p) => `用 ${p.host} 上的哪个 agent？`,
    worksIn: (p) => `它会在 ${p.path} 里工作。`,
    moreNotShown: (p) => `还有 ${String(p.n)} 个没列出：发 /agents。`,
    unsolicitedTyped: (p) => `**${p.label}**，回复终端里的输入：`,
    unsolicitedOwn: (p) => `**${p.label}**，自己说的：`,
    unattendedNote: "⚠️ 无人值守：执行前不会请求批准",
    noAsk: (p) => `⚠️ 这个终端是 ${p.name} 模式：手机发的指令会直接执行，不会再弹审批卡。`,
    dialogAsks: (p) => `${DIALOG_WAITS.zh}它问的是：${p.what}`,
    dialogAsksBare: DIALOG_WAITS.zh,
    rowUnreadable:
      "ℹ️ 这个终端里 Claude Code 的会话登记读不出来，连接器只能靠输入框上的会话名认出它，终端弹出确认时就认不出了。在终端里退出 Claude Code，再用 `claude --resume` 重新打开这段会话，之后就能稳定识别。",
    noTextOutput: "完成了，没有文字输出。",
    answerShortened: "\n\n……（已截断：让 agent 接着说，或在你的机器上看其余部分）",
    answerStartCut: "（已截断：agent 在这之前写的内容，可在你的机器上看）\n\n",
    pairBody: (
      p,
    ) => `在要连接的机器上打开终端，进入 agent 可以工作的目录，运行下面这一行（${p.minutes} 分钟内有效，只能用一次）：

\`\`\`
${p.command}
\`\`\`

它会安装连接器、把这台机器配对到你名下并在后台常驻。连上后我会在这里告诉你，之后就可以直接让它干活了。`,
  },
});

/** What a connector's own check found wrong, by its problem code. */
export const remoteHealthText = defineCatalog({
  en: {
    agentNotSignedIn: (p: { agent: string }) => `${p.agent} is not signed in`,
    agentCliMissing: (p: { agent: string }) => `${p.agent}'s program is not on PATH`,
    servicePathMissing: (p: { agent: string }) => `the service's PATH does not find ${p.agent}'s program`,
    rootNotWritable: (p: { agent: string }) => `${p.agent}'s folder cannot be written`,
    rootMissing: (p: { agent: string }) => `${p.agent}'s folder does not exist`,
    nodeTooOld: "Node.js is too old (22 or newer is needed)",
    proxyMismatch: "the proxy variables disagree (upper and lower case differ)",
    proxyInvalid: "a proxy variable is not a URL",
    noService: "the connector is not a service: it will not come back by itself after it dies or the machine restarts",
    lingerOff: "the systemd user service stops when you log out",
    keepaliveNotScheduled: "nothing calls the keep-alive script: after a restart it stays offline",
  },
  zh: {
    agentNotSignedIn: (p) => `${p.agent} 未登录`,
    agentCliMissing: (p) => `${p.agent} 的程序不在 PATH 上`,
    servicePathMissing: (p) => `服务的 PATH 找不到 ${p.agent} 的程序`,
    rootNotWritable: (p) => `${p.agent} 的工作目录不可写`,
    rootMissing: (p) => `${p.agent} 的工作目录不存在`,
    nodeTooOld: "Node.js 版本太旧（需要 22 或更新）",
    proxyMismatch: "代理变量不一致（大小写两套设成了不同的值）",
    proxyInvalid: "代理变量不是合法的 URL",
    noService: "连接器没装成服务：进程退出或机器重启后不会自动上线",
    lingerOff: "退出登录后 systemd 用户服务会停",
    keepaliveNotScheduled: "没有任何东西在定时调用保活脚本：机器重启后不会自动上线",
  },
});

/**
 * What a message for a terminal's conversation waits for, by the connector's reason: one short line each, so that a phone shows all
 * of it in the floating status (WAIT_LINE_MAX_ZH / WAIT_LINE_MAX_EN in remote/lines.ts, the "⏳ " included).
 */
export const remoteQueuedText = defineCatalog({
  en: {
    terminalWorking: "Session busy",
    terminalWaiting: "Needs confirm",
    terminalDialog: "Confirm there",
    terminalTyping: "Box in use",
    terminalScrolled: "Scrolled back",
    other: "Waiting",
  },
  zh: {
    terminalWorking: "会话正忙",
    terminalWaiting: "待确认",
    terminalDialog: "等你确认",
    terminalTyping: "输入框忙",
    terminalScrolled: "回滚中",
    other: "等终端",
  },
});

/** What a tap on the disconnect card came to. */
export const remoteOffText = defineCatalog({
  en: {
    inactive: "That button is not active any more.",
    kept: "OK. Nothing was disconnected.",
    gone: "That machine is already disconnected.",
    nothing: " Nothing was disconnected.",
  },
  zh: {
    inactive: "这个按钮已经失效了。",
    kept: "好的，没有断开任何机器。",
    gone: "这台机器已经断开了。",
    nothing: " 没有断开任何机器。",
  },
});

/** How a turn stopped, other than a plain end. */
export const remoteStopText = defineCatalog({
  en: {
    cancelled: "Stopped.",
    maxTokens: "The agent stopped because it reached its output limit.",
    maxTurnRequests: "The agent stopped because it reached its limit of steps for one turn.",
    refusal: "The agent declined to continue.",
  },
  zh: {
    cancelled: "已停止。",
    maxTokens: "agent 的输出到了上限，停下了。",
    maxTurnRequests: "agent 这一轮的步骤数到了上限，停下了。",
    refusal: "agent 拒绝继续。",
  },
});
