// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The words for a tool call, one line: what Claude Code asks about, as the card on the phone says it (approvals.ts) and as the notice
 * of a terminal that waits says it (pending-tool.ts). Imports nothing, so both can use it.
 */

/** A tool call as Claude Code names it: a `PermissionRequest` carries the same two fields (and `agent_*` for a sub-agent's call). */
export interface ToolCall {
  tool_name: string;
  tool_input: Record<string, unknown>;
  agent_id?: string;
  agent_type?: string;
}

/** One line of at most `max` characters, control characters and runs of space folded, cut with an ellipsis when longer. */
export const oneLine = (s: unknown, max: number): string => {
  const t = typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** A card's title: what is being asked, in one line. */
export function toolTitle(e: ToolCall): string {
  const i = e.tool_input;
  const who = e.agent_id ? `Subagent${e.agent_type ? ` ${oneLine(e.agent_type, 40)}` : ""}: ` : "";
  let what: string;
  if (e.tool_name === "Bash" || e.tool_name === "PowerShell") what = `Run: ${oneLine(i.command, 160)}`;
  else if (EDIT_TOOLS.has(e.tool_name)) what = `${e.tool_name === "Write" ? "Write" : "Edit"} ${oneLine(i.file_path ?? i.notebook_path, 160)}`;
  else if (e.tool_name === "WebFetch") what = `Fetch ${oneLine(i.url, 160)}`;
  else what = e.tool_name.startsWith("mcp__") ? `MCP tool ${oneLine(e.tool_name.slice(5).replace("__", " / "), 120)}` : oneLine(e.tool_name, 80);
  return oneLine(`${who}${what}`, 200);
}
