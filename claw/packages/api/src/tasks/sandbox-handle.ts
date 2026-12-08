// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

export type SandboxHandle = {
  provider: "e2b" | "agent-sandbox";
  handle: string;
};

/** Parse a recorded sandbox handle; one recorded as `safe-workload` is read as `e2b`, the same provider. */
export function parseSandboxHandle(value: unknown): SandboxHandle | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { provider: recorded, handle } = value as Record<string, unknown>;
  const provider = recorded === "safe-workload" ? "e2b" : recorded;
  if (provider !== "e2b" && provider !== "agent-sandbox") return null;
  if (typeof handle !== "string" || !handle.trim() || handle.length > 1024) return null;
  if (handle === "." || handle === ".." || /[\u0000-\u001f\u007f-\u009f]/.test(handle)) return null;
  return { provider, handle };
}
