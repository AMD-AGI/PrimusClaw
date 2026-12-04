// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A notice a platform service sent the person through Claw (`service.notice`), as the chat shows it: its title, its body, its fields
 * as lines and its links to open. Every word is the service's, so all of it is shown as literal text: nothing it says can format
 * the message, add a link, or pass for something this chat said. A link is shown only when it is https (Claw checked it too).
 */
import type { JsonObject } from "../json.js";

/** The characters Markdown gives a meaning to, each shown as itself. */
const MARKDOWN_SPECIAL = /[\\`*_{}[\]()#+\-.!|<>~&"]/g;

function literal(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(MARKDOWN_SPECIAL, (c) => `\\${c}`);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function list(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value.filter((v): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v))
    : [];
}

function safeLink(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    return url.toString().replace(/[()<> ]/g, (c) => encodeURIComponent(c));
  } catch {
    return undefined;
  }
}

/** The notice as Markdown, every value of the service's shown literally. */
export function serviceNoticeMarkdown(event: JsonObject): string {
  const lines = [`**${literal(str(event["title"]))}**`];
  const source = literal(str(event["source"]));
  if (source) lines.push(`_${source}_`);
  for (const paragraph of str(event["body"]).split(/\n{2,}/)) {
    const text = literal(paragraph);
    if (text) lines.push(text);
  }
  const fields = list(event["fields"]).map((f) => `- ${literal(str(f["key"]))}: ${literal(str(f["value"]))}`);
  if (fields.length) lines.push(fields.join("\n"));
  const links = list(event["links"]).flatMap((l) => {
    const url = safeLink(str(l["url"]));
    return url === undefined ? [] : [`[${literal(str(l["label"])) || url}](${url})`];
  });
  if (links.length) lines.push(links.join(" · "));
  return lines.join("\n\n");
}
