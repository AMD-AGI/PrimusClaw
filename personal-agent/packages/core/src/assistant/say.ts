// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The messages for an `assistant.say` or `work_item.needs_you` event, in order (teams_agent/assistant.py `say_activities`).
 *
 * - What was said, whole and once: a long text is split into up to three messages at paragraph breaks, never cut, after what the
 *   receipt already shows of it (`shown`). It is an AI answer: the AI label and the thumbs under it, a citation for each source it
 *   cites as [n], and the replies to tap under the last of its messages when no card follows.
 * - When the event's item holds a result that waits, a card with Accept and Stop; when Claw delivered the result without an Accept,
 *   a card that says so (only for a say that puts no choice and offers no replies of its own; one that does keeps its choice card and
 *   replies), with the pull request it still watches and that a reply changes it (none for the system's own notice, whose
 *   words say all that); when it holds a write for the person, a card
 *   that lets it through or not (a seat dispatch that offers several places: a button for each, and Cancel); when it puts a command to the person, a card with Run and Cancel; when it puts a choice to the
 *   person, a card with the options and Send; when it is about one of the person's skills, the skill's card with Undo and Edit,
 *   or a draft's with Save and Discard (each recorded first, so its buttons mean something). A card holds the words only when they
 *   are short and not shown already; a skill's card always does.
 * - Then a card for each file the item's worker delivered, with Claw's own download link.
 *
 * Every word of this worker's own is in the person's language, never in that of what was said.
 */
import type { SuggestedReply } from "../direct-chat/direct-chat.js";
import type { WorkItem } from "../claw/model.js";
import { answerLang } from "../language/detect.js";
import type { Lang } from "../locales/lang.js";
import type { StorePort } from "../ports/store/index.js";
import type { Citation, OutMessage, SurfaceLimits, View } from "../ports/surface.js";
import { squashSpaces } from "../text/py-text.js";
import { replyParts } from "../turn/answer-parts.js";
import { CITATIONS_MAX, citationsFromSources } from "./citations.js";
import { assistantDeliveries } from "../turn/deliveries.js";
import type { JsonObject } from "../json.js";
import {
  PULL_LINK,
  SUGGESTIONS_MAX,
  choiceOf,
  confirmActionOf,
  confirmWriteOf,
  skillCardOf,
  suggestedRepliesOf,
} from "./events.js";
import { SKILL_UNDO_KIND } from "../skills/views.js";
import { parseWorkItem } from "./item-of.js";
import { fitsWorkCard, workEventText } from "./work-items.js";

export type SayStore = Pick<StorePort, "prefs" | "assistantCards" | "assistantButtons">;

/** (worker session, delivery id) -> Claw's download link, or null. */
export type DeliveryLink = (sessionId: string, deliveryId: string) => string | null;

export interface SayOptions {
  readonly linkFor?: DeliveryLink | undefined;
  /** What the receipt already shows of the words. */
  readonly shown?: string;
  /** The first line of what is said (direct chat: the bot's head). */
  readonly head?: string;
  /** The client's thumbs never reach the worker: none of the channel's own under what is said. */
  readonly ownThumbs?: boolean;
  /** Suggested replies of the worker's own, before Claw's. */
  readonly replies?: readonly SuggestedReply[];
  /** How many citations and suggested replies the channel shows (the conversation's `caps`). */
  readonly limits?: Pick<SurfaceLimits, "citationsMax" | "suggestionsMax">;
}

export interface SayDeps {
  readonly store: SayStore;
  /** The router's test of a command typed whole (for a command the assistant puts to the person). */
  readonly exactCommand: (text: string) => boolean;
  /** The reply style's switches: citations and suggested replies under what the assistant said. */
  readonly style: () => { readonly citations: boolean; readonly suggestedReplies: boolean };
  /** The locale of the client the message being handled came from ("" none). */
  readonly clientLocale?: () => string;
}

type Event = Readonly<Record<string, unknown>>;

function view(v: View, fallbackText = ""): OutMessage {
  return { body: { type: "view", view: v, fallbackText } };
}

function toReplies(replies: readonly SuggestedReply[]) {
  return replies.map(([title, value]) => ({ title, value }));
}

/** The say puts a choice to the person (`choices`) or offers its own replies to tap (`suggested_replies`). */
function asksBack(event: Event): boolean {
  const replies = event["suggested_replies"];
  return choiceOf(event) !== undefined || (Array.isArray(replies) && replies.length > 0);
}

export class SayPlanner {
  constructor(private readonly deps: SayDeps) {}

