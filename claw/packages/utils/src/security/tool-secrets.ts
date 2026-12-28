// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// SaFE's tool arguments that carry credentials whatever their key is called: a general secret takes entries of any
// name, and Helm values are one YAML string. Neither the shape rules nor the key-name rule can see them, so
// they are listed here by tool. This is for copies that are shown, logged or stored as an event: the call
// itself is made with the input as the model wrote it.

const SECRET_ARGUMENTS: Record<string, "params" | "values"> = {
  secret_create: "params",
  secret_update: "params",
  addon_create: "values",
  addon_update: "values",
};

/** The Agent Sandbox tools' arguments that hold environment values (a map, or a template with them inside) or a Dockerfile. */
type SandboxSecretField = "envVars" | "spec" | "template" | "dockerfile";
const SANDBOX_SECRET_ARGUMENTS: Record<string, SandboxSecretField[]> = {
  sandbox_create: ["envVars"],
  template_create: ["spec", "dockerfile"],
  template_update: ["spec"],
  admin_owner_policy_put: ["template"],
};
/** The Agent Sandbox tools whose answers carry template or owner-policy specs, under any server name. */
const SANDBOX_SPEC_ANSWERS = /^mcp__.+__(template_(?:get|list|create|update)|admin_owner_policy_(?:get|list|put))$/;

const HIDDEN = "<redacted>";
/** The tools that take a `secret_id`. */
const NAMES_SECRET = new Set(["secret_update", "secret_delete"]);

/** SaFE's name in `mcpServers`, as in the tool catalog: another server's tool of the same name takes other arguments. */
const SAFE_TOOL = /^mcp__safe__(.+)$/;
/** An Agent Sandbox tool under any server name: the name in `mcpServers` is the caller's choice. */
const SANDBOX_TOOL = new RegExp(`^mcp__.+__(${Object.keys(SANDBOX_SECRET_ARGUMENTS).join("|")})$`);

/** The tool's own name if it is one of SaFE's, else "". */
const safeToolName = (tool: string): string => SAFE_TOOL.exec(tool)?.[1] ?? "";
/** The tool's own name if it is an Agent Sandbox tool that takes environment values, else "". */
const sandboxToolName = (tool: string): string => SANDBOX_TOOL.exec(tool)?.[1] ?? "";

/** Whether a call of this tool carries values that must not be shown. */
export function hasSecretArguments(tool: string): boolean {
  return Object.hasOwn(SECRET_ARGUMENTS, safeToolName(tool)) || Object.hasOwn(SANDBOX_SECRET_ARGUMENTS, sandboxToolName(tool));
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The entries of a secret with their parameter names and no value. An entry's `server` is shown only if the call
 * says it is an image secret, where it is the registry's address. A general secret takes entries of any name, and
 * an update does not say which type it changes, so there it is hidden too.
 */
function maskParams(type: unknown, params: unknown): unknown {
  if (Array.isArray(params)) return params.map((entry) => maskParams(type, entry));
  if (!isObject(params)) return HIDDEN;
  const server = type === "image";
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, server && k === "server" && typeof v === "string" ? v : HIDDEN]));
}

/**
 * The arguments of an `env` build step with their values hidden. Every argument is `NAME=value`, or names and values
 * alternate; a value at an odd position is hidden whole, since it may hold an equals sign of its own.
 */
function maskEnvArgs(args: unknown[]): unknown[] {
  const pairs = args.every((a) => typeof a === "string" && a.includes("="));
  return args.map((a, i) => {
    if (pairs) return `${(a as string).slice(0, (a as string).indexOf("="))}=${HIDDEN}`;
    if (i % 2 === 1) return HIDDEN;
    return typeof a === "string" && a.includes("=") ? `${a.slice(0, a.indexOf("="))}=${HIDDEN}` : a;
  });
}

/** An entry of a template's environment list with its value hidden, whatever its name; a bare entry is hidden whole. */
function maskEnvironmentEntry(entry: unknown): unknown {
  if (!isObject(entry)) return HIDDEN;
  return Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, foldKey(k) === "value" ? HIDDEN : maskTemplate(v)]));
}

