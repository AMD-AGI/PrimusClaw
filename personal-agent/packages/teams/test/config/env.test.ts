// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The Teams settings for Service Bus: a namespace reached as the worker's own identity, or the connection strings. The
 * outbound queue's side (the send connection string) is read with OUTBOUND_MODE=servicebus, the default;
 * OUTBOUND_MODE=direct posts to Teams itself and has no outbound queue.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { TeamsConfigError, teamsSettingsFromEnv, type Env } from "../../src/config/env.js";

const TENANT = "00000000-0000-0000-0000-0000000000b2";
const ISSUER = "https://oidc.example.com/prod";
const CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const SUBJECT = "claw-teams-agent-kv";
const NAMESPACE = "example-ns.servicebus.windows.net";

function refused(pattern: RegExp | string): (e: unknown) => boolean {
  return (e: unknown) =>
    e instanceof TeamsConfigError && (typeof pattern === "string" ? e.message === pattern : pattern.test(e.message));
}

test("with a namespace service bus needs no connection string and both queues use the worker identity", () => {
  const s = teamsSettingsFromEnv({
    SERVICEBUS_NAMESPACE: NAMESPACE.toUpperCase(),
    WORKER_IDENTITY_CLIENT_ID: CLIENT_ID,
    WORKER_IDENTITY_SUBJECT: SUBJECT,
    BOT_TENANT_ID: TENANT,
    BOT_ASSERTION_ISSUER: `${ISSUER}/`,
    BOT_ASSERTION_KEY_FILE: "/etc/claw-bot/private-key.pem",
  });
  assert.equal(s.bus.namespace, NAMESPACE);
  assert.equal(s.bus.listenConnectionString, "");
  assert.equal(s.bus.sendConnectionString, "");
  assert.deepEqual(s.workerIdentity, {
    clientId: CLIENT_ID,
    tenantId: TENANT,
    issuer: ISSUER,
    subject: SUBJECT,
    keyFile: "/etc/claw-bot/private-key.pem",
  });
});

test("without a namespace the connection strings are used as before", () => {
  const s = teamsSettingsFromEnv({ SERVICEBUS_LISTEN_CONNECTION_STRING: "l", SERVICEBUS_SEND_CONNECTION_STRING: "s" });
  assert.equal(s.workerIdentity, undefined);
  assert.equal(s.bus.namespace, "");
  assert.equal(s.bus.listenConnectionString, "l");
  assert.equal(s.bus.sendConnectionString, "s");
  assert.throws(() => teamsSettingsFromEnv({}), refused(/SERVICEBUS_LISTEN_CONNECTION_STRING/));
  assert.throws(
    () => teamsSettingsFromEnv({ SERVICEBUS_LISTEN_CONNECTION_STRING: "l" }),
    refused("SERVICEBUS_SEND_CONNECTION_STRING is required"),
  );
});

test("OUTBOUND_MODE=direct needs the inbound queue only: the send connection string is not required or kept", () => {
  const direct = { OUTBOUND_MODE: "direct", BOT_MSI_CLIENT_ID: CLIENT_ID, SERVICEBUS_LISTEN_CONNECTION_STRING: "l" };
  for (const env of [direct, { ...direct, SERVICEBUS_SEND_CONNECTION_STRING: "s" }]) {
    const s = teamsSettingsFromEnv(env);
    assert.equal(s.outboundMode, "direct");
    assert.equal(s.bus.listenConnectionString, "l");
    assert.equal(s.bus.sendConnectionString, "");
  }
  assert.throws(
    () => teamsSettingsFromEnv({ OUTBOUND_MODE: "direct", BOT_MSI_CLIENT_ID: CLIENT_ID }),
    refused(/SERVICEBUS_LISTEN_CONNECTION_STRING/),
  );
});

test("the release gate's test entry needs no bot identity and no queue, whichever mode the environment names", () => {
  for (const env of [{}, { OUTBOUND_MODE: "direct" }, { OUTBOUND_MODE: "servicebus" }]) {
    const s = teamsSettingsFromEnv(env, { queues: false });
    assert.equal(s.bot.msiClientId, "");
    assert.equal(s.bus.sendConnectionString, "");
  }
});

for (const namespace of ["sb://example-ns.servicebus.windows.net/", "primus-safe", "primus-safe.example.com"]) {
  test(`a namespace that is not a host name refuses to start: ${namespace}`, () => {
    const env: Env = { SERVICEBUS_NAMESPACE: namespace };
    assert.throws(() => teamsSettingsFromEnv(env), refused(/SERVICEBUS_NAMESPACE must be/));
  });
}

test("a namespace without the worker identity refuses to start", () => {
  assert.throws(
    () => teamsSettingsFromEnv({ SERVICEBUS_NAMESPACE: NAMESPACE }),
    refused(
      "SERVICEBUS_NAMESPACE needs the worker identity: set WORKER_IDENTITY_CLIENT_ID, BOT_TENANT_ID, " +
        "BOT_ASSERTION_ISSUER, WORKER_IDENTITY_SUBJECT, BOT_ASSERTION_KEY_FILE",
    ),
  );
});

