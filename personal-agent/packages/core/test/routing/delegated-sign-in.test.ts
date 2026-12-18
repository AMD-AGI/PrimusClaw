// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A channel that offers a sign-in of the person's own (`Surface.delegated`): `/unlink` clears it and says whether it did, and help
 * says what it is for and how to revoke it, in a 1:1 chat only. A channel without one is unchanged, word for word.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DelegatedAccess, UserRef } from "../../src/ports/surface.js";
import { FakeSurface } from "../../../../test-support/surface.js";
import { ALICE } from "./fixtures.js";
import { link, message, said, world } from "./world.js";

class Delegated extends FakeSurface {
  readonly cleared: UserRef[] = [];
  answer: "cleared" | "refused" | "throws" = "cleared";
  readonly delegated: DelegatedAccess = {
    signOut: (user) => {
      this.cleared.push(user);
      if (this.answer === "throws") return Promise.reject(new Error("the service is down"));
      return Promise.resolve(this.answer === "cleared");
    },
  };
}

test("/unlink clears the person's sign-in and says so", async () => {
  const surface = new Delegated();
  const w = world({ surface });
  link(w, ALICE.id, "ak-alice");
  await w.router.handle(message("/unlink"));
  assert.deepEqual(surface.cleared, [ALICE]);
  assert.match(said(w).at(-1) ?? "", /Unlinked\..*Your Microsoft sign-in was cleared too\.$/su);
});

test("/unlink that could not clear the sign-in says so and does not say it is cleared", async () => {
  for (const answer of ["refused", "throws"] as const) {
    const surface = new Delegated();
    surface.answer = answer;
    const w = world({ surface });
    link(w, ALICE.id, "ak-alice");
    await w.router.handle(message("/unlink"));
    const text = said(w).at(-1) ?? "";
    assert.match(text, /I could not clear your Microsoft sign-in; send \/graph signout to try again\.$/u, answer);
    assert.doesNotMatch(text, /was cleared too/u, answer);
    assert.equal(w.store.links.getKey(ALICE.id), null, answer); // (the link is removed all the same)
  }
});

test("/unlink for a person with only a binding clears the sign-in too", async () => {
  const surface = new Delegated();
  const w = world({ surface, config: { exchangeForChat: true } });
  w.exchange.tokens.set(ALICE.id, "tok-alice"); // (bound at the identity service, no linked key)
  await w.router.handle(message("/unlink"));
  assert.equal(surface.cleared.length, 1);
  assert.match(said(w).at(-1) ?? "", /Your Microsoft sign-in was cleared too\.$/u);
});

test("/unlink in Chinese says it in Chinese", async () => {
  const surface = new Delegated();
  const w = world({ surface });
  link(w, ALICE.id, "ak-alice");
  await w.router.handle(message("/unlink", { locale: "zh-CN" }));
  assert.match(said(w).at(-1) ?? "", /你的 Microsoft 登录也已清除。$/u);
});

test("a channel with no sign-in: /unlink says exactly what it said before and nothing is cleared", async () => {
  const w = world();
  link(w, ALICE.id, "ak-alice");
  await w.router.handle(message("/unlink"));
  assert.equal(said(w).at(-1), "Unlinked. The API key was deleted.");
});

test("help in a 1:1 chat says the sign-in exists, that it is not stored, and how to revoke it", async () => {
  const w = world({ surface: new Delegated() });
  link(w, ALICE.id, "ak-alice");
  await w.router.handle(message("/help"));
  const help = said(w).at(-1) ?? "";
  assert.match(
    help,
    /You can sign in with your Microsoft account \(\/graph signin\)\. Then I can read, as you, the files in messages you forward me\./u,
  );
  assert.match(help, /do not store it\./u);
  assert.match(help, /To revoke it, send \/graph signout \(\/unlink clears it too\)/u);
});

test("help for a channel with no sign-in, and help in a group, carry none of it", async () => {
  const plain = world();
  link(plain, ALICE.id, "ak-alice");
  await plain.router.handle(message("/help"));
  assert.doesNotMatch(said(plain).at(-1) ?? "", /sign in with Microsoft|\/graph/u);

  const w = world({ surface: new Delegated() });
  link(w, ALICE.id, "ak-alice");
  await w.router.handle(message("help", { kind: "group" }));
  assert.doesNotMatch(said(w).join("\n"), /\/graph/u);
});
