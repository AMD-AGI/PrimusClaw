// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A notice a platform service sent through Claw (`service.notice`): shown with every word of the service's as literal text, held
// in quiet hours like any push, and, once a held one is sent, Claw is told with the person's own key so their state moves on.
import assert from "node:assert/strict";
import { it } from "node:test";

import type { JsonObject } from "../../src/json.js";
import type { Prefs } from "../../src/ports/store/people.js";
import { serviceNoticeMarkdown } from "../../src/proactive/service-notice.js";
import { wantedTypes, SERVICE_NOTICE_TYPES_VERSION } from "../../src/subscriptions/event-types.js";
import { sentTexts } from "../../../../test-support/assistant/proactive-chat.js";
import { ALICE, at, world } from "../../../../test-support/assistant/proactive-world.js";

function notice(over: JsonObject = {}): JsonObject {
  return {
    event_id: "ev-n1",
    type: "service.notice",
    occurred_at: "2026-12-01T08:00:00.000Z",
    user_id: ALICE,
    notification_id: "n-1",
    source: "pulse",
    event_type: "ci.failed",
    title: "CI failed on #672",
    body: "Two jobs failed.",
    fields: [{ key: "repo", value: "o/r" }],
    links: [{ label: "Open", url: "https://ci.example.com/run/1" }],
    ...over,
  };
}

it("a notice is shown with its title, source, body, fields and https links, every word literal", () => {
  const md = serviceNoticeMarkdown(
    notice({
      title: "**urgent** [click](https://evil.example.com)",
      body: "line one\n\n<b>two</b>",
      links: [
        { label: "Open", url: "https://ci.example.com/run/1" },
        { label: "plain", url: "http://ci.example.com/x" },
        { label: "creds", url: "https://u:p@ci.example.com/x" },
      ],
    }),
  );
  assert.equal(md.split("\n\n")[0], "**\\*\\*urgent\\*\\* \\[click\\]\\(https://evil\\.example\\.com\\)**");
  assert.ok(md.includes("_pulse_"));
  assert.ok(md.includes("\\<b\\>two\\</b\\>"));
  assert.ok(md.includes("- repo: o/r"));
  assert.ok(md.includes("[Open](https://ci.example.com/run/1)"));
  const shown = [...md.matchAll(/\]\(([^)\s]+)\)/gu)].map((m) => new URL(m[1] ?? ""));
  assert.deepEqual(
    shown.map((u) => [u.protocol, u.username, u.password]),
    [["https:", "", ""]],
    "only https links without credentials are shown",
  );
});

it("a notice reaches a person who may be reached at once, as rich text whose written URLs stay text", async () => {
  const w = world({ now: at(12) });
  const out = await w.proactive.handle(ALICE, w.reference, notice());
  assert.equal(out, "delivered");
  assert.ok(sentTexts(w.surface.outbox).some((t) => t.startsWith("**CI failed on \\#672**")));
  const bodies = w.surface.outbox.flatMap((r) => (r.op === "send" || r.op === "post" ? [r.message.body] : []));
  assert.deepEqual(
    bodies.map((b) => (b.type === "rich" ? b.bareLinks : b.type)),
    [false],
  );
});

it("an ampersand and a quote are shown without a backslash", () => {
  const md = serviceNoticeMarkdown(notice({ title: 'Lint & test "retry"', body: "", fields: [], links: [] }));
  assert.equal(md.split("\n\n")[0], '**Lint & test "retry"**');
});

it("in quiet hours it is held; when released it is sent and Claw is told, a failure to tell it failing nothing", async () => {
  const told: Array<[string, string, string]> = [];
  let fail = false;
  const w = world({
    now: at(23),
    reportNoticeState: (userId, id, state) => {
      if (fail) return Promise.reject(new Error("claw down"));
      told.push([userId, id, state]);
      return Promise.resolve();
    },
  });
  w.store.prefs.setQuiet(ALICE, ["22:00", "08:00"]);
  assert.equal(await w.proactive.handle(ALICE, w.reference, notice()), "held");
  assert.equal(w.surface.outbox.length, 0);
  w.clock.setEpochMs(at(8, 5, 28) * 1000);
  await w.release.releaseDue();
  assert.ok(sentTexts(w.surface.outbox).some((t) => t.startsWith("**CI failed on \\#672**")));
  assert.deepEqual(told, [[ALICE, "n-1", "delivered"]]);
  // A second one released while Claw cannot be reached is still sent.
  fail = true;
  w.clock.setEpochMs(at(23) * 1000);
  assert.equal(
    await w.proactive.handle(
      ALICE,
      w.reference,
      notice({ event_id: "ev-n2", notification_id: "n-2", title: "second" }),
    ),
    "held",
  );
  w.clock.setEpochMs(at(8, 5, 28) * 1000 + 86_400_000);
  await w.release.releaseDue();
  assert.ok(sentTexts(w.surface.outbox).some((t) => t.startsWith("**second**")));
});

