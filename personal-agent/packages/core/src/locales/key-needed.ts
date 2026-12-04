// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a person is told when Claw refused to start their turn because it holds no API key of theirs to run it with (the 403
 * `platform_key_required`, `claw-api/platform-key.ts`): which key, why nothing started, and the steps that link one, which are
 * the console page and the `/link CODE` the person sends here.
 */

import { defineCatalog } from "./catalog.js";

export const keyNeededText = defineCatalog({
  en: {
    keyNeeded: (p: { page: string; channel: string }) =>
      "PrimusClaw has no API key of yours to run this with, so nothing was started.\n\n" +
      `To link one, open this page, sign in, and select Connect ${p.channel}:\n\n${p.page}\n\n` +
      "You will get a short code; send `/link CODE` here (valid for 10 minutes, works once). Then ask me again.",
  },
  zh: {
    keyNeeded: (p) =>
      "PrimusClaw 里还没有你的 API key，这次没有开始。\n\n" +
      `请打开这个页面，登录后选择 Connect ${p.channel}：\n\n${p.page}\n\n` +
      "你会拿到一个短码；在这里发 `/link CODE`（CODE 换成短码，10 分钟内有效，只能用一次），然后再问我一次。",
  },
});
