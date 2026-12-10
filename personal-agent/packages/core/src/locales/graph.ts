// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { defineCatalog } from "./catalog.js";

/**
 * Signing in to the chat app's own platform, where the deployment lets the bot act as the person (Teams: Microsoft Graph,
 * through the Bot Framework token service): the sign-in card, its outcomes, and signing out. Every word says what the code
 * does: it fetches the sign-in from the token service each time it needs it, and never keeps it.
 */
export const graphText = defineCatalog({
  en: {
    cardText:
      "Sign in with your Microsoft account. Your sign-in stays with Microsoft's sign-in service: " +
      "I ask it for your token only when I need it. To sign out, send /graph signout.",
    cardTextFile:
      "To read the files you forwarded, sign in with your Microsoft account. I read the forwarded message and its " +
      "files as you, and nothing else. I carry on with your message once you have signed in; if I am restarted before " +
      "then, forward it again.",
    signInButton: "Sign in",
    signedInReading: "You are signed in with Microsoft. I am reading what you forwarded now.",
    signedInExpired:
      "You are signed in with Microsoft. The message you forwarded waited more than ten minutes and is gone: forward it again.",
    alreadySignedIn: "You are signed in with Microsoft. To sign out, send /graph signout.",
    signedIn: "You are signed in with Microsoft. To sign out, send /graph signout.",
    signInFailed: "The Microsoft sign-in did not complete. Send /graph signin to try again.",
    signedOut: "You are signed out of Microsoft: I will not act as you there until you sign in again.",
    signOutFailed:
      "I could not sign you out just now. Send /graph signout again; you can also remove my access in the app " +
      "permissions of your Microsoft account.",
    signInStatusUnknown: "I could not reach Microsoft's sign-in service just now. Try again in a minute.",
    signInMissingPermission:
      "You are signed in with Microsoft, but the sign-in lacks a permission I need (User.Read), so I cannot use it. " +
      "Tell whoever runs me: the Microsoft connection has to grant User.Read.",
    holdFull:
      "Too many people are waiting to sign in with Microsoft just now, so I could not keep your forwarded message until " +
      "you sign in. I went on without its files: try again in a few minutes.",
    holdOwnFull:
      "Several of your forwarded messages are already waiting for you to sign in with Microsoft, so I could not keep this " +
      "one too. I went on without its files: sign in (send /graph signin), then forward it again.",
    inOneToOne: "Microsoft sign-in is done in a 1:1 chat with me: open one and send /graph signin.",
    unlinkSignedOut: " Your Microsoft sign-in was cleared too.",
    unlinkNotSignedOut: " I could not clear your Microsoft sign-in; send /graph signout to try again.",
  },
  zh: {
    cardText:
      "请用你的 Microsoft 账号登录。你的登录凭据留在 Microsoft 的登录服务里：我只在需要时才向它取。" +
      "要退出登录，发 /graph signout。",
    cardTextFile:
      "要读取你转发的文件，请用 Microsoft 账号登录。我以你的身份读取转发的那条消息和它的文件，不读别的。登录后我会接着处理你的消息；如果这期间我重启了，请再转发一次。",
    signInButton: "登录",
    signedInReading: "你已用 Microsoft 登录。我现在读取你转发的内容。",
    signedInExpired: "你已用 Microsoft 登录。你转发的那条消息等了超过十分钟，已经丢弃：请再转发一次。",
    alreadySignedIn: "你已用 Microsoft 登录。要退出登录，发 /graph signout。",
    signedIn: "你已用 Microsoft 登录。要退出登录，发 /graph signout。",
    signInFailed: "Microsoft 登录没有完成。发 /graph signin 重试。",
    signedOut: "你已退出 Microsoft 登录：重新登录之前，我不会以你的身份访问 Microsoft。",
    signOutFailed:
      "我刚才没能帮你退出登录。再发一次 /graph signout；你也可以在 Microsoft 账号的应用权限里移除我的访问。",
    signInStatusUnknown: "我刚才连不上 Microsoft 的登录服务。请一分钟后再试。",
    signInMissingPermission:
      "你已用 Microsoft 登录，但这次登录缺少我需要的权限（User.Read），我没法使用它。请告诉负责运行我的人：Microsoft 连接需要授予 User.Read。",
    holdFull: "现在等待 Microsoft 登录的人太多，我没能保留你转发的消息等你登录。我已先不带文件处理它：请几分钟后再试。",
    holdOwnFull:
      "你已有好几条转发的消息在等你登录 Microsoft，我没能再保留这一条。我已先不带文件处理它：请先登录（发 /graph signin），再重新转发。",
    inOneToOne: "Microsoft 登录在和我的 1:1 聊天里完成：打开一个聊天，发 /graph signin。",
    unlinkSignedOut: " 你的 Microsoft 登录也已清除。",
    unlinkNotSignedOut: " 我没能清除你的 Microsoft 登录；发 /graph signout 重试。",
  },
});

/**
 * Help's lines about the sign-in, only where the channel offers one: that it exists, that the sign-in is fetched each time and
 * not stored, and how to revoke it. One short line each (help keeps every line short enough for a phone).
 */
export const GRAPH_HELP_LINES: Readonly<Record<"en" | "zh", readonly string[]>> = {
  en: [
    "You can sign in with your Microsoft account (/graph signin). Then I can read, as you, the files in messages you forward me.",
    "I get your sign-in from Microsoft's sign-in service each time I need it and do not store it.",
    "To revoke it, send /graph signout (/unlink clears it too), or remove my access in your Microsoft account's app permissions.",
  ],
  zh: [
    "你可以用 Microsoft 账号登录（/graph signin）。登录后，我可以以你的身份读取你转发给我的消息里的文件。",
    "每次需要时我才向 Microsoft 的登录服务取你的登录凭据，不保存。",
    "要撤销：发 /graph signout（/unlink 也会清除），或在 Microsoft 账号的应用权限里移除我的访问。",
  ],
};
