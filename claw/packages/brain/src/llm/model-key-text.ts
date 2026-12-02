// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { ModelKeyRefusal } from "@claw/protocol";
import { MODEL_KEY_BINDING_URL } from "../config.js";

/**
 * What a person is told when the model gateway refused their own key (`@claw/protocol`, `claw-api/model-key.ts`): which key, that it
 * was refused, and where to cure it. One short paragraph in their language, never the gateway's JSON.
 */

/** How much of a message is read: this many characters from its start and from its end. What lies between is a paste. */
const READ_CHARS = 2000;

/** The message without what carries no language of its own (code and links), reading only the start and the end of a long one. */
function wording(message: string): string {
  const text = message.length <= 2 * READ_CHARS ? message : `${message.slice(0, READ_CHARS)}\n${message.slice(-READ_CHARS)}`;
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
}

/**
 * Whether the person writes in Chinese, from their message. Chinese when it has Han characters and they outweigh the Latin words
 * around them, or when its first letter is one ("帮我 check the build"); Japanese and Korean (kana, Hangul) are not Chinese, and a
 * message without words says nothing, so it is English. The API reads the language of the assistant's messages more carefully
 * (`api/src/assistant/language.ts`); Brain cannot import it, and a wrong pick here costs one sentence in the other language.
 */
export function writesChinese(message: string | undefined): boolean {
  const text = wording(message ?? "");
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return false;
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  if (han === 0) return false;
  const latinWords = text.match(/[A-Za-z]{2,}/g)?.length ?? 0;
  return han >= latinWords || /^\P{L}*\p{Script=Han}/u.test(text);
}

/**
 * The message for a refusal, in the person's language. `url` is where the key is bound (the deployment's setting, blank when it names
 * none); it follows the sentence on a line of its own.
 */
export function modelKeyFailureText(refusal: ModelKeyRefusal, zh: boolean, url: string = MODEL_KEY_BINDING_URL): string {
  const where = url ? `\n${url}` : "";
  if (refusal === "invalid") {
    return zh
      ? `模型调用被拒绝：你在 LLM 网关中绑定的模型访问 Key 无效或已过期。请到 SaFE 的 LLM 网关设置中更新后重试。${where}`
      : `The model access key bound to your account in the LLM gateway was refused, so the model could not be called. Update it in the LLM gateway settings in SaFE, then try again.${where}`;
  }
  return zh
    ? `模型调用被拒绝：你的账号还没有在 LLM 网关中绑定模型访问 Key。请到 SaFE 的 LLM 网关设置中添加后重试。${where}`
    : `No model access key is bound to your account in the LLM gateway, so the model could not be called. Add one in the LLM gateway settings in SaFE, then try again.${where}`;
}
