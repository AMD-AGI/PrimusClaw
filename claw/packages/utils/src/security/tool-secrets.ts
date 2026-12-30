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
/** The Agent Sandbox tools whose answers carry template or owner-policy specs. */
const SANDBOX_SPEC_ANSWERS = /^mcp__.+__(template_(?:get|list|create|update)|admin_owner_policy_(?:get|list|put))$/;

const HIDDEN = "<redacted>";
/** The tools that take a `secret_id`. */
const NAMES_SECRET = new Set(["secret_update", "secret_delete"]);

/** SaFE's name in `mcpServers`, as in the tool catalog: another server's tool of the same name takes other arguments. */
const SAFE_TOOL = /^mcp__safe__(.+)$/;
/** The Agent Sandbox server's own name in `mcpServers`: its tools, whose names hold no `__`, are the Sandbox's whatever else is known. */
const SANDBOX_NAMED = /^mcp__agent-sandbox__(?:(?!__).)+$/;
const SANDBOX_KEY_ANSWERS = /^mcp__.+__sandbox_key_create$/;
/** An Agent Sandbox tool under any server name: the name in `mcpServers` is the caller's choice. */
const SANDBOX_TOOL = new RegExp(`^mcp__.+__(${Object.keys(SANDBOX_SECRET_ARGUMENTS).join("|")})$`);

/**
 * The configured server a tool belongs to: the longest of `names` whose `mcp__<name>__` prefix the tool carries, since a
 * server's name may itself contain `__`. Undefined when no name matches.
 */
export function serverOfTool(names: Iterable<string>, tool: string): string | undefined {
  let best: string | undefined;
  for (const name of names) {
    if (tool.startsWith(`mcp__${name}__`) && (best === undefined || name.length > best.length)) best = name;
  }
  return best;
}

/** The tool's own name if it is one of SaFE's, else "". */
const safeToolName = (tool: string): string => SAFE_TOOL.exec(tool)?.[1] ?? "";
/**
 * Whether a tool is taken as the Agent Sandbox's. `sandbox` says whether its server is the Agent Sandbox's; a caller that
 * does not know the server leaves it out, and the tool's own name decides.
 */
const ofSandbox = (tool: string, sandbox?: boolean): boolean => sandbox !== false || SANDBOX_NAMED.test(tool);
/** The tool's own name if it is an Agent Sandbox tool that takes environment values, else "". */
const sandboxToolName = (tool: string, sandbox?: boolean): string => (ofSandbox(tool, sandbox) ? SANDBOX_TOOL.exec(tool)?.[1] ?? "" : "");

