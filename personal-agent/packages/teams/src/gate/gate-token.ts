// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The test entry's stand-in for what production has behind the Bot Connector: a made-up bot token that goes only to the
 * recording connector. Nothing of the gate reaches Service Bus or Teams.
 */
import type { TokenSource } from "../connector/tokens/cached.js";

/** The bot's token in the test entry: made up, and sent only to the recording connector (its service-URL policy). */
export class GateToken implements TokenSource {
  private readonly token: string;

  constructor(runId: string) {
    this.token = `release-gate-${runId}-not-a-token`;
  }

  get(): Promise<string> {
    return Promise.resolve(this.token);
  }

  invalidate(): void {
    // (a made-up token never expires: there is nothing to forget)
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