it("a held notice for a person who blocked the bot is tried once, not held again, and Claw is told blocked", async () => {
  const told: Array<[string, string, string]> = [];
  const w = world({
    now: at(23),
    reportNoticeState: (userId, id, state) => {
      told.push([userId, id, state]);
      return Promise.resolve();
    },
  });
  w.store.prefs.setQuiet(ALICE, ["22:00", "08:00"]);
  assert.equal(await w.proactive.handle(ALICE, w.reference, notice()), "held");
  let tries = 0;
  const conversation = w.surface.conversation.bind(w.surface);
  w.surface.conversation = (ref) =>
    Object.assign(conversation(ref), {
      send: () => {
        tries += 1;
        return Promise.reject(Object.assign(new Error("status 403"), { recipientBlocked: true }));
      },
    });
  w.clock.setEpochMs(at(8, 5, 28) * 1000);
  await w.release.releaseDue();
  await w.release.releaseDue();
  assert.equal(tries, 1);
  assert.deepEqual(w.store.held.usersWithHeld(), []);
  assert.deepEqual(told, [[ALICE, "n-1", "blocked"]]);
});

it("a subscription asks for the services' notices first, and falls back to the rungs before them", () => {
  for (const understood of [true, false]) {
    const [best] = wantedTypes(understood);
    assert.ok(best);
    assert.equal(best.version, SERVICE_NOTICE_TYPES_VERSION);
    assert.ok(best.types.includes("service.notice"));
    assert.ok(
      wantedTypes(understood)
        .slice(1)
        .some((rung) => !rung.types.includes("service.notice")),
    );
  }
});

it("a notice from a source the person muted is answered muted and not shown; another source still reaches them", async () => {
  const w = world({ now: at(12) });
  w.store.prefs.setMutedSources(ALICE, ["pulse"]);
  assert.deepEqual(w.store.prefs.getPrefs(ALICE).mutedSources, ["pulse"]);
  assert.equal(await w.proactive.handle(ALICE, w.reference, notice()), "muted");
  assert.equal(w.surface.outbox.length, 0);
  assert.equal(
    await w.proactive.handle(ALICE, w.reference, notice({ event_id: "ev-n3", source: "dispatron", title: "other" })),
    "delivered",
  );
});

it("a preferences store that has no muted sources mutes nothing", async () => {
  const w = world({ now: at(12) });
  const getPrefs = w.store.prefs.getPrefs.bind(w.store.prefs);
  w.store.prefs.getPrefs = (userId) =>
    Object.fromEntries(Object.entries(getPrefs(userId)).filter(([key]) => key !== "mutedSources")) as unknown as Prefs;
  assert.equal(await w.proactive.handle(ALICE, w.reference, notice()), "delivered");
});

it("a source muted while its notice was held is not shown on release, and Claw is told it was muted", async () => {
  const told: Array<[string, string, string]> = [];
  const w = world({
    now: at(23),
    reportNoticeState: (userId, id, state) => {
      told.push([userId, id, state]);
      return Promise.resolve();
    },
  });
  w.store.prefs.setQuiet(ALICE, ["22:00", "08:00"]);
  assert.equal(await w.proactive.handle(ALICE, w.reference, notice()), "held");
  w.store.prefs.setMutedSources(ALICE, ["pulse"]);
  w.clock.setEpochMs(at(8, 5, 28) * 1000);
  await w.release.releaseDue();
  assert.equal(w.surface.outbox.length, 0);
  assert.deepEqual(told, [[ALICE, "n-1", "muted"]]);
});

for (const blocked of [true, false]) {
  it(`a later ${blocked ? "block" : "send failure"} cannot replace a finished outcome or requeue the message`, async () => {
    const reports: string[] = [];
    const w = world({
      reportNoticeState: (userId, id, state) => {
        reports.push(`${userId}/${id}/${state}`);
        return Promise.reject(new Error("offline"));
      },
    });
    for (const id of ["first", "silent", "last"]) {
      w.store.held.holdEvent(ALICE, notice({ event_id: id, notification_id: id, source: id }));
    }
    w.store.prefs.setMutedSources(ALICE, ["silent"]);
    const send = w.proactive.deliveries.send.bind(w.proactive.deliveries);
    let fail = true;
    w.proactive.deliveries.send = (user, ref, event) => {
      if (event["notification_id"] === "last" && fail) {
        fail = false;
        return Promise.reject(Object.assign(new Error("send failed"), { recipientBlocked: blocked }));
      }
      return send(user, ref, event);
    };
    await w.release.releaseDue();
    await w.release.releaseDue();
    assert.deepEqual(reports, [
      `${ALICE}/first/delivered`,
      `${ALICE}/silent/muted`,
      `${ALICE}/last/${blocked ? "blocked" : "delivered"}`,
    ]);
    assert.equal(w.surface.outbox.length, blocked ? 1 : 2);
    assert.deepEqual(w.store.held.usersWithHeld(), []);
  });
}
