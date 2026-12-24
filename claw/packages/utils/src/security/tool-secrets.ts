// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// Tool arguments that carry credentials whatever their key is called: a general secret takes entries of any
// name, and Helm values are one YAML string. Neither the shape rules nor the key-name rule can see them, so
// they are listed here by tool. This is for copies that are shown, logged or stored as an event: the call
// itself is made with the input as the model wrote it.

const SECRET_ARGUMENTS: Record<string, "params" | "values"> = {
  secret_create: "params",
  secret_update: "params",
  addon_create: "values",
  addon_update: "values",
};

const HIDDEN = "<redacted>";

const bareToolName = (tool: string): string => /^mcp__.+?__(.+)$/.exec(tool)?.[1] ?? tool;

/** Whether a call of this tool carries values that must not be shown. */
export function hasSecretArguments(tool: string): boolean {
  return Object.hasOwn(SECRET_ARGUMENTS, bareToolName(tool));
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The entries of a secret with their parameter names and an image registry's server, and no value. */
function maskParams(params: unknown): unknown {
  if (Array.isArray(params)) return params.map(maskParams);
  if (!isObject(params)) return HIDDEN;
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, k === "server" && typeof v === "string" ? v : HIDDEN]));
}

/**
 * The copy of a tool call's input that may be shown: any other tool's input is returned as it is. Idempotent.
 *
 * A secret's `secret_id` is its name, and every key-name rule reads that key as a credential and hides which
 * secret is being changed, so the copy says it as `id`.
 */
export function maskToolInput(tool: string, input: unknown): unknown {
  const name = bareToolName(tool);
  const field = Object.hasOwn(SECRET_ARGUMENTS, name) ? SECRET_ARGUMENTS[name] : undefined;
  const namesSecret = name === "secret_update" || name === "secret_delete";
  if ((!field && !namesSecret) || input === null || input === undefined) return input;
  // Not an object (a connector's cut-off JSON, a malformed call): nothing in it can be told apart.
  if (!isObject(input)) return HIDDEN;
  const { secret_id: secretId, ...rest } = input;
  const out: Record<string, unknown> = namesSecret && secretId !== undefined ? { id: secretId, ...rest } : { ...input };
  if (field && out[field] !== undefined && out[field] !== null && out[field] !== "") {
    const value = out[field];
    // Last, so that a line cut to length still says what the call is about.
    delete out[field];
    out[field] = field === "params" ? maskParams(value) : HIDDEN;
  }
  return out;
}
