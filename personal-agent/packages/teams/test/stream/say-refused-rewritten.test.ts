// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A say the assistant's router wrote, Claw refused, and the router wrote again, from the person's message to what the chat shows,
 * through the real receipt, the real turn follower, the real delivery of what Claw says and the real Teams stream, over the
 * recording Bot Connector's model of Teams' own rules for a stream (`test-support/recording-connector.ts`): a final must contain
 * the text streamed so far (else 403 ContentStreamNotAllowed, which the Teams stream takes as the end of the stream), an edit of the stream's message by its
 * id replaces its text. The chat must end with exactly one reply, the rewritten one (a refused say's words, sent after it was
 * refused, used to stay in the chat beside it).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { err, type Conversation, type JsonObject } from "@primusclaw/personal-agent";

import { ALICE, AssistantWorld } from "../../../../test-support/assistant/assistant-world.js";
import { world as proactiveWorld } from "../../../../test-support/assistant/proactive-world.js";
import { flushMicrotasks } from "../../../../test-support/clock.js";
import { SeededRandom } from "../../../../test-support/random.js";
import { answerEdit, answerPost, Recorder, streamInfo } from "../../../../test-support/recording-connector.js";
import { DEFAULT_STYLE } from "../../src/config/style.js";
import { AckRegistry } from "../../src/messenger/acks.js";
import { noMasking } from "../../src/messenger/masker.js";
import { TeamsSurface } from "../../src/surface.js";
import { RENDERERS } from "../../src/views/index.js";
import { build, FakeTeams, json, reference, settle, type Call } from "../connector/fakes.js";

const SAY_TOOL = "mcp__assistant__say";

/** Teams' side of the chat: the Bot Connector requests answered by the recording connector's model, and what they leave shown. */
class TeamsChat {
  readonly recorder: Recorder;
  /** How long Teams takes to answer a request that carries a stream's text, after it has taken the request in. */
  slowAnswers = 0;
  private readonly replies = new Map<Call, Response>();

  /** `now`: the time in seconds, on the clock the stream paces itself by. */
  constructor(now: () => number) {
    this.recorder = new Recorder(now);
  }

  /** Teams takes `call` in (what it holds changes now, whether or not the sender is still waiting for the answer); the ms its answer takes. */
  readonly arrive = (call: Call): number => {
    const { pathname } = new URL(call.url); // (the Bot Connector's path starts at /v3, after the service URL's own)
    const request = {
      path: pathname.slice(pathname.indexOf("/v3/")),
      json: call.body ? (JSON.parse(call.body) as unknown) : undefined,
    };
    const reply =
      call.method === "POST"
        ? answerPost(this.recorder, request)
        : answerEdit(this.recorder, request, call.method === "PUT" ? "update" : "delete");
    this.replies.set(call, json(reply.status, reply.json));
    return call.body.includes('"streamType":"streaming"') ? this.slowAnswers : 0;
  };

  /** What Teams answers `call`. */
  readonly answer = (call: Call): Response => {
    const reply = this.replies.get(call);
    if (reply === undefined) throw new Error("a request Teams never took in");
    return reply;
  };

  /**
   * What the person reads in the chat, message by message: a stream's text so far, or its final, or what an edit made of it; one
   * Teams closed itself keeps the text it had. The reply's lead is coloured by the Teams renderer (a span); the person reads the words.
   */
  visible(): string[] {
    const shown = new Map<string, string>();
    for (const { op, activity, activityId, streamId } of this.recorder.records) {
      const text = typeof activity["text"] === "string" ? activity["text"] : "";
      if (op === "delete") shown.delete(activityId ?? "");
      else if (op === "update") shown.set(activityId ?? "", text);
      else if (op === "stream") {
        const kind = streamInfo(activity)?.["streamType"];
        if (kind === "streaming" || kind === "final") shown.set(streamId ?? "", text);
      } else if (activityId !== undefined) shown.set(activityId, text);
    }
    return [...shown.values()].map((text) => text.replace(/<\/?span[^>]*>/g, "")).filter((text) => text !== "");
  }
}

/** The assistant's world with Alice's chat on the real Teams surface. */
class TeamsWorld extends AssistantWorld {
  readonly teams: FakeTeams;
  readonly inChat = new TeamsChat(() => this.clock.monotonicMs() / 1000);
  private readonly personal: Conversation;

  constructor() {
    super();
    this.teams = new FakeTeams(this.clock);
    this.teams.delayMs = this.inChat.arrive;
    this.teams.answers = [this.inChat.answer];
    const { outbox } = build({ teams: this.teams });
    const surface = new TeamsSurface({
      mode: "direct",
      outbox,
      acks: new AckRegistry(this.clock),
      clock: this.clock,
      random: new SeededRandom(3),
      style: DEFAULT_STYLE,
      renderers: RENDERERS,
      masker: noMasking,
      files: { fetchFile: () => Promise.resolve(err({ kind: "file_refused", reason: "none" })) },
    });
    const wire = { ...reference("a:1on1"), conversation: { id: "a:1on1", conversationType: "personal" } };
    this.personal = surface.conversation({ id: "a:1on1", kind: "personal", tenantId: "t", wire });
  }

