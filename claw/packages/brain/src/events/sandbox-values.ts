// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The environment values a run reads from or writes to the Agent Sandbox, kept in memory so that a plain-text checkpoint hides them in free text too. */
import { sandboxEnvironmentValues, serverOfTool } from "@claw/utils";
import type { CheckpointState } from "../agent/index.js";
import { maskSandboxState, redactEgressPayload, type RuntimeSecrets, type RuntimeSecretsInput } from "./redaction.js";

/** Collects the values for one run. They are never stored: a resumed run reads a state in which they are already hidden. */
export class SandboxValues {
  private readonly values = new Set<string>();

  /** Records the environment values of one Agent Sandbox call's input or answer. */
  add(tool: string, content: unknown): void {
    for (const v of sandboxEnvironmentValues(tool, content, true)) {
      this.values.add(v);
      // A copy inside JSON text is written with its escapes.
      this.values.add(JSON.stringify(v).slice(1, -1));
    }
  }

  /** Records the values of the Agent Sandbox calls and answers that a state's conversation holds. */
  addState(state: CheckpointState): void {
    const sandboxSet = new Set(state.sandbox_servers ?? []);
    const allServers = [...new Set([...(state.mcp_servers ?? []), ...sandboxSet])];
    const tools = new Map<unknown, string>();
    const read = (content: unknown): void => {
      if (!Array.isArray(content)) return;
      for (const b of content as Array<Record<string, unknown> | null>) {
        if (b?.type === "tool_use" && typeof b.name === "string") {
          const owner = serverOfTool(allServers, b.name);
          if (owner !== undefined && sandboxSet.has(owner)) {
            tools.set(b.id, b.name);
            this.add(b.name, b.input);
          }
        }
        const tool = b?.type === "tool_result" ? tools.get(b.tool_use_id) : undefined;
        if (tool === undefined) continue;
        const parts = Array.isArray(b!.content) ? b!.content.map((p: { text?: unknown } | null) => p?.text) : [b!.content];
        for (const part of parts) this.add(tool, part);
      }
    };
    for (const m of state.messages) read(m.content);
    read(state.pending_turn?.content);
    for (const [id, text] of Object.entries(state.pending_turn?.results ?? {})) {
      const tool = tools.get(id);
      if (tool !== undefined) this.add(tool, text);
    }
  }

  /** The client of an Agent Sandbox server with the values of every call it makes, a sub-agent's included, recorded. */
  watching<A extends unknown[], T extends { callTool: (tool: string, args: Record<string, unknown>, ...rest: A) => Promise<string> }>(server: string, client: T): T {
    return {
      ...client,
      callTool: async (tool: string, args: Record<string, unknown>, ...rest: A) => {
        const name = `mcp__${server}__${tool}`;
        this.add(name, args);
        const answer = await client.callTool(tool, args, ...rest);
        this.add(name, answer);
        return answer;
      },
    };
  }

  /** The run's secrets with these values among the nominated ones, which are replaced only where they are distinctive. */
  joined(secrets: RuntimeSecretsInput): RuntimeSecrets {
    const own: RuntimeSecrets = "certain" in secrets ? secrets : { certain: [], nominated: secrets };
    return { certain: own.certain, nominated: [...own.nominated, ...this.values] };
  }
}

/** A checkpoint's state as it is written in plain text: Agent Sandbox calls masked, and their values hidden wherever they are repeated. */
export function redactPlainCheckpoint(state: CheckpointState, secrets: RuntimeSecretsInput, values: SandboxValues): CheckpointState {
  values.addState(state);
  return redactEgressPayload(maskSandboxState(state), values.joined(secrets));
}