/** Whether a call of this tool carries values that must not be shown. `sandbox` as in {@link maskToolInput}. */
export function hasSecretArguments(tool: string, sandbox?: boolean): boolean {
  return Object.hasOwn(SECRET_ARGUMENTS, safeToolName(tool)) || Object.hasOwn(SANDBOX_SECRET_ARGUMENTS, sandboxToolName(tool, sandbox));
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
 * The arguments of an `env` build step with their values hidden. Only an unambiguous list of `NAME=value` strings or a
 * complete alternating name/value list of strings without `=` is partially masked; any other shape is hidden whole.
 */
function maskEnvArgs(args: unknown): unknown {
  if (!Array.isArray(args)) return HIDDEN;
  if (args.every((a) => typeof a === "string" && a.includes("="))) {
    return args.map((a) => `${(a as string).slice(0, (a as string).indexOf("="))}=${HIDDEN}`);
  }
  if (args.length % 2 === 0 && args.every((a, i) => typeof a === "string" && (i % 2 === 1 || !a.includes("=")))) {
    return args.map((a, i) => (i % 2 === 1 ? HIDDEN : a));
  }
  return HIDDEN;
}

/** The reference kinds an environment variable may read its value from, with the fields of each: names only, no value. */
const VALUE_FROM_FIELDS: Readonly<Record<string, readonly string[]>> = {
  secretKeyRef: ["name", "key", "optional"],
  configMapKeyRef: ["name", "key", "optional"],
  fieldRef: ["apiVersion", "fieldPath"],
  resourceFieldRef: ["containerName", "resource", "divisor"],
};

/** A `valueFrom` with only the known reference kinds and their scalar fields; anything else is hidden. */
function maskValueFrom(value: unknown): unknown {
  if (!isObject(value)) return HIDDEN;
  const out: Record<string, unknown> = {};
  for (const [kind, ref] of Object.entries(value)) {
    const fields = Object.hasOwn(VALUE_FROM_FIELDS, kind) ? VALUE_FROM_FIELDS[kind] : undefined;
    if (!fields || !isObject(ref)) return HIDDEN;
    const known = Object.entries(ref).every(([f, x]) => fields.includes(f) && (x === null || ["string", "number", "boolean"].includes(typeof x)));
    if (!known) return HIDDEN;
    out[kind] = ref;
  }
  return out;
}

/** A list of environment variables with only their names and the references they read from; any other shape is hidden. */
function maskEnvironment(list: unknown): unknown {
  if (!Array.isArray(list)) return HIDDEN;
  return list.map((entry) => (!isObject(entry) ? HIDDEN : Object.fromEntries(Object.entries(entry).map(([k, v]) => {
    const key = foldKey(k);
    if (key === "name" && typeof v === "string") return [k, v];
    if (key === "valuefrom") return [k, maskValueFrom(v)];
    return [k, HIDDEN];
  }))));
}

/** The fields that list environment variables: a template's own and a sidecar container's. */
const ENVIRONMENT_KEYS = new Set(["environment", "env"]);
/** The build steps whose arguments are paths or a user name. Any other step's can be a script. */
const PLAIN_STEPS = new Set(["copy", "workdir", "user"]);

/** Keys whose value copies a template's spec or prints its build, so the whole value is hidden. */
const HIDDEN_TEMPLATE_KEYS = new Set(["kubectl.kubernetes.io/last-applied-configuration", "build_log"]);

/** A JSON key folded as the Workload Manager's decoder folds it: case-insensitive, with the long s and the Kelvin sign read as s and k. */
const foldKey = (key: string): string => key.toLowerCase().replace(/\u017f/g, "s").replace(/\u212a/g, "k");

/** The values of the keys that fold to a field name, so that each alias of the field is read and masked. */
function fieldValues(record: Record<string, unknown>, field: string): unknown[] {
  return Object.entries(record).filter(([k]) => foldKey(k) === field).map(([, v]) => v);
}

/**
 * A sandbox template with the names of its environment variables and no value, at any depth. `step` is set for one entry of
 * `steps`, the only place whose `args` are build-step arguments; anywhere else `args` and `command` are hidden.
 */
function maskTemplate(value: unknown, step = false): unknown {
  if (Array.isArray(value)) return value.map((item) => maskTemplate(item, step));
  if (!isObject(value)) return value;
  const types = fieldValues(value, "type").map((t) => (typeof t === "string" ? t.toLowerCase() : ""));
  const envStep = types.length > 0 && types.every((t) => t === "env");
  const plainStep = types.length > 0 && types.every((t) => PLAIN_STEPS.has(t));
  const variable = fieldValues(value, "name").some((n) => typeof n === "string") && fieldValues(value, "value").length > 0;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    const key = foldKey(k);
    if (HIDDEN_TEMPLATE_KEYS.has(key)) return [k, HIDDEN];
    if (v === null || v === undefined) return [k, v];
    if (ENVIRONMENT_KEYS.has(key)) return [k, maskEnvironment(v)];
    if (key === "command" || key === "entrypoint") return [k, HIDDEN];
    if (key === "steps" && Array.isArray(v)) return [k, v.map((s) => (isObject(s) ? maskTemplate(s, true) : HIDDEN))];
    if (key === "args") {
      if (!step) return [k, HIDDEN];
      if (plainStep) return [k, Array.isArray(v) && v.every((a) => typeof a === "string") ? v : HIDDEN];
      return [k, envStep ? maskEnvArgs(v) : HIDDEN];
    }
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
 * back by an approver who edited the card. Such a call must not be made. `sandbox` as in {@link maskToolInput}.
 */
export function writesMaskedValue(tool: string, input: unknown, sandbox?: boolean): boolean {
  if (!isObject(input)) return false;
  const name = safeToolName(tool);
  if (Object.hasOwn(SECRET_ARGUMENTS, name)) {
    return holdsPlaceholder(input[SECRET_ARGUMENTS[name]!]);
  }
  const sbName = sandboxToolName(tool, sandbox);
  if (Object.hasOwn(SANDBOX_SECRET_ARGUMENTS, sbName)) {
    return SANDBOX_SECRET_ARGUMENTS[sbName]!.some((field) => fieldValues(input, field.toLowerCase()).some(holdsPlaceholder));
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

/** The copy of a sandbox key answer: the issued key is hidden, the rest is kept. A cut-short answer is hidden whole. */
function maskKeyAnswer(text: string): string {
  const json = parsedJson(text);
  if (json === undefined) return /^\s*[[{]/.test(text) ? HIDDEN : text;
  if (isObject(json) && json.key !== undefined) json.key = HIDDEN;
  return JSON.stringify(json);
}

/**
 * The copy of a tool's answer that may be logged or shown as an event: an Agent Sandbox answer that carries template or
 * owner-policy specs has their environment values hidden, and one that was cut short is hidden whole. The answer returned
 * to the model is not changed. `sandbox` as in {@link maskToolInput}.
 */
export function maskToolResult(tool: string, text: string, sandbox?: boolean): string {
  if (!ofSandbox(tool, sandbox)) return text;
  if (SANDBOX_KEY_ANSWERS.test(tool)) return maskKeyAnswer(text);
  if (!SANDBOX_SPEC_ANSWERS.test(tool)) return text;
  const json = parsedJson(text);
  if (json === undefined) return /^\s*[[{]/.test(text) ? HIDDEN : text;
  const shown = maskTemplate(json);
  // A failed create says why in error and in detail: the build's own output can be there, so both are hidden. An answer
  // fitted to a turn's size holds the server's answer in result.
  for (const answer of isObject(shown) ? [shown, shown.result] : []) {
    if (!isObject(answer)) continue;
    if (answer.error !== undefined) answer.error = HIDDEN;
    if (isObject(answer.detail) && answer.detail.error !== undefined) answer.detail.error = HIDDEN;
  }
  if (isObject(shown) && shown.by !== undefined) shown.by = HIDDEN;
  return JSON.stringify(shown);
}

/** The value after the first `=` of an argument, or the argument itself when it has none. */
const assignedValue = (arg: unknown): unknown => (typeof arg === "string" ? arg.slice(arg.indexOf("=") + 1) : arg);

/** A value with its surrounding quotes taken off, as a Dockerfile reads it. */
const unquoted = (value: string): string => value.replace(/^(["'])(.*)\1$/s, "$2");

/**
 * The values a Dockerfile's ENV instructions set: `ENV KEY=VALUE ...` in any number of pairs, or the legacy `ENV KEY VALUE`
 * whose value is the rest of the line. A `\` at a line's end continues it. Scans linearly so long lines cannot stall.
 */
function dockerfileEnvValues(dockerfile: string): string[] {
  const found: string[] = [];
  for (const raw of dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^ENV\s+/i.exec(line);
    if (!head) continue;
    const rest = line.slice(head[0].length);
    let i = 0;
    while (i < rest.length && !/\s/.test(rest[i]!) && rest[i] !== "=") i++;
    if (rest[i] !== "=") {
      // Legacy form: ENV KEY VALUE
      const value = rest.slice(i).trim();
      if (value) found.push(unquoted(value));
      continue;
    }
    // Key-value form: ENV KEY=VALUE [KEY2=VALUE2 ...]
    let pos = 0;
    while (pos < rest.length) {
      while (pos < rest.length && /\s/.test(rest[pos]!)) pos++;
      if (pos >= rest.length) break;
      const eq = rest.indexOf("=", pos);
      if (eq < 0) break;
      let valStart = eq + 1;
      let valEnd = valStart;
      const quote = rest[valStart];
      if (quote === '"' || quote === "'") {
        valEnd++;
        while (valEnd < rest.length) {
          if (quote === '"' && rest[valEnd] === "\\") { valEnd += 2; continue; }
          if (rest[valEnd] === quote) { valEnd++; break; }
          valEnd++;
        }
      } else {
        while (valEnd < rest.length && !/\s/.test(rest[valEnd]!)) valEnd++;
      }
      found.push(unquoted(rest.slice(valStart, valEnd)));
      pos = valEnd;
    }
  }
  return found;
}

/** The environment values below `value`: of variable lists, of single variables and of `env` build steps. */
function environmentValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(environmentValues);
  if (!isObject(value)) return [];
  const found: unknown[] = [];
  if (fieldValues(value, "name").some((n) => typeof n === "string")) found.push(...fieldValues(value, "value"));
  if (fieldValues(value, "type").some((t) => typeof t === "string" && t.toLowerCase() === "env")) {
    for (const args of fieldValues(value, "args")) {
      if (!Array.isArray(args)) continue;
      // The same shapes as maskEnvArgs: NAME, VALUE pairs keep their values at the odd places; any other list may hold a value anywhere.
      const pairsOnly = args.length % 2 === 0 && args.every((a, i) => typeof a === "string" && (i % 2 === 1 || !a.includes("=")));
      found.push(...(pairsOnly ? args.filter((_, i) => i % 2 === 1) : args.map(assignedValue)));
    }
  }
  for (const child of Object.values(value)) found.push(...environmentValues(child));
  return found;
}

/**
 * The environment values and issued key that an Agent Sandbox call's input (an object) or answer (its text) carries, for a
 * caller that hides them wherever they are repeated. `sandbox` as in {@link maskToolInput}.
 */
export function sandboxEnvironmentValues(tool: string, content: unknown, sandbox?: boolean): string[] {
  if (!ofSandbox(tool, sandbox)) return [];
  const found: unknown[] = [];
  if (typeof content === "string") {
    const json = parsedJson(content);
    if (SANDBOX_KEY_ANSWERS.test(tool)) found.push(isObject(json) ? json.key : undefined);
    else if (SANDBOX_SPEC_ANSWERS.test(tool)) found.push(...environmentValues(json));
  } else if (isObject(content)) {
    const name = sandboxToolName(tool, sandbox);
    for (const field of Object.hasOwn(SANDBOX_SECRET_ARGUMENTS, name) ? SANDBOX_SECRET_ARGUMENTS[name]! : []) {
      for (const value of fieldValues(content, field.toLowerCase())) {
        if (field === "dockerfile") {
          if (typeof value === "string") found.push(...dockerfileEnvValues(value));
        } else {
          found.push(...(field === "envVars" && isObject(value) ? Object.values(value) : environmentValues(value)));
        }
      }
    }
  }
  return [...new Set(found.filter((v): v is string => typeof v === "string" && v !== ""))];
}

/**
 * The copy of a tool call's input that may be shown: any other tool's input is returned as it is. Idempotent.
 *
 * A secret's `secret_id` is its name, and every key-name rule reads that key as a credential and hides which
 * secret is being changed, so the copy says it as `id`. These tools take no `id` of their own: one that the call
 * carries all the same is shown as `other_id`, so that `id` is always the secret the call changes.
 *
 * `sandbox`: whether the tool's server is the Agent Sandbox's, whose arguments are then masked under any server name.
 * Left out, the server is not known and the tool's own name decides.
 */
export function maskToolInput(tool: string, input: unknown, sandbox?: boolean): unknown {
  const sbName = sandboxToolName(tool, sandbox);
  if (Object.hasOwn(SANDBOX_SECRET_ARGUMENTS, sbName)) {
    if (input === null || input === undefined) return input;
    if (!isObject(input)) return HIDDEN;
    const out: Record<string, unknown> = { ...input };
    for (const field of SANDBOX_SECRET_ARGUMENTS[sbName]!) {
      for (const [key, value] of Object.entries(out)) {
        if (foldKey(key) !== field.toLowerCase() || value === undefined || value === null || value === "") continue;
        delete out[key];
        out[key] = maskSandboxField(field, value);
      }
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

/** A script a call carries: the argument it is in, and what the call has there. */
export interface CarriedScript { at: string; given: string }

/**
 * The scripts a SaFE call carries, apart from its other arguments. SaFE takes each Base64 encoded and runs what it decodes to: the
 * start scripts (`entry_points`, `entry_point`) and the script of a node job (the input named `script`). Encoded, nobody can read one,
 * and no mask sees a credential inside. An argument that does not have the shape SaFE takes stays in `rest`. A name is read in any
 * case, as Go decodes a field: SaFE's tools take the exact name alone today, and a script shown that does not run does no harm.
 */
export function carriedScripts(tool: string, input: unknown): { scripts: CarriedScript[]; rest: Record<string, unknown> } {
  const scripts: CarriedScript[] = [];
  if (!safeToolName(tool) || !isObject(input)) return { scripts, rest: input as Record<string, unknown> };
  const rest = { ...input };
  const isScript = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  for (const [field, value] of Object.entries(input)) {
    if (!["entry_points", "entry_point"].includes(foldKey(field))) continue;
    const list: unknown[] = Array.isArray(value) ? value : [value];
    if (!list.some(isScript) || !list.every((v) => v === null || typeof v === "string")) continue;
    list.forEach((v, i) => { if (isScript(v)) scripts.push({ at: Array.isArray(value) ? `${field}[${i}]` : field, given: v }); });
    delete rest[field];
  }
  for (const [field, value] of Object.entries(input)) {
    if (foldKey(field) !== "inputs" || !Array.isArray(value)) continue;
    rest[field] = value.map((entry: unknown, i) => {
      if (!isObject(entry) || !fieldValues(entry, "name").includes("script")) return entry;
      return Object.fromEntries(Object.entries(entry).filter(([key, text]) => {
        const script = foldKey(key) === "value" && isScript(text);
        if (script) scripts.push({ at: `${field}[${i}]`, given: text });
        return !script;
      }));
    });
  }
  return { scripts, rest };
}

/**
 * Whether an approver's edit sends a script back with the mark that a hidden value is shown as (`<redacted`): it would run so. A script
 * the call had is no edit of theirs, whatever it says.
 */
export function editKeepsMask(tool: string, original: unknown, edited: unknown): boolean {
  const had = new Set(carriedScripts(tool, original).scripts.map(({ given }) => given));
  return carriedScripts(tool, edited).scripts.some(({ given }) => !had.has(given) && (scriptBytes(given) ?? given).includes("<redacted"));
}

/**
 * The bytes a script decodes to, which are what runs. Undefined for what is not Base64 by SaFE's own test, which it makes on the text
 * without the blanks around it: that runs as it is, or a decoder reads what it can of it.
 */
export function scriptBytes(given: string): Buffer | undefined {
  const base64 = /^[\s\x85]*([A-Za-z0-9+/]+={0,2})[\s\x85]*$/.exec(given)?.[1];
  return base64 && base64.length % 4 === 0 ? Buffer.from(base64, "base64") : undefined;
}
