// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The messages a person forwarded into the chat, with the images they showed. Teams says a forward in two ways and a
 * client may use either:
 *  - a Forward blockquote in the message's HTML (its text when that is HTML, or its `text/html` attachment), one per
 *    message forwarded, after the forwarder's own words: `<p>FYI</p><blockquote itemtype="http://schema.skype.com/
 *    Forward">...</blockquote>`, with the author (`itemprop="mri"`) and the time (`itemprop="time"`) when Teams marks
 *    them, as a Reply blockquote has them;
 *  - a `forwardedMessageReference` attachment, whose `content` (a JSON string, or the object) carries the original:
 *    `originalMessageId`, `originalMessageContent` (HTML), `originalSentDateTime`, `originalMessageSender`.
 * Both are read; one message said both ways is one message. An image in a forwarded message (`<img>`, Teams' stored
 * image `.../v1/objects/<id>/views/imgo`) is fetched as a pasted image is, from the Bot Connector the activity came
 * through (`<serviceUrl>v3/attachments/<id>/views/original`), unless the message already carries it as an image
 * attachment; an image with no such id is said to be not passed on. A file in a forwarded message (the
 * `<attachment id="...">` Teams leaves where its card stood) has no address the bot can fetch it by: it is said to be
 * not passed on too, by name when the placeholder gives one, and the person is asked to send the file or its link.
 */
import {
  isPySpace,
  own,
  pySplit,
  pyStr,
  squashSpaces,
  type InboundFile,
  type InboundForward,
  type Logger,
} from "@primusclaw/personal-agent";
import type { TeamsFileHandle } from "../../inbound/attachments.js";
import { cutForwards, FORWARD_ITEMTYPE } from "./markup.js";
import {
  FILE_MARKER,
  fileMarker,
  htmlForward,
  IMAGE_MARKER,
  imageMarker,
  type HtmlFile,
  type HtmlForward,
  type HtmlImage,
} from "./quotes-html.js";
import { kindsOf } from "./quotes.js";
import { attachmentsOf, isFields, type Activity, type Fields } from "./schema.js";

/** The `contentType` of a forward reference (Teams writes it in this case; it is compared without case). */
export const FORWARD_REFERENCE = "forwardedmessagereference";

/** The longest forward reference `content` read (characters): a larger one is not parsed. */
const REFERENCE_CHARS = 1_000_000;

/** Where a forwarded message was read: for a log line, never the text. */
type Source = InboundForward["source"];

