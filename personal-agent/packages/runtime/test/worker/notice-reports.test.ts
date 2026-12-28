// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { it } from "node:test";
import { neutralPlugins } from "@primusclaw/personal-agent";
import { FakeExchange } from "../../../../test-support/routing/fixtures.js";
import { advanceSeconds, openFileTestStore, type FileTestStore } from "../../../../test-support/store.js";
import { reportNotice, retryNoticeReports } from "../../src/worker/notice-reports.js";
import { json, RecordingLogger, Wire } from "../claw/wire.js";

function setup(file: FileTestStore) {
  const wire = new Wire(() => json(503, { message: "private response" }));
  const logger = new RecordingLogger();
  const exchange = new FakeExchange();
  const base = { store: file.store, claw: wire.client(), logger, exchange, plugins: neutralPlugins() };
  const link = (user = "a", owner = "owner-a", key = "key-a") => {
    const links = file.store.links;
    assert.equal(links.redeemPending(user, user, links.stashPending(key)), "ok");
    links.setClawUserId(user, owner);
  };
  const pending = () => file.raw.prepare("SELECT * FROM notice_reports ORDER BY aad_id").all();
  return { base, wire, link, pending };
}

it("keeps the first report through restart, backs off to one hour, and forgets an acknowledged retry", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link, pending } = setup(file);
  link();
  await reportNotice(base, "a", "n1", "delivered", "owner-a");
  await reportNotice(base, "a", "n1", "blocked", "owner-a");
  assert.equal(pending().length, 1);
  assert.doesNotMatch(JSON.stringify([pending(), base.logger.lines]), /key-a|private response/);
  base.store.close();
  const restarted = { ...base, store: file.reopen() };
  let tries = 1;
  for (const delay of [60, 120, 240, 480, 960, 1920, 3600, 3600]) {
    advanceSeconds(file.clock, delay - 1);
    await retryNoticeReports(restarted);
    assert.equal(wire.sent.length, tries);
    advanceSeconds(file.clock, 1);
    await retryNoticeReports(restarted);
    assert.equal(wire.sent.length, ++tries);
  }
  wire.answer = () => json(200, { ok: true, data: { state: "delivered" } });
  advanceSeconds(file.clock, 3600);
  await retryNoticeReports(restarted);
  assert.deepEqual(pending(), []);
  for (const call of wire.sent) assert.deepEqual(call.body, { state: "delivered" });
});

it("retries pending, ambiguous and malformed replies, stopping at a final state or an expired notice", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link, pending } = setup(file);
  link();
  const conflict = (state: string) =>
    json(409, { ok: false, error: "not_held", message: `the notice is ${state} for you, not held` });
  wire.answer = () => conflict("pending");
  await reportNotice(base, "a", "n1", "muted", "owner-a");
  for (const response of [
    json(404, { error: "no_route" }),
    json(409, { error: "not_held" }),
    json(200, { ok: false }),
    json(200, { ok: true, data: { state: "delivered" } }),
    json(429, {}),
  ]) {
    wire.answer = () => response;
    advanceSeconds(file.clock, 3600);
    await retryNoticeReports(base);
    assert.equal(pending().length, 1);
  }
  wire.answer = () => conflict("unreachable");
  advanceSeconds(file.clock, 3600);
  await retryNoticeReports(base);
  assert.equal(wire.sent.length, 7);
  assert.deepEqual(pending(), []);
  wire.answer = () => json(404, { ok: false, error: "not_found" });
  await reportNotice(base, "a", "n2", "blocked", "owner-a");
  assert.deepEqual(pending(), []);
});

it("two workers claim once; a late answer cannot remove a new report after unlink", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link, pending } = setup(file);
  link();
  await reportNotice(base, "a", "n1", "muted", "owner-a");
  advanceSeconds(file.clock, 60);
  let answer!: (response: Response) => void;
  const reply = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  wire.answer = () => reply;
  const retry = retryNoticeReports(base);
  await retryNoticeReports({ ...base, store: file.reopen() });
  assert.equal(wire.sent.length, 2);
  base.store.links.unlink("a");
  assert.deepEqual(pending(), []);
  link();
  wire.answer = () => json(503, {});
  await reportNotice(base, "a", "n1", "blocked", "owner-a");
  answer(json(200, { ok: true, data: { state: "muted" } }));
  await retry;
  assert.deepEqual(
    pending().map((row) => row["state"]),
    ["blocked"],
  );
});

it("isolates recipients of one notice and rereads the key without following a different account", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link, pending } = setup(file);
  link();
  link("b", "owner-b", "key-b");
  await reportNotice(base, "a", "n1", "delivered", "owner-a");
  await reportNotice(base, "b", "n1", "blocked", "owner-b");
  assert.equal(pending().length, 2);
  link("a", "other", "other-key");
  await reportNotice(base, "a", "n1", "delivered", "owner-a");
  link("b", "owner-b", "renewed");
  wire.answer = () => json(200, { ok: true, data: { state: "blocked" } });
  advanceSeconds(file.clock, 60);
  await retryNoticeReports(base);
  assert.deepEqual(
    wire.sent.map((s) => [s.headers.get("authorization"), s.body]),
    [
      ["Bearer key-a", { state: "delivered" }],
      ["Bearer key-b", { state: "blocked" }],
      ["Bearer renewed", { state: "blocked" }],
    ],
  );
  assert.deepEqual(pending(), []);
});

