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
 * attachment; an image with no such id is said to be not passed on. A file in a forwarded message (the `<attachment id="...">`
 * Teams leaves where its card stood) is read only for a person who signed in with Microsoft (`graph`): the words then name
 * the file, which the fetcher reads with the person's own access, or say why it was not passed on. Without `graph` the
 * placeholder says nothing, as it always did.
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
import type { GraphOwner, TeamsFileHandle } from "../../inbound/attachments.js";
import { cutForwards, FORWARD_ITEMTYPE } from "./markup.js";
import {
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
  /** The chat the original was written in (a reference's `originalConversationId`); "" when the reading does not say. */
  readonly chatId: string;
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
    found.push(
      cutForwards(markup).cut.map(([attrs, inner]) => ({ ...htmlForward(attrs, inner), source: "html", chatId: "" })),
    );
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
      chatId: str(content["originalConversationId"]),
      source: "reference",
    });
  }
  return found;
}

function plainText(read: Read): string {
  return squashSpaces(read.text.replace(IMAGE_MARKER, ""));
}

function sameForward(known: Read, other: Read): boolean {
  if (known.messageId && other.messageId) return known.messageId === other.messageId;
  return plainText(known) !== "" && plainText(known) === plainText(other);
}

/** The same image as Teams names it: its stored id, else its address, else nothing to match it by. */
function imageKey(image: HtmlImage): string {
  return objectIdOf(image) || image.src;
}

/** `known`'s files and those only `other` (another reading of the same message) names, each placeholder id once. */
function withFilesOf(known: readonly HtmlFile[], other: readonly HtmlFile[]): readonly HtmlFile[] {
  const have = new Set(known.map((file) => file.id));
  return [...known, ...other.filter((file) => !have.has(file.id))];
}

/**
 * The text and images of `known` with the images only `other` (another reading of the same message) shows added at the
 * end of its text, so an image one reading carries and the other lacks still comes with the message.
 */
function withImagesOf(known: Read, other: Read): Pick<Read, "text" | "images"> {
  const have = new Set(known.images.map(imageKey).filter(Boolean));
  const more = other.images.filter((image) => {
    const key = imageKey(image);
    if (key && have.has(key)) return false;
    if (key) have.add(key);
    return true;
  });
  if (more.length === 0) return { text: known.text, images: known.images };
  const images = [...known.images, ...more];
  const markers = more.map((_, at) => imageMarker(known.images.length + at)).join(" ");
  return { text: known.text ? `${known.text}\n${markers}` : markers, images };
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
      found[same] = {
        ...known,
        senderId: known.senderId || html.senderId,
        sender: known.sender || html.sender,
        time: known.time || html.time,
        chatId: known.chatId || html.chatId,
        files: withFilesOf(known.files, html.files),
        ...(plainText(known) || known.images.length
          ? withImagesOf(known, html)
          : { text: html.text, images: html.images }),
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

/** A forwarded message that carried files, as far as the activity says: where the original is, and its placeholders' ids. */
export interface ForwardedFileRef {
  /** The chat the original was written in; "" when the activity does not say. */
  readonly chatId: string;
  /** The original's id; "" when the activity does not say. */
  readonly messageId: string;
  readonly ids: readonly string[];
}

/** The forwarded messages of the activity that carried files, in order (the placeholders are what `forwardsOf` is given the answer for). */
export function forwardedFileRefs(activity: Activity): ForwardedFileRef[] {
  return forwardsRead(activity)
    .filter((read) => read.files.length > 0)
    .map((read) => ({ chatId: read.chatId, messageId: read.messageId, ids: read.files.map((file) => file.id) }));
}

/** What reading one placeholder gave: the file, by its name and the address its owner's service knows it by; or why not. */
export type GraphFileInfo =
  | { readonly kind: "file"; readonly name: string; readonly url: string }
  | { readonly kind: "refused"; readonly name: string; readonly reason: string };

/** The answer for the placeholders of one activity (`graph/files.ts`): whose files they are, and each placeholder's. */
export interface GraphFileSet {
  readonly owner: GraphOwner;
  readonly info: ReadonlyMap<string, GraphFileInfo>;
}

/** A file's name as it stands in words: one line, no square bracket (it must not end the `[...]` that holds it), at most 100 characters. */
function shownName(name: string): string {
  const flat = Array.from(name, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f || ch === "[" || ch === "]" ? " " : ch;
  });
  return squashSpaces(flat.join("")).slice(0, 100);
}

function notPassedOn(name: string, reason: string): string {
  return `[file not passed on: ${name === "" ? "" : `${shownName(name)}, `}${reason}]`;
}

/** The words for one placeholder; a file the person can read is added to `files` (the fetcher reads it as they do). */
function graphFileWords(id: string, graph: GraphFileSet, files: InboundFile[]): string {
  const info = graph.info.get(id);
  if (info === undefined) return notPassedOn("", "it was not read");
  if (info.kind === "refused") return notPassedOn(info.name, info.reason);
  const handle: TeamsFileHandle = { kind: "graph", url: info.url, index: files.length + 1, owner: graph.owner };
  files.push({ name: info.name, type: "", handle: { ...handle } });
  return `[file: ${shownName(info.name)}]`;
}

/** The forwarded messages for core, and the message's files with the images they showed added. */
export interface ForwardsAndFiles {
  readonly forwards: InboundForward[];
  readonly files: InboundFile[];
  /** Those of `forwards` whose text `forwardsOf` added file words to (a Graph answer was given and the message carried files). */
  readonly annotated: ReadonlySet<InboundForward>;
}

/**
 * `files` (what `inboundFiles` read from the attachments) with each image of a forwarded message added as a pasted
 * image (once, and not when an attachment already carries it), and the forwarded messages with their image markers
 * made words: `[image-<n>]` for file n, `[image not passed on]` for one that has no Teams id to fetch it by.
 */
export function forwardsOf(
  activity: Activity,
  files: readonly InboundFile[],
  logger?: Logger,
  graph?: GraphFileSet,
): ForwardsAndFiles {
  const read = forwardsRead(activity);
  const all = [...files];
  if (read.length === 0) return { forwards: [], files: all, annotated: new Set() };
  const serviceUrl = pyStr(activity.serviceUrl);
  /** The place (1-based) of the file each stored image already is. */
  const placeOf = new Map<string, number>();
  for (const [at, file] of all.entries()) {
    const url = str(file.handle["url"]);
    const id = file.handle["kind"] === "pasted" ? (/\/attachments\/([^/]+)\/views\//u.exec(url)?.[1] ?? "") : "";
    if (id) placeOf.set(decoded(id), at + 1);
  }
  const annotated = new Set<InboundForward>();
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
    const fileWords = graph === undefined ? [] : forward.files.map((file) => graphFileWords(file.id, graph, all));
    const made: InboundForward = {
      messageId: forward.messageId,
      author: forward.sender,
      text: tidy(
        [forward.text.replace(IMAGE_MARKER, (_, at: string) => words[Number(at)] ?? ""), ...fileWords].join("\n"),
      ),
      sentAt: forward.time,
      source: forward.source,
    };
    if (fileWords.length > 0) annotated.add(made);
    return made;
  });
  logger?.info("forwarded messages read", {
    count: forwards.length,
    sources: [...new Set(read.map((f) => f.source))].sort().join("+"),
    images: read.reduce((n, f) => n + f.images.length, 0),
    ...(graph === undefined ? {} : { files: read.reduce((n, f) => n + f.files.length, 0) }),
    attachmentTypes: kindsOf(activity.attachments, "contentType").join(","),
  });
  return { forwards, files: all, annotated };
}