/** Keys whose value copies a template's spec or prints its build, so the whole value is hidden. */
const HIDDEN_TEMPLATE_KEYS = new Set(["kubectl.kubernetes.io/last-applied-configuration", "build_log"]);

/** A JSON key folded as the Workload Manager's decoder folds it: case-insensitive, with the long s and the Kelvin sign read as s and k. */
const foldKey = (key: string): string => key.toLowerCase().replace(/\u017f/g, "s").replace(/\u212a/g, "k");

/** The values of the keys that fold to a field name, so that each alias of the field is read and masked. */
function fieldValues(record: Record<string, unknown>, field: string): unknown[] {
  return Object.entries(record).filter(([k]) => foldKey(k) === field).map(([, v]) => v);
}

/** A sandbox template with the names of its environment variables and no value, at any depth. */
function maskTemplate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskTemplate);
  if (!isObject(value)) return value;
  const envStep = fieldValues(value, "type").some((t) => typeof t === "string" && t.toLowerCase() === "env");
  const variable = fieldValues(value, "name").some((n) => typeof n === "string") && fieldValues(value, "value").length > 0;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    const key = foldKey(k);
    if (HIDDEN_TEMPLATE_KEYS.has(key)) return [k, HIDDEN];
    if (key === "environment" && Array.isArray(v)) return [k, v.map(maskEnvironmentEntry)];
    if (envStep && key === "args" && Array.isArray(v)) return [k, maskEnvArgs(v)];
    return [k, variable && key === "value" ? HIDDEN : maskTemplate(v)];
  }));
}