test("the install link is read from the environment and must be https", () => {
  const base = {
    SERVICEBUS_LISTEN_CONNECTION_STRING: "x",
    SERVICEBUS_SEND_CONNECTION_STRING: "y",
  };
  assert.equal(teamsSettingsFromEnv(base).installHintUrl, "");
  assert.equal(
    teamsSettingsFromEnv({ ...base, TEAMS_INSTALL_HINT_URL: " https://teams.microsoft.com/l/app/x " }).installHintUrl,
    "https://teams.microsoft.com/l/app/x",
  );
  assert.throws(
    () => teamsSettingsFromEnv({ ...base, TEAMS_INSTALL_HINT_URL: "teams.microsoft.com/l/app/x" }),
    /TEAMS_INSTALL_HINT_URL/,
  );
});

test("a word of teams streaming that only an object's prototype knows is a typo that stops the worker", () => {
  // (Python: named.get("constructor", "") is "", so the setting is refused)
  for (const word of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.throws(
      () =>
        teamsSettingsFromEnv({
          SERVICEBUS_LISTEN_CONNECTION_STRING: "l",
          SERVICEBUS_SEND_CONNECTION_STRING: "s",
          TEAMS_STREAMING: word,
        }),
      TeamsConfigError,
      word,
    );
  }
});

// --- Microsoft Graph sign-in (TEAMS_GRAPH_*) -----------------------------------------------------------------------------------

const DIRECT = { OUTBOUND_MODE: "direct", SERVICEBUS_LISTEN_CONNECTION_STRING: "l", BOT_MSI_CLIENT_ID: CLIENT_ID };

test("the Microsoft sign-in is off unless TEAMS_GRAPH_ENABLED says on, and its other settings are not read then", () => {
  assert.equal(teamsSettingsFromEnv(DIRECT).graph, undefined);
  assert.equal(
    teamsSettingsFromEnv({ ...DIRECT, TEAMS_GRAPH_ENABLED: "off", TEAMS_GRAPH_CONNECTION: "c" }).graph,
    undefined,
  );
  assert.equal(
    teamsSettingsFromEnv({ SERVICEBUS_LISTEN_CONNECTION_STRING: "l", SERVICEBUS_SEND_CONNECTION_STRING: "s" }).graph,
    undefined,
  );
});

test("TEAMS_GRAPH_ENABLED=on needs the connection name, and takes the token service's default address", () => {
  const on = { ...DIRECT, TEAMS_GRAPH_ENABLED: "on" };
  assert.throws(() => teamsSettingsFromEnv(on), refused("TEAMS_GRAPH_CONNECTION is required"));
  assert.deepEqual(teamsSettingsFromEnv({ ...on, TEAMS_GRAPH_CONNECTION: "graph" }).graph, {
    connection: "graph",
    tokenServiceUrl: "https://token.botframework.com",
  });
});

test("TEAMS_GRAPH_ENABLED=on needs OUTBOUND_MODE=direct: the sign-in is fetched with the bot's own token", () => {
  const env = {
    SERVICEBUS_LISTEN_CONNECTION_STRING: "l",
    SERVICEBUS_SEND_CONNECTION_STRING: "s",
    TEAMS_GRAPH_ENABLED: "1",
  };
  assert.throws(
    () => teamsSettingsFromEnv({ ...env, TEAMS_GRAPH_CONNECTION: "graph" }),
    refused("TEAMS_GRAPH_ENABLED needs OUTBOUND_MODE=direct"),
  );
});

test("TEAMS_GRAPH_ENABLED is a strict switch: a word it does not know stops the worker", () => {
  assert.throws(
    () => teamsSettingsFromEnv({ ...DIRECT, TEAMS_GRAPH_ENABLED: "maybe" }),
    refused(/TEAMS_GRAPH_ENABLED must be on or off/u),
  );
});

test("the token service's address is https on a Bot Framework host (a trailing slash is dropped); any other stops the worker", () => {
  const on = { ...DIRECT, TEAMS_GRAPH_ENABLED: "on", TEAMS_GRAPH_CONNECTION: "graph" };
  assert.equal(
    teamsSettingsFromEnv({ ...on, TEAMS_TOKEN_SERVICE_URL: "https://europe.token.botframework.com/" }).graph
      ?.tokenServiceUrl,
    "https://europe.token.botframework.com",
  );
  for (const url of [
    "http://token.botframework.com",
    "https://token.attacker.example",
    "https://botframework.com.evil.example",
    "token.botframework.com",
  ]) {
    assert.throws(
      () => teamsSettingsFromEnv({ ...on, TEAMS_TOKEN_SERVICE_URL: url }),
      refused("TEAMS_TOKEN_SERVICE_URL must be an https address on a Bot Framework host"),
      url,
    );
  }
});

test("the release gate's test entry refuses the Microsoft sign-in instead of ignoring it", () => {
  assert.throws(
    () =>
      teamsSettingsFromEnv(
        { ...DIRECT, TEAMS_GRAPH_ENABLED: "on", TEAMS_GRAPH_CONNECTION: "graph" },
        { queues: false },
      ),
    refused("TEAMS_GRAPH_ENABLED is not available in the release gate's test entry"),
  );
});