interface Read extends HtmlForward {
  readonly source: Source;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * The Forward blockquotes of the activity's HTML, one list per markup that has any: its text when that is HTML, then
 * its `text/html` attachments (most often the same message said again).
 */
function htmlForwards(activity: Activity): Read[][] {
  const markups = [pyStr(activity.text)];
  for (const attachment of attachmentsOf(activity)) {
    const content = attachment["content"];
    if (pyStr(attachment["contentType"]).toLowerCase() === "text/html" && typeof content === "string") {
      markups.push(content);
    }
  }
  const found: Read[][] = [];
  for (const markup of markups) {
    if (!FORWARD_ITEMTYPE.test(markup)) continue;
    found.push(cutForwards(markup).cut.map(([attrs, inner]) => ({ ...htmlForward(attrs, inner), source: "html" })));
  }
  return found;
}

/** A reference's `content`: the object, or the object a JSON string holds; undefined when it is neither. */
function referenceContent(content: unknown): Fields | undefined {
  if (isFields(content)) return content;
  if (typeof content !== "string" || content.length > REFERENCE_CHARS) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    return isFields(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Who wrote the original (`originalMessageSender`: a person, or an app): their name and id. */
function senderOf(content: Fields): { name: string; id: string } {
  const sender = content["originalMessageSender"];
  if (!isFields(sender)) return { name: "", id: "" };
  for (const kind of ["user", "application", "device"]) {
    const who = own(sender, kind);
    if (isFields(who) && (str(who["displayName"]) || str(who["id"]))) {
      return { name: squashSpaces(str(who["displayName"])), id: str(who["id"]) };
    }
  }
  return { name: "", id: "" };
}

/** The forward references of the activity's attachments. */
function referenceForwards(activity: Activity): Read[] {
  const found: Read[] = [];
  for (const attachment of attachmentsOf(activity)) {
    if (pyStr(attachment["contentType"]).toLowerCase() !== FORWARD_REFERENCE) continue;
    const content = referenceContent(attachment["content"]) ?? {};
    const html = htmlForward("", str(content["originalMessageContent"]));
    const sender = senderOf(content);
    found.push({
      messageId: str(content["originalMessageId"]) || pyStr(attachment["id"]),
      senderId: sender.id,
      sender: sender.name,
      time: str(content["originalSentDateTime"]),
      text: html.text,
      images: html.images,
      files: html.files,
      source: "reference",
    });
  }
  return found;
}

function plainText(read: Read): string {
  return squashSpaces(read.text.replace(IMAGE_MARKER, "").replace(FILE_MARKER, ""));
}

/** The images and files `read` shows, each by the key Teams names it by (one that has no key is left out). */
function mediaKeys(read: Read): Set<string> {
  const keys = new Set<string>();
  for (const image of read.images) if (imageKey(image)) keys.add(`image ${imageKey(image)}`);
  for (const file of read.files) if (fileKey(file)) keys.add(`file ${fileKey(file)}`);
  return keys;
}

/** By message id when both have one, else by the same words, or, with no words, by showing the same image or file. */
function sameForward(known: Read, other: Read): boolean {
  if (known.messageId && other.messageId) return known.messageId === other.messageId;
  const words = plainText(known);
  if (words !== "") return words === plainText(other);
  const keys = mediaKeys(known);
  return plainText(other) === "" && [...mediaKeys(other)].some((key) => keys.has(key));
}

/** The same image as Teams names it: its stored id, else its address, else nothing to match it by. */
function imageKey(image: HtmlImage): string {
  return objectIdOf(image) || image.src;
}

/** The same file as Teams names it: its attachment id, else its name, else nothing to match it by. */
function fileKey(file: HtmlFile): string {
  return file.id || file.name;
}

/** What of `other` the `have` lacks, by `keyOf`: an item with no key is always new, one key is taken once. */
function unseen<T>(have: readonly T[], other: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set(have.map(keyOf).filter(Boolean));
  return other.filter((item) => {
    const key = keyOf(item);
    if (key && seen.has(key)) return false;
    if (key) seen.add(key);
    return true;
  });
}

/**
 * The text, images and files of `known` with the images and files only `other` (another reading of the same message)
 * shows added at the end of its text, so one a reading carries and the other lacks still comes with the message.
 */
function withMediaOf(known: Read, other: Read): Pick<Read, "text" | "images" | "files"> {
  const images = unseen(known.images, other.images, imageKey);
  const files = unseen(known.files, other.files, fileKey);
  const markers = [
    ...images.map((_, at) => imageMarker(known.images.length + at)),
    ...files.map((_, at) => fileMarker(known.files.length + at)),
  ].join(" ");
  return {
    text: known.text && markers ? `${known.text}\n${markers}` : known.text || markers,
    images: [...known.images, ...images],
    files: [...known.files, ...files],
  };
}

/**
 * The messages the activity forwards, in the order Teams gave them: references first (they carry the most), then
 * Forward blockquotes no reference describes. A message is matched across markups (the text and its HTML copy, a
 * reference and its blockquote), never within one: each blockquote of a markup is its own message, so two forwarded
 * messages that say the same words (two people's "+1") stay two, and one already read can stand for only one
 * blockquote of each markup.
 */
function forwardsRead(activity: Activity): Read[] {
  const found = referenceForwards(activity);
  for (const markup of htmlForwards(activity)) {
    /** The messages a blockquote of this markup has already been matched to (or added as). */
    const taken = new Set<number>();
    for (const html of markup) {
      const same = found.findIndex((known, at) => !taken.has(at) && sameForward(known, html));
      const known = found[same];
      if (known === undefined) {
        taken.add(found.length);
        found.push(html);
        continue;
      }
      taken.add(same);
      // (the reading that has words is the one the other's images and files are added to; known when neither has)
      const base = plainText(known) || !plainText(html) ? known : html;
      found[same] = {
        ...known,
        senderId: known.senderId || html.senderId,
        sender: known.sender || html.sender,
        time: known.time || html.time,
        ...withMediaOf(base, base === known ? html : known),
      };
    }
  }
  return found;
}

const OBJECT_PATH = /\/objects\/([A-Za-z0-9._~-]{1,200})\/views\//u;
const OBJECT_ID = /^[A-Za-z0-9._~-]{1,200}$/u;

/** The id Teams stores an image under: the `itemid`, else the object in its address; "" when it has none. */
function objectIdOf(image: HtmlImage): string {
  if (OBJECT_ID.test(image.itemId) && image.itemId.includes("-")) return image.itemId;
  return OBJECT_PATH.exec(image.src)?.[1] ?? "";
}

/** The Bot Connector address of a stored image; "" when the activity names no https service. */
function connectorImageUrl(serviceUrl: string, objectId: string): string {
  if (!serviceUrl.startsWith("https://")) return "";
  const base = serviceUrl.endsWith("/") ? serviceUrl : `${serviceUrl}/`;
  return `${base}v3/attachments/${encodeURIComponent(objectId)}/views/original`;
}

/** `decodeURIComponent`, or the text as it is when it is no valid escape (a malformed address is not an error here). */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A forwarded text as lines: each paragraph's tags made one line break, the ends trimmed, no line only spaces. */
function tidy(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .join("\n")
    .trim();
}

/** The forwarded messages for core, and the message's files with the images they showed added. */
export interface ForwardsAndFiles {
  readonly forwards: InboundForward[];
  readonly files: InboundFile[];
}

/**
 * What a file of a forwarded message says in its text. Teams leaves only an `<attachment id="...">` placeholder (no
 * address, no bytes) and no Bot Connector address names it, so it is not fetched: the model is told it was not passed
 * on, by name when the placeholder gives one, and to ask the person for the file or its link.
 */
function fileWords(name: string): string {
  return `[file not passed on${name ? `: ${name}` : ""}. Ask the person to drag the file into the chat or send its link]`;
}

/**
 * `files` (what `inboundFiles` read from the attachments) with each image of a forwarded message added as a pasted
 * image (once, and not when an attachment already carries it), and the forwarded messages with their image markers
 * made words: `[image-<n>]` for file n, `[image not passed on]` for one that has no Teams id to fetch it by; and their
 * file markers made words (`fileWords`).
 */
export function forwardsOf(activity: Activity, files: readonly InboundFile[], logger?: Logger): ForwardsAndFiles {
  const read = forwardsRead(activity);
  const all = [...files];
  if (read.length === 0) return { forwards: [], files: all };
  const serviceUrl = pyStr(activity.serviceUrl);
  /** The place (1-based) of the file each stored image already is. */
  const placeOf = new Map<string, number>();
  for (const [at, file] of all.entries()) {
    const url = str(file.handle["url"]);
    const id = file.handle["kind"] === "pasted" ? (/\/attachments\/([^/]+)\/views\//u.exec(url)?.[1] ?? "") : "";
    if (id) placeOf.set(decoded(id), at + 1);
  }
  const forwards = read.map((forward): InboundForward => {
    const words = forward.images.map((image) => {
      const id = objectIdOf(image);
      const url = id ? connectorImageUrl(serviceUrl, id) : "";
      if (!url) return "[image not passed on]";
      let place = placeOf.get(id);
      if (place === undefined) {
        place = all.length + 1;
        const handle: TeamsFileHandle = { kind: "pasted", url, index: place };
        all.push({ name: "", type: "", handle: { ...handle } });
        placeOf.set(id, place);
      }
      return `[image-${String(place)}]`;
    });
    return {
      messageId: forward.messageId,
      author: forward.sender,
      text: tidy(
        forward.text
          .replace(IMAGE_MARKER, (_, at: string) => words[Number(at)] ?? "")
          .replace(FILE_MARKER, (_, at: string) => fileWords(forward.files[Number(at)]?.name ?? "")),
      ),
      sentAt: forward.time,
      source: forward.source,
    };
  });
  logger?.info("forwarded messages read", {
    count: forwards.length,
    sources: [...new Set(read.map((f) => f.source))].sort().join("+"),
    images: read.reduce((n, f) => n + f.images.length, 0),
    files: read.reduce((n, f) => n + f.files.length, 0),
    attachmentTypes: kindsOf(activity.attachments, "contentType").join(","),
  });
  return { forwards, files: all };
}

/**
 * Whether the message's own `text` holds its forwards as Forward blockquotes: `written` cuts them out, so what is left
 * is all the person's own words and nothing of it is a copy of a forward (their "LGTM" before a forwarded "LGTM" stays
 * theirs).
 */
export function forwardsInText(activity: Activity): boolean {
  return FORWARD_ITEMTYPE.test(pyStr(activity.text));
}

/** The ` <address>` a forwarded text says after a link's words (quotes-html). */
const LINK_ADDRESS = / <https?:\/\/[^\s<>]+>/gu;

/** What `forwardsOf` says in a forwarded text for an image or a file: no words of the message's own. */
const MEDIA_WORDS = /\[(?:image(?:-[0-9]+| not passed on)|file not passed on[^\]\n]*)\]/gu;

/**
 * `text` (the person's words) without the forwarded messages' text that Teams also put there: a client that sends the
 * forward as plain text writes the forwarded messages into `text` as well, after the person's words and in their order,
 * and they must not read as the person's own words. Only that shape is cut: every forwarded message's text, in order, at
 * the end of `text` (after a space, or as all of it). A forwarded text the person happens to repeat in their own words
 * ("who said LGTM on this?" with "LGTM" forwarded), or one written anywhere else, stays theirs; `text` is untouched then.
 */
export function ownWords(text: string, forwards: readonly InboundForward[], keepSome = false): string {
  // (a forwarded message with no text, an image or a file alone, leaves nothing in `text`)
  const said = forwards.map((f) => squashSpaces(f.text.replace(MEDIA_WORDS, ""))).filter(Boolean);
  if (said.length === 0) return text;
  let own = squashSpaces(text);
  for (const one of [...said].reverse()) {
    // (a link's address, ` <https://...>` after its words in the forwarded text, is not in a plain-text copy)
    const shown = squashSpaces(one.replace(LINK_ADDRESS, ""));
    const copy = [one, shown].find((words) => words !== "" && (own === words || own.endsWith(` ${words}`)));
    if (copy === undefined) return text;
    own = own === copy ? "" : own.slice(0, own.length - copy.length - 1);
  }
  // (a text that only refers to its forwards, `<attachment id="..."/>`, names them apart from the person's words: a text
  // that is all a forwarded message's words is then the person saying them, kept rather than lost)
  if (own === "" && keepSome) return text;
  // (the cut is whole words at the end; what is left is cut from `text` as written, its line breaks and indents kept)
  return firstWords(text, pySplit(own).length);
}

/** `text` up to the end of its first `count` words (`pySplit`'s), as written; "" for none. */
function firstWords(text: string, count: number): string {
  let at = 0;
  for (let words = 0; words < count; words += 1) {
    while (at < text.length && isPySpace(text.charAt(at))) at += 1;
    while (at < text.length && !isPySpace(text.charAt(at))) at += 1;
  }
  return text.slice(0, at);
}

const READ_KINDS =
  /^(?:text\/html|image\/.*|application\/vnd\.microsoft\.card\..*|application\/vnd\.microsoft\.teams\.file\.download\.info|forwardedmessagereference)$/u;

/**
 * Logs, by shape only (the attachments' and entities' types), a message that carries an attachment of a kind no reader
 * here reads: how a client says something new (a forward in a form not known yet) shows in the log, never what it held.
 */
export function logUnreadKinds(activity: Activity, logger: Logger): void {
  const kinds = kindsOf(activity.attachments, "contentType");
  if (!kinds.some((kind) => !READ_KINDS.test(kind.toLowerCase()))) return;
  logger.info("an attachment of a kind not read", {
    attachmentTypes: kinds.join(","),
    entityTypes: kindsOf(activity.entities, "type").join(","),
  });
}
