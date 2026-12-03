// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";

import { Recorder } from "./recording-connector.js";

const request = (
  type: "typing" | "message",
  text: string,
  streamType: string,
  extra: Record<string, unknown> = {},
) => ({
  type,
  text,
  entities: [{ type: "streaminfo", streamType, ...extra }],
});

/** A recorder whose clock moves two seconds a request: none is "more than one request a second". */
function recorderAtPace(): Recorder {
  let now = 0;
  return new Recorder(() => (now += 2));
}

function opened(recorder: Recorder): string {
  const id = recorder.takeStream("c1", request("typing", "status", "informative", { streamSequence: 1 }));
  assert.ok(id);
  recorder.takeStream("c1", request("typing", "The answer so far", "streaming", { streamId: id, streamSequence: 2 }));
  return id;
}

test("a final that does not contain what was streamed is refused and noted, as Teams refuses it (403 ContentStreamNotAllowed)", () => {
  const recorder = recorderAtPace();
  const id = opened(recorder);
  assert.throws(
    () => recorder.takeStream("c1", request("message", "Another answer", "final", { streamId: id })),
    /a final that does not contain what was streamed/,
  );
  assert.deepEqual(
    recorder.refusals.map((r) => r.why),
    ["a final that does not contain what was streamed"],
  );
  assert.deepEqual(
    recorder.records.map((r) => r.activity["text"]),
    ["status", "The answer so far"],
    "the refused final is not what the chat shows",
  );
});

test("a final that contains what was streamed, or follows only a status, is taken", () => {
  const streamed = recorderAtPace();
  const id = opened(streamed);
  assert.equal(
    streamed.takeStream("c1", request("message", "The answer so far, whole.", "final", { streamId: id })),
    id,
  );
  assert.deepEqual(streamed.refusals, []);

  const status = recorderAtPace();
  const only = status.takeStream("c1", request("typing", "status", "informative", { streamSequence: 1 }));
  assert.ok(only);
  assert.equal(status.takeStream("c1", request("message", "Anything", "final", { streamId: only })), only);
  assert.deepEqual(status.refusals, []);
});