  /** The messages for `event` to `userId`, in order; [] when the event says nothing. */
  messages(userId: string, event: Event, options: SayOptions = {}): OutMessage[] {
    const item = parseWorkItem(event["item"]) ?? null;
    const files = this.fileCards(event, options.linkFor);
    const text = this.words(event, item, options.head ?? "", files);
    if (!text) return files.cards;
    const lang = answerLang(this.deps.store.prefs.getPrefs(userId).lang, this.deps.clientLocale?.() ?? "", text);
    const parts = replyParts(text, options.shown ?? "");
    const said = this.said(event, text, parts, options);
    const card = this.card(userId, event, item, {
      text,
      lang,
      inCard: !options.shown && parts.length === 1 && fitsWorkCard(text),
    });
    if (card === undefined)
      return [...this.withReplies(said, event, text, lang, options, files.cards.length > 0), ...files.cards];
    // (a card carries the words only when they are all of the reply, fit in it, and the receipt does not show them already)
    return [...(card.holdsWords ? [] : said), card.message, ...files.cards];
  }

  /** What is said: the event's words (or that its item needs the person), under `head`; the files' names when nothing else says. */
  private words(
    event: Event,
    item: WorkItem | null,
    head: string,
    files: { cards: OutMessage[]; names: string[] },
  ): string {
    let text = workEventText(item, event["text"]);
    if (head && text) text = `${head}\n\n${text}`;
    if (!text && files.names.length && !files.cards.length) text = `Files: ${files.names.join(", ")}`;
    return text;
  }

  /** A card for each delivered file Claw gives a link for, and the names of all of them. */
  private fileCards(event: Event, linkFor: DeliveryLink | undefined): { cards: OutMessage[]; names: string[] } {
    const files = assistantDeliveries(event as JsonObject);
    const cards = files.flatMap(([sessionId, delivery]) => {
      const url = linkFor?.(sessionId, delivery.id);
      return url ? [view({ name: "delivery", model: { delivery, url } })] : [];
    });
    return { cards, names: files.map(([, delivery]) => shownName(delivery.name)) };
  }

  /** The replies to tap, under the last of what was said, when no card follows. */
  private withReplies(
    said: OutMessage[],
    event: Event,
    text: string,
    lang: Lang,
    options: SayOptions,
    filesFollow: boolean,
  ): OutMessage[] {
    const last = said.at(-1);
    if (last === undefined || filesFollow) return said;
    const mine = options.replies ?? [];
    const max = options.limits?.suggestionsMax ?? SUGGESTIONS_MAX;
    const own = suggestedRepliesOf(event, text, this.deps.style().suggestedReplies, lang, max).filter(
      ([t, v]) => !mine.some(([mt, mv]) => mt === t && mv === v),
    );
    const all = [...mine, ...own];
    return all.length ? [...said.slice(0, -1), { ...last, suggestions: toReplies(all.slice(0, max)) }] : said;
  }

  /**
   * The card with buttons the event asks for, recorded first: a result that waits, a write Claw holds, a command or a choice put
   * to the person; undefined for none. `holdsWords`: the card shows the words, which are then not said apart.
   */
  private card(
    userId: string,
    event: Event,
    item: WorkItem | null,
    said: { text: string; lang: Lang; inCard: boolean },
  ): { message: OutMessage; holdsWords: boolean } | undefined {
    const inCard = said.inCard ? said.text : "";
    if (item?.canAccept)
      return { message: this.workCard(userId, item, said.text, inCard, said.lang), holdsWords: said.inCard };
    // Only the say that announces the delivery: a later say about the item that puts a choice or offers replies keeps them.
    if (item?.delivered && event["type"] === "assistant.say" && !asksBack(event)) {
      return {
        message: view({ name: "workDelivered", model: { item, text: inCard, lang: said.lang } }),
        holdsWords: said.inCard,
      };
    }
    // A personal skill's card says all its words say (what was saved, its buttons), so they are not said apart.
    const skill = item === null ? this.skillCard(userId, event, said.text, said.lang) : undefined;
    if (skill !== undefined) return { message: skill, holdsWords: true };
    const asked = item === null ? this.askCard(userId, event, inCard, said.lang) : undefined;
    if (asked !== undefined) return { message: asked, holdsWords: said.inCard };
    return this.choiceCard(userId, event, inCard, said.lang, said.inCard);
  }

  /**
   * A personal skill the message is about (`skill_card`), recorded first: a draft is its held write (Save and Discard answer it as
   * any held write is answered); anything done already records the change its Undo takes back. Undefined for none, and for a draft
   * without its held write (it is then the plain held write's card).
   */
  private skillCard(userId: string, event: Event, text: string, lang: Lang): OutMessage | undefined {
    const skill = skillCardOf(event);
    if (skill === undefined) return undefined;
    const buttons = this.deps.store.assistantButtons;
    if (skill.kind === "draft") {
      const held = confirmWriteOf(event);
      if (held === undefined || held.kind !== "skill_save") return undefined;
      const cardId = buttons.addConfirmCard(userId, held.confirmationId, held.kind, held.allowLabel);
      return view(
        { name: "skillCard", model: { skill, cardId, allowLabel: held.allowLabel, note: "", ended: false, lang } },
        text,
      );
    }
    const cardId = skill.changeId ? buttons.addConfirmCard(userId, skill.changeId, SKILL_UNDO_KIND, skill.name) : "";
    return view({ name: "skillCard", model: { skill, cardId, allowLabel: "", note: "", ended: false, lang } }, text);
  }

