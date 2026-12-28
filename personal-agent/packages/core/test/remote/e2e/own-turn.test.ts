// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The turn an agent in a terminal takes by itself when work in the background is over: the connector ends it with a `turn_end` that names
// no prompt (`agent_initiated`), which is not the end of a message the chat sent meanwhile.
import assert from "node:assert/strict";
import { test } from "node:test";

import { remoteWorld } from "../../../../../test-support/remote-world.js";
import { AAD } from "./helpers.js";
import { attachedToTerminal, quiet, shown } from "./terminal.js";

for (const streaming of [true, false])
  test(`a turn the agent takes when its background work is over is told once; a message sent during one is answered at its own end (${streaming ? "streaming" : "progress messages"})`, () =>
    remoteWorld(
      async (w) => {
        const at = await attachedToTerminal(w);
        // (as the connector says it: the turn of no prompt)
        const own = { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "result" };
        const between = w.surface.outbox.length;
        await w.server.say(at.sid, "后台的构建完成了。");
        await at.emit("turn_end", own);
        await w.until(() => shown(w, between).length > 0);
        await quiet();
        const told = shown(w, between);
        assert.ok(told.length === 1 && told[0]?.endsWith("\n\n后台的构建完成了。"), told.join("\n"));
        await w.send("看一下测试");
        await w.until(() => at.script.prompts.length === 1);
        await quiet();
        await w.server.say(at.sid, "后台的检查也完成了。");
        await at.emit("turn_end", own);
        await quiet();
        assert.equal(w.test.store.remoteState.attachedRemote(AAD)?.turnOpen, true, "the message is not answered yet");
        await w.server.say(at.sid, "测试通过。");
        await at.emit("turn_end", { stopReason: "end_turn", cmd_seq: at.seq(0) });
        await w.idle();
        assert.match(w.answer(), /后台的检查也完成了。(?:<br><br>|\n\n)测试通过。$/u);
        assert.equal(shown(w, between).filter((t) => t.includes("测试通过。")).length, 1);
        assert.equal(w.test.store.remoteState.attachedRemote(AAD)?.turnOpen, false);
      },
      { direct: true, streaming },
    ));
