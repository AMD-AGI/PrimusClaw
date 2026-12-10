// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a person is told when GitHub refused the GitHub connection they made with `/github bind` (Claw answers a review asked of them
 * `reviewer_credential_refused`): that it is not an outage, and the fixed steps that mend it. The steps are written here once, in both
 * languages, so that nothing has to guess them: the connection is the device-flow authorization of GitHub's own command-line client, whose
 * authorization page names the application "GitHub CLI" (there is no application of ours to look for), and a personal access token is not
 * what reviews read with. Said to the person whose connection it is, in their own chat (`review/service/notices.ts`); where it is sent
 * their language is not known, so both are.
 */

import { defineCatalog } from "./catalog.js";

/** The organization the steps name when Claw does not say which one owns the pull request. */
export const DEFAULT_ORG = "AMD-AGI";

const enStatus = (status: number | null): string => (status === null ? "" : ` (HTTP ${String(status)})`);
const zhStatus = (status: number | null): string => (status === null ? "" : `（HTTP ${String(status)}）`);

export const credentialRefusedText = defineCatalog({
  en: {
    /** A colleague asked me to review as the person; `asker`: who. */
    asked: (p: { asker: string; pulls: string; status: number | null }) =>
      `${p.asker} asked me to review and merge ${p.pulls} as you, but GitHub refused your GitHub connection${enStatus(p.status)}, so I did nothing. ` +
      "This is not a GitHub outage: asking again will not help until it is fixed.",
    /** The person asked for a review as themselves. */
    own: (p: { pulls: string; status: number | null }) =>
      `GitHub refused your GitHub connection${enStatus(p.status)}, so I could not read ${p.pulls} as you and did nothing. ` +
      "This is not a GitHub outage: asking again will not help until it is fixed.",
    steps: (p: { org: string }) =>
      "To fix it:\n" +
      "1. Reconnect GitHub: send `/github bind` here (if I say GitHub is already connected, send `/github unbind` first, then `/github bind`) " +
      'and approve the code on GitHub\'s page. The page names the application "GitHub CLI"; that is expected. ' +
      "`/github unbind` also turns auto-merge off: if it was on, send `/github auto-merge on` again once GitHub is connected.\n" +
      `2. On that GitHub page, if ${p.org} is listed under organization SSO, click Authorize next to ${p.org}.\n\n` +
      `Only when GitHub refused with HTTP 403 because of organization SSO, this also works without reconnecting: on github.com open Settings > Applications > Authorized OAuth Apps > GitHub CLI > Organization access and grant ${p.org}. ` +
      "After HTTP 401 (the connection was revoked or has run out), only reconnecting mends it.\n\n" +
      "A personal access token does not work for this: only the connection made with `/github bind` is used.",
  },
  zh: {
    asked: (p) =>
      `${p.asker} 请我以你的名义 review 合入 ${p.pulls}，但 GitHub 拒绝了你连接的 GitHub 授权${zhStatus(p.status)}，所以我没有做任何事。` +
      "这不是 GitHub 故障，重试没有用，要先修好授权。",
    own: (p) =>
      `GitHub 拒绝了你连接的 GitHub 授权${zhStatus(p.status)}，我没法以你的身份读取 ${p.pulls}，所以没有做任何事。` +
      "这不是 GitHub 故障，重试没有用，要先修好授权。",
    steps: (p) =>
      "修复步骤：\n" +
      "1. 重新连接 GitHub：在这里发 `/github bind`（如果我说 GitHub 已经连接，先发 `/github unbind`，再发 `/github bind`），到 GitHub 页面批准代码。" +
      "页面上的应用名是 “GitHub CLI”，这是正常的。`/github unbind` 会同时关掉自动合入：如果原来开着，连接好后再发一次 `/github auto-merge on`。\n" +
      `2. 在那个 GitHub 页面上，如果组织 SSO 下列出了 ${p.org}，点 ${p.org} 旁边的 Authorize。\n\n` +
      `只有在 GitHub 因组织 SSO 返回 HTTP 403 时，才可以不重新连接：在 github.com 打开 Settings > Applications > Authorized OAuth Apps > GitHub CLI > Organization access，给 ${p.org} 授权（Grant）。` +
      "如果是 HTTP 401（授权已被撤销或过期），只能重新连接。\n\n" +
      "个人访问令牌（PAT）在这里不起作用：只使用 `/github bind` 建立的连接。",
  },
});

/** What the person is told, in both languages: why nothing was done, then the steps that mend it. */
export function credentialRefusedNotice(p: {
  /** The colleague who asked (the name may be empty); null when the person asked for a review as themselves. */
  readonly asker: string | null;
  readonly pulls: string;
  readonly status: number | null;
  readonly org: string;
}): string {
  const [en, zh] = (["en", "zh"] as const).map((lang) => {
    const t = credentialRefusedText.in(lang);
    const asker = p.asker === null ? null : p.asker || (lang === "en" ? "A colleague" : "有同事");
    const why =
      asker === null
        ? t.own({ pulls: p.pulls, status: p.status })
        : t.asked({ asker, pulls: p.pulls, status: p.status });
    return `${why}\n\n${t.steps({ org: p.org })}`;
  });
  return `${en ?? ""}\n\n${zh ?? ""}`;
}
