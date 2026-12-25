// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the operator set for the router's platform knowledge (`CLAW_ASSISTANT_KNOWLEDGE_SKILLS`, `CLAW_ASSISTANT_KNOWLEDGE_HELP`), read
 * once. Apart from `knowledge.ts`, which reads the skills, so that the tool lists (`read-tools.ts`) can ask whether the router has
 * `knowledge_read` without importing what the tool itself needs.
 */
import pino from "pino";
import { citeableUrl } from "@claw/protocol";
import { CLAW_ASSISTANT_ENABLED, CLAW_ASSISTANT_KNOWLEDGE_HELP, CLAW_ASSISTANT_KNOWLEDGE_SKILLS } from "../config.js";

const logger = pino({ name: "assistant-knowledge" });

/** The most skills the setting names. */
export const KNOWLEDGE_SKILLS_MAX = 5;

export interface KnowledgeSetting {
  /** The marketplace tool (type skill). */
  toolId: number;
  /** The https prefix its documentation pages have, or null: it is read and cites nothing. */
  prefix: string | null;
}

/**
 * `CLAW_ASSISTANT_KNOWLEDGE_SKILLS` read: `12` or `12=https://docs.example.com/guide/`, comma-separated. An entry whose id is not a
 * positive whole number, that repeats an id, or whose prefix is not an https address that ends its path with `/` (so that
 * `https://host/guide/` never matches `https://host/guidebook`), with no query or fragment, is left out whole: a skill served with a
 * prefix that did not parse would cite nothing, which is not what the operator wrote. At most `KNOWLEDGE_SKILLS_MAX`.
 */
export function parseKnowledgeSkills(raw: string): KnowledgeSetting[] {
  const out: KnowledgeSetting[] = [];
  for (const entry of raw.split(",")) {
    const text = entry.trim();
    if (!text) continue;
    const at = text.indexOf("=");
    const id = (at < 0 ? text : text.slice(0, at)).trim();
    if (!/^[1-9][0-9]{0,14}$/.test(id) || out.some((o) => o.toolId === Number(id))) continue;
    let prefix: string | null = null;
    if (at >= 0) {
      const given = text.slice(at + 1).trim();
      const url = citeableUrl(given);
      if (!url || url.protocol !== "https:" || url.search || url.hash || !url.pathname.endsWith("/") || url.toString() !== given) continue;
      prefix = given;
    }
    out.push({ toolId: Number(id), prefix });
    if (out.length >= KNOWLEDGE_SKILLS_MAX) break;
  }
  return out;
}

export const KNOWLEDGE_SETTING: readonly KnowledgeSetting[] = parseKnowledgeSkills(CLAW_ASSISTANT_KNOWLEDGE_SKILLS);
const written = CLAW_ASSISTANT_KNOWLEDGE_SKILLS.split(",").filter((e) => e.trim()).length;
if (KNOWLEDGE_SETTING.length < written) logger.warn({ written, used: KNOWLEDGE_SETTING.length }, "assistant.knowledge_setting_entries_ignored");

/** Whether the router has `knowledge_read`: the assistant is on and the operator named a skill. */
export const knowledgeOn = (): boolean => CLAW_ASSISTANT_ENABLED && KNOWLEDGE_SETTING.length > 0;

/** Where the router sends a question the knowledge does not answer, in the operator's words: one line, at most 300 characters. */
export function knowledgeHelp(raw: string = CLAW_ASSISTANT_KNOWLEDGE_HELP): string | undefined {
  const line = Array.from(raw.replace(/\s+/g, " ").trim()).slice(0, 300).join("");
  return line || undefined;
}
