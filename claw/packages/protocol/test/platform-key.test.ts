// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";

import { PLATFORM_KEY_REQUIRED } from "../src/claw-api/index.js";

test("the word a keyless caller's turn is refused with is the one the assistant routes already answer with", () => {
  assert.equal(PLATFORM_KEY_REQUIRED, "platform_key_required");
});
