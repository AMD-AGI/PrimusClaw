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
    signInButton: "Sign in",
    alreadySignedIn: "You are signed in with Microsoft. To sign out, send /graph signout.",
    signedIn: "You are signed in with Microsoft. To sign out, send /graph signout.",
    signInFailed: "The Microsoft sign-in did not complete. Send /graph signin to try again.",
    signedOut: "You are signed out of Microsoft: I will not act as you there until you sign in again.",
    signOutFailed:
      "I could not sign you out just now. Send /graph signout again; you can also remove my access in the app " +
      "permissions of your Microsoft account.",
    signInStatusUnknown: "I could not reach Microsoft's sign-in service just now. Try again in a minute.",
    inOneToOne: "Microsoft sign-in is done in a 1:1 chat with me: open one and send /graph signin.",
    unlinkSignedOut: " Your Microsoft sign-in was cleared too.",
    unlinkNotSignedOut: " I could not clear your Microsoft sign-in; send /graph signout to try again.",
  },
  zh: {
    cardText:
      "请用你的 Microsoft 账号登录。你的登录凭据留在 Microsoft 的登录服务里：我只在需要时才向它取。" +
      "要退出登录，发 /graph signout。",
    signInButton: "登录",
    alreadySignedIn: "你已用 Microsoft 登录。要退出登录，发 /graph signout。",
    signedIn: "你已用 Microsoft 登录。要退出登录，发 /graph signout。",
    signInFailed: "Microsoft 登录没有完成。发 /graph signin 重试。",
    signedOut: "你已退出 Microsoft 登录：重新登录之前，我不会以你的身份访问 Microsoft。",
    signOutFailed:
      "我刚才没能帮你退出登录。再发一次 /graph signout；你也可以在 Microsoft 账号的应用权限里移除我的访问。",
    signInStatusUnknown: "我刚才连不上 Microsoft 的登录服务。请一分钟后再试。",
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
    "You can sign in with your Microsoft account (/graph signin).",
    "I get your sign-in from Microsoft's sign-in service each time I need it and do not store it.",
    "To revoke it, send /graph signout (/unlink clears it too), or remove my access in your Microsoft account's app permissions.",
  ],
  zh: [
    "你可以用 Microsoft 账号登录（/graph signin）。",
    "每次需要时我才向 Microsoft 的登录服务取你的登录凭据，不保存。",
    "要撤销：发 /graph signout（/unlink 也会清除），或在 Microsoft 账号的应用权限里移除我的访问。",
  ],
};