  /** A write Claw holds for the person (Allow, Deny) or a command put to them (Run, Cancel), recorded first; undefined for none. */
  private askCard(userId: string, event: Event, inCard: string, lang: Lang): OutMessage | undefined {
    const held = confirmWriteOf(event);
    if (held !== undefined) {
      const cardId = this.deps.store.assistantButtons.addConfirmCard(
        userId,
        held.confirmationId,
        held.kind,
        held.allowLabel,
        held.options,
      );
      const options = held.options?.map(({ label, detail }) => ({ label, detail }));
      // (a choice card's buttons name the places: its words are the say's own, or none when said apart)
      const model = {
        text: options ? inCard : inCard || held.allowLabel,
        cardId,
        allowLabel: held.allowLabel,
        kind: held.kind,
        ...(options ? { options } : {}),
        lang,
      };
      return view({ name: "confirmWrite", model });
    }
    const confirm = confirmActionOf(event, this.deps.exactCommand);
    if (confirm === undefined) return undefined;
    const command = `/${confirm.name} ${confirm.args}`.trim();
    const cardId = this.deps.store.assistantButtons.addActionCard(
      userId,
      confirm.channelMessageId,
      confirm.name,
      confirm.args,
    );
    return view({ name: "actionCard", model: { text: inCard || command, cardId, command, lang } });
  }

  /**
   * A choice put to the person (`choices`): its options and Send, recorded first (what a press sends is read from the record).
   * Its Send sends what was picked as the person's own message.
   */
  private choiceCard(
    userId: string,
    event: Event,
    inCard: string,
    lang: Lang,
    holdsWords: boolean,
  ): { message: OutMessage; holdsWords: boolean } | undefined {
    const choice = choiceOf(event);
    if (choice === undefined) return undefined;
    const { options, multiple } = choice;
    const cardId = this.deps.store.assistantButtons.addChoiceCard(userId, { text: inCard, options, multiple, lang });
    const model = { text: inCard, cardId, options, multiple, note: "", lang };
    return { message: view({ name: "choiceCard", model }, inCard), holdsWords };
  }

  /** What was said, as AI answers with thumbs (unless the worker's own stand in for them), each with the citations its own words cite (when the whole text cites at all). */
  private said(event: Event, text: string, parts: readonly string[], options: SayOptions): OutMessage[] {
    const citationsMax = options.limits?.citationsMax ?? CITATIONS_MAX;
    const cites =
      this.deps.style().citations &&
      event["type"] === "assistant.say" &&
      citationsFromSources(text, event["sources"], citationsMax).length > 0;
    return parts.map((part) => {
      const citations: readonly Citation[] = cites ? citationsFromSources(part, event["sources"], citationsMax) : [];
      return {
        body: { type: "rich", markdown: part, lead: false },
        aiGenerated: true,
        ...(options.ownThumbs ? {} : { feedback: true }),
        ...(citations.length ? { citations } : {}),
      };
    });
  }

  /** A result that waits: Accept and Stop, and (a task whose result names a pull request) auto-reply on or off. */
  private workCard(userId: string, item: WorkItem, text: string, inCard: string, lang: Lang): OutMessage {
    const { assistantCards } = this.deps.store;
    const watching = assistantCards.autoReply(userId, item.itemId) !== null && item.kind === "task";
    const watch = PULL_LINK.test(text) && item.kind === "task" && !watching;
    const cardId = assistantCards.addAssistantCard(userId, item.itemId, item.resultVersion, true);
    return view({ name: "workCard", model: { item, text: inCard, cardId, note: "", watch, watching, lang } });
  }
}

/** A file's name as it is said back in a message: inside a code span, one line, its backticks turned to quotes (inbound.shown_name). */
function shownName(name: string): string {
  const flat = squashSpaces(
    Array.from(name, (ch) => ((ch.codePointAt(0) ?? 0) <= 0x1f || ch === "\u007f" ? " " : ch)).join(""),
  ).replaceAll("`", "'");
  const cut = Array.from(flat).slice(0, SHOWN_NAME_MAX).join("");
  return cut ? `\`${cut}\`` : "a file";
}

const SHOWN_NAME_MAX = 100;
