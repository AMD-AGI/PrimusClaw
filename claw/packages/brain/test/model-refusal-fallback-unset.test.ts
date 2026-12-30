// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Without MODEL_REFUSAL_FALLBACK_MODEL a refused turn is not asked again, whatever its category: the run ends as the model declining.
 * A blank value, which a deployment may well write, is no setting. See `model-refusal-fallback.test.ts` for the other side.
 */
process.env.MODEL_REFUSAL_FALLBACK_MODEL = " ";
process.env.LLM_API_STYLE = "anthropic";

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { startRefusingUpstream } from "./support/refusing-upstream.js";

const { agentLoop, ModelRefusedError } = await import("../src/agent/agent-loop.js");
const upstream = await startRefusingUpstream();
after(() => upstream.close());

test("with no fallback model set, a refusal is final in the categories one would be asked in", async () => {
  for (const refuse of ["cyber", "frontier_llm"]) {
    upstream.requests.length = 0;
    upstream.answer = () => ({ refuse });
    await assert.rejects(agentLoop([{ role: "user", content: "hello" }], [], {
      model: "claude-sonnet-5.5", apiUrl: upstream.url, apiKey: "test-key", maxTurns: 10,
      router: { setHands() {} } as never, onEvent: async () => {},
    }), (err: unknown) => err instanceof ModelRefusedError);
    assert.deepEqual(upstream.models(), ["claude-sonnet-5.5"]);
  }
});
