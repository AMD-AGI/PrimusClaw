// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Where the Microsoft sign-in's security events go. The sink exists only once the worker is connected (`ConnectContext`), after
 * the sign-in is built; an event before then (there is none: nothing runs before the worker listens) would be dropped, not queued.
 */
import type { LogValue, SecurityEventName } from "@primusclaw/personal-agent";

export type SecurityEventSink = (name: SecurityEventName, fields: Readonly<Record<string, LogValue>>) => void;

export class LateEvents {
  private sink: SecurityEventSink | undefined;

  attach(sink: SecurityEventSink): void {
    this.sink = sink;
  }

  emit(name: SecurityEventName, fields: Readonly<Record<string, LogValue>>): void {
    this.sink?.(name, fields);
  }
}