it("waits for a bound person's own token and clears pending reports when the binding changes", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, pending } = setup(file);
  const { links } = base.store;
  links.setBoundClawUser("a", "owner-a", "original");
  await reportNotice(base, "a", "n1", "delivered", "owner-a");
  base.exchange.tokens.set("a", "changed");
  advanceSeconds(file.clock, 60);
  await retryNoticeReports(base);
  assert.equal(wire.sent.length, 0);
  assert.equal(pending().length, 1);
  links.setBoundClawUser("a", "owner-a", "changed");
  advanceSeconds(file.clock, 120);
  await retryNoticeReports(base);
  assert.equal(wire.sent[0]?.headers.get("authorization"), "Bearer changed");
  links.setBoundClawUser("a", "other", "another");
  assert.deepEqual(pending(), []);
  await reportNotice(base, "a", "n2", "muted", "other");
  assert.equal(pending().length, 1);
  links.forgetBound("a");
  assert.deepEqual(pending(), []);
});

const DAY = 24 * 60 * 60;

it("a revoked key stops at seven days from creation, even across restart, duplicates and later retries", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link, pending } = setup(file);
  link();
  wire.answer = () => json(401, { error: "sensitive", message: "private response" });
  await reportNotice(base, "a", "n1", "blocked", "owner-a");
  for (let hour = 1; hour < 7 * 24; hour++) {
    advanceSeconds(file.clock, 3600);
    await retryNoticeReports(base);
  }
  assert.equal(wire.sent.length, 168);
  await reportNotice(base, "a", "n1", "blocked", "owner-a");
  base.store.close();
  const restarted = { ...base, store: file.reopen() };
  advanceSeconds(file.clock, 3599);
  await retryNoticeReports(restarted);
  assert.equal(pending().length, 1);
  advanceSeconds(file.clock, 1);
  await retryNoticeReports(restarted);
  assert.deepEqual(pending(), []);
  advanceSeconds(file.clock, 100 * DAY);
  await retryNoticeReports(restarted);
  assert.equal(wire.sent.length, 168);
  assert.equal(base.logger.lines.length, 168);
  assert.deepEqual(base.logger.lines[0]?.fields, { status: 401 });
  assert.doesNotMatch(JSON.stringify(base.logger.lines), /sensitive|private response|key-a|owner-a|n1/);
});

it("sweeps a credentialless backlog outside the claim budget, including reports not due yet", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link, pending } = setup(file);
  base.store.links.setBoundClawUser("a", "owner-a", "unavailable");
  for (let i = 0; i < 45; i++) await reportNotice(base, "a", `n${String(i)}`, "muted", "owner-a");
  advanceSeconds(file.clock, 7 * DAY - 60);
  await retryNoticeReports(base);
  assert.equal(pending().length, 45);
  assert.equal(wire.sent.length, 0);
  // A rollback can leave the new table untouched while removing the account.
  file.raw.prepare("DELETE FROM bound_users WHERE aad_id = ?").run("a");
  link("b", "owner-b", "key-b");
  await reportNotice(base, "b", "fresh", "delivered", "owner-b");
  wire.answer = () => json(200, { ok: true, data: { state: "delivered" } });
  advanceSeconds(file.clock, 60);
  await retryNoticeReports(base);
  assert.deepEqual(pending(), []);
  assert.deepEqual(
    wire.sent.map((s) => s.rawPath),
    Array<string>(2).fill("/v1/notifications/fresh/recipients/me/state"),
  );
});

it("does not use a replacement key before its owner is known", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link, pending } = setup(file);
  link();
  await reportNotice(base, "a", "n1", "delivered", "owner-a");
  const { links } = base.store;
  assert.equal(links.redeemPending("a", "a", links.stashPending("replacement")), "ok");
  assert.ok(links.needsClawUserId("a"));
  advanceSeconds(file.clock, 60);
  await retryNoticeReports(base);
  assert.equal(wire.sent.length, 1);
  assert.equal(pending().length, 1);
  links.setClawUserId("a", "owner-b");
  assert.deepEqual(pending(), []);
});

it("does not look up a refreshed token for a different binding while an exchange is in flight", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, pending } = setup(file);
  let lookups = 0;
  base.plugins = neutralPlugins({
    identityLookup: {
      ownerOfKey: () => {
        lookups++;
        return Promise.resolve(undefined);
      },
    },
  });
  base.store.links.setBoundClawUser("a", "owner-a", "original");
  base.exchange.tokens.set("a", "refreshed");
  const sending = reportNotice(base, "a", "n1", "delivered", "owner-a");
  assert.deepEqual(base.exchange.asked, ["a"]);
  base.store.links.setBoundClawUser("a", "owner-b", "other");
  await sending;
  assert.equal(lookups, 0);
  assert.equal(wire.sent.length, 0);
  assert.deepEqual(pending(), []);
});

it("does not POST when the report expires during credential lookup", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, pending } = setup(file);
  base.store.links.setBoundClawUser("a", "owner-a", "original");
  await reportNotice(base, "a", "n1", "muted", "owner-a");
  base.exchange.tokens.set("a", "original");
  advanceSeconds(file.clock, 7 * DAY - 1);
  const retry = retryNoticeReports(base);
  advanceSeconds(file.clock, 1);
  await retry;
  assert.equal(wire.sent.length, 0);
  assert.deepEqual(pending(), []);
});

it("logs a transport category instead of request or error content", async (t) => {
  const file = openFileTestStore();
  t.after(() => {
    file.close();
  });
  const { base, wire, link } = setup(file);
  link();
  wire.answer = () => {
    throw new Error("private response");
  };
  await reportNotice(base, "a", "n1", "muted", "owner-a");
  assert.deepEqual(base.logger.lines[0]?.fields, { error: "unreachable" });
  assert.doesNotMatch(JSON.stringify(base.logger.lines), /private response|key-a|n1/);
});
