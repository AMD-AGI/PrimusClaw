// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A task that asks for a key a system shows only once, when it is created (an API key), is never an item (`router-read-v19`): the
 * worker would create it in the user's name and the key's plaintext would be in the conversation, which a group may read and which
 * keeps what is said in it. Every way the router hands text to something that acts refuses such a task, whatever it is said to be for, as
 * `work_create` refuses a task that reads ~/.ssh (`discipline.ts`): `work_create` (the sandbox and a seat), `work_send`, `devenv_send`
 * and the card for it when pressed (`executeSend`, which a seat's errand also goes through), and `trigger_create`. The router then says
 * where the user creates the key themselves. The words are matched, not the meaning: a request put in other words is left to the
 * router's own rule (`ROUTER_SECRETS_RULE`) and to the card the user presses before any write of a worker runs.
 */

/** What a key is called, in English and Chinese. */
const KEY = String.raw`(?:api[\s_-]?keys?|apikeys?|access[\s_-]?keys?|API\s*密钥|访问密钥)`;
/** What making one is called. */
const MAKE = String.raw`(?:creat(?:e|es|ed|ing)|generat(?:e|es|ed|ing)|mak(?:e|es|ing)|issu(?:e|es|ed|ing)|mint(?:s|ed|ing)?|new|request(?:s|ed|ing)?|appl(?:y|ies|ied|ying)|obtain(?:s|ed|ing)?|provision(?:s|ed|ing)?|set[\s-]?up|新建|创建|生成|申请|签发|新增|办一个|开一个|要一个|获取|领取|取一个|整一个)`;
/** The tool of the platform that makes one, as the catalog names it. */
const TOOL = String.raw`\bapikey_create\b`;

const ASKS = new RegExp(`${TOOL}|${MAKE}[\\s\\S]{0,40}?${KEY}|${KEY}[\\s\\S]{0,40}?${MAKE}`, "iu");

/** Whether `text` (a task's title and brief, or an instruction to its worker) asks for such a key to be created. */
export function asksForOneTimeKey(text: string): boolean {
  return ASKS.test(text);
}

/** What the router is told when a task is refused for it. */
export const ONE_TIME_KEY_REFUSAL =
  "this task would create an API key for the user, which a system shows only once: its plaintext would be in the conversation. No work item "
  + "creates one, whatever the reason given. Say in one short line where they create it themselves (the system's own page for it), and that a key "
  + "must never be pasted into a chat.";
