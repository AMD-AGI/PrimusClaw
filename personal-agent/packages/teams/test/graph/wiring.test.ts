// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * How the Microsoft sign-in is wired into the Teams worker: built only when its setting is on, with the bot's own token, and
 * offered to core as the surface's `delegated` (so `/unlink` and help find it); a surface without it offers none.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { err, silentLogger, type UserRef } from "@primusclaw/personal-agent";

import { graphOf } from "../../src/assembly/worker.js";
import { StartupError, type Outbound } from "../../src/assembly/outbound.js";
import { teamsSettingsFromEnv } from "../../src/config/env.js";
import { DEFAULT_CONNECTOR_HOSTS } from "../../src/connector/hosts.js";
import { DEFAULT_STYLE } from "../../src/config/style.js";
import { AckRegistry } from "../../src/messenger/acks.js";
import { noMasking } from "../../src/messenger/masker.js";
import { TeamsSurface } from "../../src/surface.js";
import { RENDERERS } from "../../src/views/index.js";
import { FakeClock } from "../../../../test-support/clock.js";
import { SeededRandom } from "../../../../test-support/random.js";
import { FakeBotToken, FakeTokenService, RecordingOutbox, TEAMS_USER } from "./support.js";

const ENV = {
  OUTBOUND_MODE: "direct",
  SERVICEBUS_LISTEN_CONNECTION_STRING: "l",
  BOT_MSI_CLIENT_ID: "11111111-2222-3333-4444-555555555555",
  TEAMS_GRAPH_ENABLED: "on",
  TEAMS_GRAPH_CONNECTION: "graph-connection",
};

function deps(fake: FakeTokenService) {
  return {
    clock: new FakeClock(),
    logger: silentLogger,
    fetch: ((url: string | URL | Request, init?: RequestInit) => fake.fetch(url, init)) as typeof fetch,
  };
}

function outbound(tokens: FakeBotToken | undefined): Outbound {
  return { outbox: new RecordingOutbox(), tokens, policy: DEFAULT_CONNECTOR_HOSTS, close: () => Promise.resolve() };
}

const ASKER: UserRef = { id: "aad", channelUserId: TEAMS_USER, name: "", email: "" };

test("with the setting off nothing is built", () => {
  const off = { ...ENV, TEAMS_GRAPH_ENABLED: "off" };
  assert.equal(
    graphOf(teamsSettingsFromEnv(off), outbound(new FakeBotToken()), deps(new FakeTokenService())),
    undefined,
  );
});

test("with the setting on the sign-in is built with the bot's token, and signing out reaches the service the setting names", async () => {
  const fake = new FakeTokenService();
  const graph = graphOf(teamsSettingsFromEnv(ENV), outbound(new FakeBotToken()), deps(fake));
  assert.ok(graph);
  fake.signedIn.set(TEAMS_USER, "graph-token-1");
  assert.equal(await graph.signOut(ASKER), true);
  assert.equal(fake.signedIn.has(TEAMS_USER), false);
  assert.equal(fake.seen[0]?.query.get("connectionName"), "graph-connection");
});

test("a worker that holds no bot token cannot build it: it stops at start", () => {
  assert.throws(
    () => graphOf(teamsSettingsFromEnv(ENV), outbound(undefined), deps(new FakeTokenService())),
    StartupError,
  );
});

test("the surface offers the sign-in to core as `delegated`, and a surface without one offers none", async () => {
  const fake = new FakeTokenService();
  const graph = graphOf(teamsSettingsFromEnv(ENV), outbound(new FakeBotToken()), deps(fake));
  assert.ok(graph);
  const clock = new FakeClock();
  const parts = {
    mode: "direct" as const,
    outbox: new RecordingOutbox(),
    acks: new AckRegistry(clock),
    clock,
    random: new SeededRandom(3),
    style: DEFAULT_STYLE,
    renderers: RENDERERS,
    masker: noMasking,
    files: { fetchFile: () => Promise.resolve(err({ kind: "file_refused" as const, reason: "none" })) },
  };
  assert.equal(new TeamsSurface(parts).delegated, undefined);
  const surface = new TeamsSurface({ ...parts, delegated: graph });
  assert.equal(await surface.delegated?.signOut(ASKER), true);
});
