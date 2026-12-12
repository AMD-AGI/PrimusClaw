// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The notification entry is off unless its own setting turns it on: with notifications on and
 * `CLAW_NOTIFY_ENTRY_ENABLED` unset, no route is registered, the authentication hook does not take the entry's path, and the
 * router has no notifications_read.
 * Its own process, because the setting is read once when the config module loads.
 */
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

process.env.CLAW_NOTIFICATIONS_ENABLED = "true";
delete process.env.CLAW_NOTIFY_ENTRY_ENABLED;

const { notifyEntryEnabled, isNotifyEntryRoute } = await import("../src/auth/notify-caller.js");
const { registerNotificationEntryRoutes } = await import("../src/routes/notifications.js");
const { noticesReadOn } = await import("../src/assistant/notices-read.js");
const { AFTER_READ_TOOLS, ROUTER_ASSISTANT_READS } = await import("../src/assistant/read-tools.js");

test("with notifications on but the entry's setting unset, the entry is off, has no routes, and the router no tool", async () => {
  assert.equal(notifyEntryEnabled(), false);
  assert.equal(noticesReadOn(), false);
  assert.ok(!AFTER_READ_TOOLS.includes("notifications_read") && !ROUTER_ASSISTANT_READS.includes("notifications_read"));
  const app = Fastify();
  try {
    await registerNotificationEntryRoutes(app);
    await app.ready();
    assert.equal(app.hasRoute({ method: "POST", url: "/v1/notifications" }), false);
    assert.equal(app.hasRoute({ method: "GET", url: "/v1/notifications/:id" }), false);
    assert.equal((await app.inject({ method: "POST", url: "/v1/notifications", payload: {} })).statusCode, 404);
  } finally {
    await app.close();
  }
});

test("the entry's paths are exactly the create and the read of one notice", () => {
  assert.equal(isNotifyEntryRoute("POST", "/v1/notifications"), true);
  assert.equal(isNotifyEntryRoute("GET", "/v1/notifications/0b6e0a52-7f2c-4d8e-9a0c-1b2c3d4e5f60"), true);
  assert.equal(isNotifyEntryRoute("HEAD", "/v1/notifications/abc"), true);
  for (const [method, path] of [
    ["GET", "/v1/notifications"], ["DELETE", "/v1/notifications/abc"], ["POST", "/v1/notifications/abc"],
    ["GET", "/v1/notifications/abc/recipients"], ["POST", "/v1/notifications/abc/recipients/me/state"], ["GET", "/v1/notification-subscriptions"], ["POST", "/v1/notifications/"],
  ] as const) assert.equal(isNotifyEntryRoute(method, path), false, `${method} ${path}`);
});