const HIDDEN_VALUES = "(values hidden)";
const MAX_KEYS = 20;
const KEY_MAX = 60;
/** A `key:` line with no indentation: a top-level key of block YAML. Nested keys and block text are indented. */
const TOP_LEVEL_KEY = /^(["']?)([A-Za-z0-9_][A-Za-z0-9_./-]*)\1[ \t]*:(?=\s|$)/;
/** What {@link maskValues} writes, which it must not read as YAML a second time. */
const MASKED_VALUES = /^(?:keys: [^\r\n]* \(values hidden\)|<redacted>(?:, \d+ lines)?)$/;

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Helm values as the names of their top-level keys, so that the approver sees what is set and no value. */
function maskValues(values: unknown): string {
  if (typeof values === "string" && MASKED_VALUES.test(values)) return values;
  const json = typeof values === "string" ? parsedJson(values) : values;
  let keys: string[] = [];
  if (isObject(json)) keys = Object.keys(json);
  else if (json === undefined && typeof values === "string") {
    keys = values.split(/\r\n|\r|\n/).flatMap((line) => TOP_LEVEL_KEY.exec(line)?.[2] ?? []);
  }
  keys = [...new Set(keys)];
  if (keys.length === 0) {
    return typeof values === "string" ? `${HIDDEN}, ${values.trimEnd().split(/\r\n|\r|\n/).length} lines` : HIDDEN;
  }
  const names = keys.slice(0, MAX_KEYS).map((k) => k.replace(/\s+/g, " ").slice(0, KEY_MAX));
  if (keys.length > MAX_KEYS) names.push(`and ${keys.length - MAX_KEYS} more`);
  return `keys: ${names.join(", ")} ${HIDDEN_VALUES}`;
}

/** The marks a shown or stored copy carries in place of a value: these masks' and the general redaction's. */
const PLACEHOLDERS = ["<redacted", "[REDACTED]", HIDDEN_VALUES];

function holdsPlaceholder(value: unknown): boolean {
  if (typeof value === "string") return PLACEHOLDERS.some((mark) => value.includes(mark));
  return !!value && typeof value === "object" && Object.values(value).some(holdsPlaceholder);
}

/**
 * Whether a call would write a mask in place of a value: copied from an earlier call in the history, or sent
 * back by an approver who edited the card. Such a call must not be made.
 */
export function writesMaskedValue(tool: string, input: unknown): boolean {
  if (!isObject(input)) return false;
  const name = safeToolName(tool);
  if (Object.hasOwn(SECRET_ARGUMENTS, name)) {
    return holdsPlaceholder(input[SECRET_ARGUMENTS[name]!]);
  }
  const sbName = sandboxToolName(tool);
  if (Object.hasOwn(SANDBOX_SECRET_ARGUMENTS, sbName)) {
    return SANDBOX_SECRET_ARGUMENTS[sbName]!.some((field) => holdsPlaceholder(input[field]));
  }
  return false;
}

/**
 * The input of an approver's edit, under the call's own argument names: the card says a secret's `secret_id` as
 * `id` (see {@link maskToolInput}).
 */
export function restoreArgumentNames(
  tool: string,
  original: Record<string, unknown>,
  edited: Record<string, unknown>,
): Record<string, unknown> {
  if (!NAMES_SECRET.has(safeToolName(tool)) || original.secret_id === undefined) return edited;
  const { id, other_id: otherId, ...rest } = edited;
  if (id === undefined || rest.secret_id !== undefined) return edited;
  return { secret_id: id, ...rest, ...(otherId === undefined ? {} : { [original.id === undefined ? "other_id" : "id"]: otherId }) };
}

/** A sandbox argument that holds secrets, with its values hidden. */
function maskSandboxField(field: SandboxSecretField, value: unknown): unknown {
  if (field === "envVars") return maskParams(undefined, value);
  if (field === "dockerfile" || !isObject(value)) return HIDDEN;
  return maskTemplate(value);
}

/**
 * The copy of a tool's answer that may be logged or shown as an event: an Agent Sandbox answer that carries template or
 * owner-policy specs has their environment values hidden. The answer returned to the model is not changed.
 */
export function maskToolResult(tool: string, text: string): string {
  if (!SANDBOX_SPEC_ANSWERS.test(tool)) return text;
  const json = parsedJson(text);
  if (json === undefined) return text;
  const shown = maskTemplate(json);
  // A failed create says why in error and in detail: the build's own output can be there, so both are hidden.
  if (isObject(shown)) {
    if (shown.error !== undefined) shown.error = HIDDEN;
    if (isObject(shown.detail) && shown.detail.error !== undefined) shown.detail.error = HIDDEN;
  }
  return JSON.stringify(shown);
}

/**
 * The copy of a tool call's input that may be shown: any other tool's input is returned as it is. Idempotent.
 *
 * A secret's `secret_id` is its name, and every key-name rule reads that key as a credential and hides which
 * secret is being changed, so the copy says it as `id`. These tools take no `id` of their own: one that the call
 * carries all the same is shown as `other_id`, so that `id` is always the secret the call changes.
 */
export function maskToolInput(tool: string, input: unknown): unknown {
  const sbName = sandboxToolName(tool);
  if (Object.hasOwn(SANDBOX_SECRET_ARGUMENTS, sbName)) {
    if (input === null || input === undefined) return input;
    if (!isObject(input)) return HIDDEN;
    const out: Record<string, unknown> = { ...input };
    for (const field of SANDBOX_SECRET_ARGUMENTS[sbName]!) {
      const value = out[field];
      if (value === undefined || value === null || value === "") continue;
      delete out[field];
      out[field] = maskSandboxField(field, value);
    }
    return out;
  }
  const name = safeToolName(tool);
  const field = Object.hasOwn(SECRET_ARGUMENTS, name) ? SECRET_ARGUMENTS[name] : undefined;
  const namesSecret = NAMES_SECRET.has(name);
  if ((!field && !namesSecret) || input === null || input === undefined) return input;
  // Not an object (a connector's cut-off JSON, a malformed call): nothing in it can be told apart.
  if (!isObject(input)) return HIDDEN;
  const { secret_id: secretId, id: ownId, ...rest } = input;
  const out: Record<string, unknown> = namesSecret && secretId !== undefined
    ? { id: secretId, ...(ownId === undefined ? {} : { other_id: ownId }), ...rest }
    : { ...input };
  if (field && out[field] !== undefined && out[field] !== null && out[field] !== "") {
    const value = out[field];
    // Last, so that a line cut to length still says what the call is about.
    delete out[field];
    out[field] = field === "params" ? maskParams(name === "secret_create" ? input.type : undefined, value) : maskValues(value);
  }
  return out;
}