  override conversation(): Conversation {
    return this.personal;
  }
}

async function world() {
  const w = new TeamsWorld();
  await w.link(ALICE);
  const p = proactiveWorld({
    on: { store: w.store, clock: w.clock },
    receipts: w.receipts,
    conversationFor: () => w.conversation(),
  });
  /** A live event of the turn answering the person's message, let run through. */
  const live = async (name: string, data: JsonObject): Promise<void> => {
    w.feed.push(name, { message_id: "msg-1", ...data });
    await flushMicrotasks();
  };
  const said = (text: string) =>
    settle(w.clock, p.proactive.handle(ALICE, w.reference(), { type: "assistant.say", event_id: "e-1", text }));
  assert.equal(await settle(w.clock, w.say("#302取消")), true);
  await w.clock.advance(2_000); // (past Teams' second between a stream's requests)
  return { w, live, said };
}

const REFUSED_SAY = "已取消 #302，不再排队。另外现在只剩 #352 一件还在排队，等终端当前这一轮结束就会发出。";
const REWRITTEN = "⏳ 现在只剩夜间构建的进度汇报还在排队：之前的发布进度汇报已取消，不再排队。";

test("a say refused while its words wait for their second, then rewritten, leaves exactly one reply: the rewritten one", async () => {
  const { w, live, said } = await world();
  await live("toolTextDelta", { turn_message_id: "msg-1", tool: SAY_TOOL, text: REFUSED_SAY.slice(0, 20) });
  await live("toolTextDelta", { turn_message_id: "msg-1", tool: SAY_TOOL, text: REFUSED_SAY }); // (waits for its second)
  await live("toolTextVoid", { turn_message_id: "msg-1", tool: SAY_TOOL }); // (Claw refused the say: bare_item_number)
  await w.clock.advance(1_500); // (its second passes)
  await live("toolTextDelta", { turn_message_id: "msg-1", tool: SAY_TOOL, text: REWRITTEN }); // (the rewrite's words are not streamed)
  assert.equal(await said(REWRITTEN), "delivered");
  assert.deepEqual(w.inChat.visible(), [REWRITTEN]);
  assert.deepEqual(w.inChat.recorder.refusals, [], "no request was sent that Teams refuses");
  assert.ok(!w.teams.committed.includes(REFUSED_SAY), "the refused say's words never reached Teams");
});

test("a say refused after its words were all streamed, then rewritten, leaves exactly one reply: the rewritten one", async () => {
  const { w, live, said } = await world();
  await live("toolTextDelta", { turn_message_id: "msg-1", tool: SAY_TOOL, text: REFUSED_SAY });
  await w.clock.advance(1_500);
  assert.deepEqual(w.inChat.visible(), [REFUSED_SAY], "the words are in the chat as a preview");
  await live("toolTextVoid", { turn_message_id: "msg-1", tool: SAY_TOOL });
  assert.equal(await said(REWRITTEN), "delivered");
  assert.deepEqual(w.inChat.visible(), [REWRITTEN]);
  assert.deepEqual(w.inChat.recorder.refusals, [], "no request was sent that Teams refuses");
});

test("a say that goes through after streaming its words leaves exactly one reply: those words, whole", async () => {
  const { w, live, said } = await world();
  await live("toolTextDelta", { turn_message_id: "msg-1", tool: SAY_TOOL, text: REWRITTEN.slice(0, 20) });
  await w.clock.advance(1_500);
  assert.equal(await said(REWRITTEN), "delivered");
  assert.deepEqual(w.inChat.visible(), [REWRITTEN]);
});

test("a say refused while its words are on their way to Teams, which is slow to answer, then rewritten, leaves exactly one reply", async () => {
  const { w, live, said } = await world();
  w.inChat.slowAnswers = 800;
  await live("toolTextDelta", { turn_message_id: "msg-1", tool: SAY_TOOL, text: REFUSED_SAY.slice(0, 20) });
  await w.clock.advance(1_000); // (Teams answered it)
  await live("toolTextDelta", { turn_message_id: "msg-1", tool: SAY_TOOL, text: REFUSED_SAY });
  await w.clock.advance(900); // (the update is sent: Teams holds the words, and its answer is on its way)
  assert.deepEqual(w.inChat.visible(), [REFUSED_SAY], "Teams holds the refused say's words");
  await live("toolTextVoid", { turn_message_id: "msg-1", tool: SAY_TOOL }); // (Claw refused the say)
  assert.equal(await said(REWRITTEN), "delivered");
  assert.deepEqual(w.inChat.visible(), [REWRITTEN]);
  assert.deepEqual(w.inChat.recorder.refusals, [], "no request was sent that Teams refuses");
});
