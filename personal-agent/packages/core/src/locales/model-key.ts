// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the person is told when Claw ended their turn because the model gateway refused their own key (the failure codes
 * `model_key_invalid` and `model_key_missing`, `claw-api/model-key.ts`): which key, that it was refused, and where to cure it. The
 * `lead*` lines go in front of an answer a backup model gave instead.
 */

import { defineCatalog } from "./catalog.js";

export const modelKeyText = defineCatalog({
  en: {
    invalid:
      "The model access key bound to your account in the LLM gateway was refused, so I could not call the model.\n\n" +
      "Update it in the LLM gateway settings in SaFE, then ask me again.",
    missing:
      "No model access key is bound to your account in the LLM gateway, so I could not call a model for you.\n\n" +
      "Add one in the LLM gateway settings in SaFE, then ask me again.",
    leadInvalid:
      "Your model access key in the LLM gateway was refused, so a backup model answered. " +
      "Update it in the LLM gateway settings in SaFE to get yours back.",
    leadMissing:
      "No model access key is bound to your account in the LLM gateway, so a backup model answered. " +
      "Add one in the LLM gateway settings in SaFE to get yours back.",
  },
  zh: {
    invalid:
      "你在 LLM 网关中绑定的模型访问 Key 被拒绝了（无效或已过期），我暂时无法调用模型。\n\n" +
      "请到 SaFE 的 LLM 网关设置中更新，然后再问我一次。",
    missing:
      "你的账号还没有在 LLM 网关中绑定模型访问 Key，我暂时无法为你调用模型。\n\n" +
      "请到 SaFE 的 LLM 网关设置中添加，然后再问我一次。",
    leadInvalid:
      "你在 LLM 网关中的模型访问 Key 被拒绝了，这次用的是备用模型；到 SaFE 的 LLM 网关设置中更新后即可恢复。",
    leadMissing:
      "你的账号还没有在 LLM 网关中绑定模型访问 Key，这次用的是备用模型；到 SaFE 的 LLM 网关设置中添加后即可恢复。",
  },
});
