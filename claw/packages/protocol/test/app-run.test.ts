// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_RUN_STATES, APP_SECRET_OVERRIDE_MARKER, SCRUB_REPLACEMENT, appSecretOverridePlaceholder, scrubSecrets, scrubText } from "../src/app-run.js";

test("the states are one closed list both sides import", () => {
  assert.deepEqual([...APP_RUN_STATES], ["provisioning", "starting", "running", "restarting", "finishing", "ended"]);
});

test("scrubText removes a secret everywhere, short ones are left alone", () => {
  const secret = "cmt_0123456789abcdef";
  assert.equal(scrubText(`a ${secret} b ${secret}`, [secret]), "a [redacted] b [redacted]");
  assert.equal(scrubText("password is abc", ["abc"]), "password is abc");
});

test("a secret holding a quote or a backslash is removed in its JSON-escaped form too", () => {
  const secret = 'tok"en\\with-specials-1234';
  const doc = { error: `rejected ${secret}`, nested: { text: `again ${secret}` } };
  const out = scrubSecrets(doc, [secret]);
  assert.ok(!JSON.stringify(out).includes(JSON.stringify(secret).slice(1, -1)));
  assert.ok(!JSON.stringify(out).includes(secret));
  assert.equal(out.error, "rejected [redacted]");
  // The plain-text rule the Brain uses is the same function.
  assert.equal(scrubText(JSON.stringify(doc), [secret]).includes("with-specials"), false);
});

test("a secret that contains another is scrubbed whole, whichever comes first", () => {
  const short = "abcdefgh";
  const long = "abcdefghXYZ12";
  for (const order of [[short, long], [long, short]]) {
    assert.equal(scrubText(`x ${long} y ${short} z`, order), "x [redacted] y [redacted] z", JSON.stringify(order));
    assert.equal(scrubText(JSON.stringify({ a: long, b: short }), order), '{"a":"[redacted]","b":"[redacted]"}');
  }
  // The escaped forms are ordered with the rest: a quote in the longer one does not leave a tail behind either.
  const quoted = 'abcdefgh"tail9';
  assert.equal(scrubText(JSON.stringify({ q: quoted, s: short }), [short, quoted]), '{"q":"[redacted]","s":"[redacted]"}');
  assert.equal(scrubText("no secret here", [short, long]), "no secret here");
  assert.equal(scrubText(short, ["short"]), short, "a secret under the floor is not hunted");
});

test("a run's placeholder for a secret override names the run, and is not the marker the check leaves", () => {
  assert.equal(APP_SECRET_OVERRIDE_MARKER, "[sealed override secret]");
  assert.equal(appSecretOverridePlaceholder("ktsk_01ABC"), "[sealed override secret of ktsk_01ABC]");
  assert.notEqual(appSecretOverridePlaceholder("ktsk_01ABC"), appSecretOverridePlaceholder("ktsk_01ABD"));
  assert.notEqual(appSecretOverridePlaceholder("ktsk_01ABC"), APP_SECRET_OVERRIDE_MARKER);
});

test("the replacement text is the one scrubText writes, and a secret equal to it is the one value it cannot remove", () => {
  assert.equal(SCRUB_REPLACEMENT, "[redacted]");
  assert.equal(scrubText("a abcdefghij b", ["abcdefghij"]), `a ${SCRUB_REPLACEMENT} b`);
  assert.equal(scrubText(`x ${SCRUB_REPLACEMENT} y`, [SCRUB_REPLACEMENT]), `x ${SCRUB_REPLACEMENT} y`, "replacing it by itself changes nothing");
});
