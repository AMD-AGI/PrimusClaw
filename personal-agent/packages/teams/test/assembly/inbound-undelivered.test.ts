// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A reply that was not delivered while an inbound message is handled: the message is completed, not abandoned for redelivery
 * (a redelivery would run again what the handler did before the send), its activity is marked processed by its id (so a second
 * copy of the activity with that id is dropped too), and any other failure still abandons it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeClock, flushMicrotasks } from "../../../../test-support/clock.js";
import { RecordingLogger } from "../../../../test-support/recording-logger.js";
import { inboundHandler } from "../../src/assembly/inbound.js";
import { UnaddressableError, UndeliverableError } from "../../src/connector/errors.js";
import { AckRegistry } from "../../src/messenger/acks.js";
import { openTestStore } from "../../../../test-support/store.js";
import { InboundConsumer } from "../../src/servicebus/consumer.js";
import { FakeBus, FakeReceiver, received } from "../servicebus/fakes.js";

const ACTIVITY = JSON.stringify({
  type: "message",
  id: "m-1",
  text: "/pause 30m",
  serviceUrl: "https://smba.trafficmanager.net/amer/",
  channelId: "msteams",
  from: { id: "29:a", aadObjectId: "aad-a", name: "Alice" },
  recipient: { id: "28:bot" },
  conversation: { id: "a:1on1", conversationType: "personal", tenantId: "t" },
});

/**
 * The activity, `copies` times (the ingress can queue one twice), through the real consumer and handler. The route is the
 * router's own idempotency check (`Router.handle`: an activity seen is dropped, one that was handled is marked after its handler
 * succeeded) around a handler that fails with `fail`. What the broker was told of each copy, what ran, what was logged.
 */
async function handled(fail: Error | undefined, copies = 1) {
  const clock = new FakeClock(Date.UTC(2026, 11, 1));
  const logger = new RecordingLogger();
  const { store } = openTestStore();
  let routed = 0;
  const handle = inboundHandler({
    acks: new AckRegistry(clock, logger),
    route: (event) => {
      if (store.idempotency.seen(event.id)) return Promise.resolve();
      routed += 1; // (what the handler did before the send)
      if (fail !== undefined) return Promise.reject(fail);
      store.idempotency.markProcessed(event.id);
      return Promise.resolve();
    },
    botName: "Bot",
    logger,
    markProcessed: (activityId) => {
      store.idempotency.markProcessed(activityId);
    },
  });
  const batches = Array.from({ length: copies }, (_, i) => [
    received(ACTIVITY, new Date(clock.epochMs()), `m-1-copy-${String(i)}`, 1),
  ]);
  const receiver = new FakeReceiver(batches);
  const bus = new FakeBus();
  bus.sessions = [receiver];
  const consumer = new InboundConsumer({ client: bus, queue: "q", receivers: 1, clock, handle, logger });
  const running = consumer.run();
  await flushMicrotasks();
  consumer.stop();
  await running;
  return { done: receiver.done.map(([kind]) => kind), routed, logger };
}

test("a reply that was not delivered completes the message: it is not redelivered", async () => {
  for (const error of [
    new UndeliverableError("status 403 BotNotInConversationRoster", {
      status: 403,
      code: "BotNotInConversationRoster",
    }),
    new UnaddressableError("not a Bot Connector host"),
  ]) {
    const { done, routed, logger } = await handled(error);
    assert.deepEqual(done, ["complete"], error.name);
    assert.equal(routed, 1);
    const line = logger.lines.find((l) => l.message.startsWith("a reply to an inbound message was not delivered"));
    assert.deepEqual(line?.fields, { error: error.name });
    assert.ok(!logger.dump().includes("pause"), "no text of the message or of the reply is logged");
  }
});

test("after a reply that was not delivered, a second copy of the activity is dropped, not run again", async () => {
  const refused = new UndeliverableError("status 403", { status: 403 });
  const { done, routed } = await handled(refused, 2);
  assert.deepEqual(done, ["complete", "complete"]);
  assert.equal(routed, 1); // the second copy found the activity processed
});

test("any other failure of the handler still abandons the message for redelivery", async () => {
  const { done, routed } = await handled(new Error("the store is gone"));
  assert.deepEqual(done, ["abandon"]);
  assert.equal(routed, 1);
  // (and the activity is not marked: the redelivered copy runs again)
  assert.equal((await handled(new Error("the store is gone"), 2)).routed, 2);
});
