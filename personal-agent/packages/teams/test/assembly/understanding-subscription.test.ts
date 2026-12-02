// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The notification subscription of a person the assistant understands, as the worker assembles it (`buildFeatures`, with Claw a
 * fake over real HTTP): it also asks for the events the assistant's actions come in (`assistant.action`). With
 * PA_ASSISTANT_UNDERSTANDING on and no one named that is every person the assistant is on for.
 */
import assert from "node:assert/strict";
import { after, before, it } from "node:test";

import { neutralPlugins, noMetrics, SecurityLog, silentLogger, type Settings } from "@primusclaw/personal-agent";
import {
  alsRequestScope,
  ChatLog,
  createClawClient,
  readSettings,
  systemClock,
} from "@primusclaw/personal-agent-runtime";
import { buildFeatures, type AssemblyBase } from "@primusclaw/personal-agent-runtime/worker";

import { FakeHttpServer } from "../../../../test-support/http-server.js";
import { RecordingLogger } from "../../../../test-support/recording-logger.js";
import { SeededRandom } from "../../../../test-support/random.js";
import { openTestStore } from "../../../../test-support/store.js";
import { FakeSurface } from "../../../../test-support/surface.js";
import { teamsShape } from "../../src/assembly/worker.js";
import { teamsSettingsFromEnv } from "../../src/config/env.js";

const SAM = "aad-s";
const ENV = { PROACTIVE_ENABLED: "1", NOTIFY_WEBHOOK_URL: "http://worker/claw-events" };

let claw: FakeHttpServer;

before(async () => {
  claw = await FakeHttpServer.start([
    {
      method: "GET",
      path: "/v1/notification-subscriptions",
      handle: () => ({ status: 200, json: { ok: true, data: [] } }),
    },
    {
      method: "POST",
      path: "/v1/notification-subscriptions",
      handle: () => ({ status: 200, json: { ok: true, data: { subscription_id: "sub-1", secret: "s" } } }),
    },
  ]);
});

after(async () => {
  await claw.close();
});

/** The event types of the subscription made for Sam when the worker has `env` and these assistant settings. */
async function typesAskedFor(env: Record<string, string>): Promise<string[]> {
  const settings: Settings = readSettings({
    TEAMS_ENCRYPTION_KEYS: "k",
    CLAW_API_URL: claw.url,
    SAFE_API_URL: "https://safe.example.com",
    PUBLIC_BASE_URL: "https://claw.example.com",
    ...env,
  });
  const { store } = openTestStore();
  const requestScope = alsRequestScope();
  const plugins = neutralPlugins();
  const base: AssemblyBase = {
    settings,
    shape: teamsShape(teamsSettingsFromEnv({}, { queues: false })),
    store,
    claw: createClawClient({ baseUrl: claw.url, clock: systemClock }),
    surface: new FakeSurface(),
    clock: systemClock,
    random: new SeededRandom(5),
    logger: silentLogger,
    metrics: noMetrics,
    securityLog: new SecurityLog(new RecordingLogger(), noMetrics, requestScope),
    requestScope,
    chatLog: new ChatLog(
      requestScope,
      (text) => text,
      () => Date.now() / 1000,
    ),
    plugins,
    exchange: plugins.tokenExchange,
    fetch: globalThis.fetch,
    env: ENV,
  };
  const features = buildFeatures(base);
  store.links.redeemPending(SAM, "Sam", store.links.stashPending("ak-sam"));
  const before = claw.requests.length;
  await features.gate.subscriptions?.ensure(SAM);
  const made = claw.requests
    .slice(before)
    .filter((r) => r.method === "POST" && r.path === "/v1/notification-subscriptions");
  assert.equal(made.length, 1);
  return (made[0]?.json as { event_types?: string[] }).event_types ?? [];
}

const ASSISTANT = { ASSISTANT_ENABLED: "1", PA_ASSISTANT_UNDERSTANDING: "on" };

it("with understanding on and no one named, everybody's subscription asks for the assistant's actions", async () => {
  const types = await typesAskedFor(ASSISTANT);
  assert.ok(types.includes("assistant.action"), types.join(","));
  assert.ok(types.includes("assistant.say"));
});

it('with "*", everybody the assistant is on for asks for them: so does a person named', async () => {
  assert.ok(
    (await typesAskedFor({ ...ASSISTANT, PA_ASSISTANT_UNDERSTANDING_USERS: "*" })).includes("assistant.action"),
  );
  assert.ok(
    (await typesAskedFor({ ...ASSISTANT, PA_ASSISTANT_UNDERSTANDING_USERS: SAM })).includes("assistant.action"),
  );
});

it("a person the list does not name, or understanding off, asks for the assistant's events and not its actions", async () => {
  const other = await typesAskedFor({ ...ASSISTANT, PA_ASSISTANT_UNDERSTANDING_USERS: "aad-someone" });
  assert.ok(other.includes("assistant.say") && !other.includes("assistant.action"), other.join(","));
  const off = await typesAskedFor({ ASSISTANT_ENABLED: "1" });
  assert.ok(off.includes("assistant.say") && !off.includes("assistant.action"), off.join(","));
});