/**
 * Whether the message's own `text` holds its forwards as Forward blockquotes: `written` cuts them out, so what is left
 * is all the person's own words and nothing of it is a copy of a forward (their "LGTM" before a forwarded "LGTM" stays
 * theirs).
 */
export function forwardsInText(activity: Activity): boolean {
  return FORWARD_ITEMTYPE.test(pyStr(activity.text));
}

/** What `forwardsOf` says in a forwarded text for an image: no words of the message's own. */
const IMAGE_WORDS = /\[image(?:-[0-9]+| not passed on)\]/gu;
/** What it says there for an image or, when it added the words of a file (Microsoft sign-in), for a file: no words of the message's own. */
const MEDIA_WORDS = /\[(?:image(?:-[0-9]+| not passed on)|file(?:: | not passed on: )[^\]\n]*)\]/gu;

/** The ` <address>` a forwarded text says after a link's words (quotes-html). */
const LINK_ADDRESS = / <https?:\/\/[^\s<>]+>/gu;

/**
 * `text` (the person's words) without the forwarded messages' text that Teams also put there: a client that sends the
 * forward as plain text writes the forwarded messages into `text` as well, after the person's words and in their order,
 * and they must not read as the person's own words. Only that shape is cut: every forwarded message's text, in order, at
 * the end of `text` (after a space, or as all of it). A forwarded text the person happens to repeat in their own words
 * ("who said LGTM on this?" with "LGTM" forwarded), or one written anywhere else, stays theirs; `text` is untouched then.
 * The words `forwardsOf` made of an image are not in that copy; nor are those of a file, for the forwards it `annotated`: a
 * forwarded text that merely says `[file: ...]` is a text like any other (as without the sign-in, where nothing is added).
 */
export function ownWords(
  text: string,
  forwards: readonly InboundForward[],
  keepSome = false,
  annotated: ReadonlySet<InboundForward> = new Set(),
): string {
  // (a forwarded message with no text, an image or a file alone, leaves nothing in `text`)
  const said = forwards
    .map((f) => squashSpaces(f.text.replace(annotated.has(f) ? MEDIA_WORDS : IMAGE_WORDS, "")))
    .filter(Boolean);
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
