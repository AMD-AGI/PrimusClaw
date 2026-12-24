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
/** The tools that take a `secret_id`. */
const NAMES_SECRET = new Set(["secret_update", "secret_delete"]);

const bareToolName = (tool: string): string => /^mcp__.+?__(.+)$/.exec(tool)?.[1] ?? tool;

/** Whether a call of this tool carries values that must not be shown. */
export function hasSecretArguments(tool: string): boolean {
  return Object.hasOwn(SECRET_ARGUMENTS, bareToolName(tool));
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The only entry names of an image registry's login. */
const REGISTRY_LOGIN = new Set(["server", "username", "password"]);

/**
 * Whether an entry's `server` is a registry's address and may be shown. A general secret takes entries of any
 * name, so the name alone says nothing: the call has to say it is an image secret, or, for an update (which
 * has no type), the entry has to be a registry login and nothing else.
 */
function keepsServer(tool: string, type: unknown, entry: Record<string, unknown>): boolean {
  if (type === "image") return true;
  return tool === "secret_update" && Object.hasOwn(entry, "username") && Object.hasOwn(entry, "password")
    && Object.keys(entry).every((k) => REGISTRY_LOGIN.has(k));
}

/** The entries of a secret with their parameter names and an image registry's server, and no value. */
function maskParams(tool: string, type: unknown, params: unknown): unknown {
  if (Array.isArray(params)) return params.map((entry) => maskParams(tool, type, entry));
  if (!isObject(params)) return HIDDEN;
  const server = keepsServer(tool, type, params);
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, server && k === "server" && typeof v === "string" ? v : HIDDEN]));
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
  const name = bareToolName(tool);
  if (!Object.hasOwn(SECRET_ARGUMENTS, name) || !isObject(input)) return false;
  return holdsPlaceholder(input[SECRET_ARGUMENTS[name]!]);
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
  if (!NAMES_SECRET.has(bareToolName(tool)) || original.secret_id === undefined || original.id !== undefined) return edited;
  const { id, ...rest } = edited;
  return id !== undefined && rest.secret_id === undefined ? { secret_id: id, ...rest } : edited;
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
  const namesSecret = NAMES_SECRET.has(name);
  if ((!field && !namesSecret) || input === null || input === undefined) return input;
  // Not an object (a connector's cut-off JSON, a malformed call): nothing in it can be told apart.
  if (!isObject(input)) return HIDDEN;
  const { secret_id: secretId, ...rest } = input;
  const out: Record<string, unknown> = namesSecret && secretId !== undefined ? { id: secretId, ...rest } : { ...input };
  if (field && out[field] !== undefined && out[field] !== null && out[field] !== "") {
    const value = out[field];
    // Last, so that a line cut to length still says what the call is about.
    delete out[field];
    out[field] = field === "params" ? maskParams(name, input.type, value) : maskValues(value);
  }
  return out;
}
