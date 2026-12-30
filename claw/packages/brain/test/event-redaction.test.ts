// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SandboxValues } from "../src/events/sandbox-values.js";
import {
  redactEgressPayload,
  redactPersistedEvent,
  redactToolEvent,
} from "../src/events/redaction.js";

test("tool event arguments redact the complete environment payload", () => {
  const event = redactToolEvent({
    type: "toolUsed",
    tool: "bash",
    status: "start",
    argumentsDetail: {
      bash: {
        command: "curl -H 'Authorization: Bearer sk-live-secret-value' https://example.com",
        env: {
          OPENAI_API_KEY: "sk-another-secret",
          NORMAL_VALUE: "visible",
        },
      },
    },
  });

  const serialized = JSON.stringify(event);
  assert.equal(serialized.includes("sk-live-secret-value"), false);
  assert.equal(serialized.includes("sk-another-secret"), false);
  assert.equal((event.argumentsDetail as any).bash.env, "<redacted>");
});

test("non-tool events are copied without content redaction", () => {
  const source = {
    type: "AssistantMessage",
    data: { content: "user-visible content" },
  };
  const result = redactToolEvent(source);
  assert.deepEqual(result, source);
  assert.notEqual(result, source);
});

test("routed_model on AssistantMessage is kept", () => {
  const event = redactPersistedEvent({
    type: "AssistantMessage",
    routed_model: "claude-haiku-4-5",
    turn: 0,
    data: { content: [{ type: "text", text: "pong" }] },
  });
  assert.equal(event.routed_model, "claude-haiku-4-5");
});

test("assistant, result, and checkpoint text redact exact runtime credentials", () => {
  const secret = "tenant-runtime-key-123";
  const event = redactPersistedEvent({
    type: "exec_complete",
    final_text: `command printed ${secret}`,
    prompt: `do not repeat ${secret}`,
  }, [secret]);
  const checkpoint = redactEgressPayload({
    messages: [{ role: "assistant", content: `observed ${secret}` }],
    turns_completed: 1,
  }, [secret]);

  assert.equal(JSON.stringify(event).includes(secret), false);
  assert.equal(JSON.stringify(checkpoint).includes(secret), false);
});

test("tool descriptions and full output are redacted, not only arguments", () => {
  const event = redactPersistedEvent({
    type: "toolUsed",
    description: "Authorization: Bearer sk-description-secret",
    full_output: { api_key: "output-secret" },
  });
  const encoded = JSON.stringify(event);
  assert.equal(encoded.includes("sk-description-secret"), false);
  assert.equal(encoded.includes("output-secret"), false);
});

test("camelCase credential keys are redacted in tool arguments and results", () => {
  // Tool arguments and MCP results are JS objects, so their keys are camelCase
  // far more often than snake_case. These values have no credential shape for
  // redactSecrets to recognise, which makes the key name the only defence.
  const event = redactPersistedEvent({
    type: "toolUsed",
    argumentsDetail: {
      login: { userPassword: "hunter2", accessToken: "plain-value-1" },
    },
    full_output: {
      refreshToken: "plain-value-2",
      openaiApiKey: "plain-value-3",
      s3: { accessKeyId: "AKIA-visible", secretAccessKey: "plain-value-4" },
    },
  });
  const encoded = JSON.stringify(event);
  for (const leaked of ["hunter2", "plain-value-1", "plain-value-2", "plain-value-3", "plain-value-4"]) {
    assert.equal(encoded.includes(leaked), false, `${leaked} must not survive`);
  }
});

test("usage counters survive redaction in both spellings", () => {
  // tokenUsage is on every ExecuteResult handed to deliverAgentDone; masking it
  // would blank the numbers the UI reports rather than protect anything.
  const state = redactEgressPayload({
    tokenUsage: { input_tokens: 12, output_tokens: 4, cache_read: 0 },
    token_usage: { prompt_tokens: 7 },
    maxTokens: 4096,
  });
  assert.deepEqual(state, {
    tokenUsage: { input_tokens: 12, output_tokens: 4, cache_read: 0 },
    token_usage: { prompt_tokens: 7 },
    maxTokens: 4096,
  });
});

test("an absent credential field keeps its shape", () => {
  const event = redactPersistedEvent({ accessToken: null, apiKey: "", sessionToken: "real" });
  assert.deepEqual(event, { accessToken: null, apiKey: "", sessionToken: "<redacted>" });
});

// A tool named like a credential field (`mcp__safe__apikey_list`) used to have
// its whole argumentsDetail entry collapsed to the string "<redacted>". That
// string is persisted with the turn and replayed to the model as the tool
// call's input; the endpoint refuses a tool call whose arguments are not a JSON
// object and then fails every later turn of the session. The entry must stay
// an object while still withholding every value under it.
const credentialNamedTools: Array<{
  name: string;
  tool: string;
  input: unknown;
  want: unknown;
}> = [
  { name: "no-argument call stays an empty object", tool: "mcp__safe__apikey_list", input: {}, want: {} },
  {
    name: "flat input stays an object with keys and values hidden",
    tool: "mcp__safe__apikey_create",
    input: { name: "ci-key", ttl_days: 30 },
    want: { "<redacted-key-1>": "<redacted>", "<redacted-key-2>": "<redacted>" },
  },
  {
    name: "nested input keeps its shape",
    tool: "mcp__safe__apikey_update",
    input: { id: 5, opts: { labels: ["a", "b"], note: "n" }, empty: "", none: null },
    want: {
      "<redacted-key-1>": "<redacted>",
      "<redacted-key-2>": { "<redacted-key-1>": ["<redacted>", "<redacted>"], "<redacted-key-2>": "<redacted>" },
      "<redacted-key-3>": "",
      "<redacted-key-4>": null,
    },
  },
  {
    name: "token-named tool",
    tool: "mcp__vault__read_token",
    input: { path: "kv/data/app" },
    want: { "<redacted-key-1>": "<redacted>" },
  },
];

for (const c of credentialNamedTools) {
  test(`credential-named tool keeps an object input: ${c.name}`, () => {
    const event = redactPersistedEvent({
      type: "toolUsed",
      tool: c.tool,
      status: "start",
      argumentsDetail: { [c.tool]: c.input },
    });
    const got = (event.argumentsDetail as Record<string, unknown>)[c.tool];
    assert.deepEqual(got, c.want);
    assert.equal(typeof got, "object");
    assert.equal(Array.isArray(got), false);
  });
}

test("credential-named tool never lets a value through, even a vendor-shaped one", () => {
  const event = redactPersistedEvent({
    type: "toolUsed",
    tool: "mcp__safe__apikey_create",
    argumentsDetail: { mcp__safe__apikey_create: { name: "ak-live-1234567890abcdef", extra: { k: "visible?" } } },
  });
  const serialized = JSON.stringify(event);
  assert.equal(serialized.includes("ak-live-1234567890abcdef"), false);
  assert.equal(serialized.includes("visible?"), false);
});

test("a tool name that is not credential-like keeps field-level masking only", () => {
  const event = redactPersistedEvent({
    type: "toolUsed",
    tool: "mcp__safe__workload_list",
    argumentsDetail: { mcp__safe__workload_list: { workspace: "w1", apiKey: "k-123" } },
  });
  assert.deepEqual(
    (event.argumentsDetail as Record<string, unknown>).mcp__safe__workload_list,
    { workspace: "w1", apiKey: "<redacted>" },
  );
});

test("a non-object value under a credential-named tool is still withheld", () => {
  const event = redactPersistedEvent({
    type: "toolUsed",
    argumentsDetail: { mcp__safe__apikey_list: "raw-string-input" },
  });
  assert.equal((event.argumentsDetail as any).mcp__safe__apikey_list, "<redacted>");
});

// The whole input of a credential-named tool used to be masked, so a credential
// carried as an object KEY (a dynamic map keyed by token) was hidden too. A key
// can hold what a value can and no test of its shape can tell a name from a
// secret, so under a credential-named tool no key survives.
const hostileKeys: Array<{ name: string; key: string }> = [
  { name: "hyphenated live-key shape", key: "sk-live-abcdefghijklmnopqrstuvwxyz0123" },
  { name: "vendor-shaped token", key: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
  { name: "AWS access key id", key: "AKIAIOSFODNN7EXAMPLE" },
  { name: "long hex run", key: "0123456789abcdef0123456789abcdef" },
  { name: "word with digits on the end", key: "hunter2" },
  { name: "plain word", key: "swordfish" },
  { name: "exact runtime secret", key: "tenant-runtime-key-123" },
  { name: "very long key", key: "a".repeat(80) },
  { name: "key with a space", key: "has space" },
  { name: "prototype-shaped key", key: "__proto__" },
];

for (const c of hostileKeys) {
  test(`credential-named tool does not show a key: ${c.name}`, () => {
    const input = JSON.parse(`{${JSON.stringify(c.key)}: "v", "other": {"nested_${c.key.length}": 1}}`) as Record<string, unknown>;
    const event = redactPersistedEvent({
      type: "toolUsed",
      argumentsDetail: { mcp__svc__apikey_create: input },
    }, ["tenant-runtime-key-123"]);
    const got = (event.argumentsDetail as Record<string, Record<string, unknown>>).mcp__svc__apikey_create;
    const serialized = JSON.stringify(event);
    assert.equal(serialized.includes(c.key), false, "the key must not be serialized");
    assert.equal(serialized.includes("other"), false);
    assert.equal(serialized.includes("nested_"), false);
    assert.deepEqual(got, {
      "<redacted-key-1>": "<redacted>",
      "<redacted-key-2>": { "<redacted-key-1>": "<redacted>" },
    });
  });
}

test("a permissionRequest keeps the id and name of the key it targets, and masks a key value", () => {
  // The approval card for apikey_delete showed input.apikey_id as redacted, so
  // the approver could not tell which key would be deleted.
  const event = redactPersistedEvent({
    type: "permissionRequest",
    tool: "mcp__safe__apikey_delete",
    input: { apikey_id: 192, apikey_name: "claw5-gate-allow", api_key: "plainvalue-without-shape" },
  });
  const input = event.input as Record<string, unknown>;
  assert.equal(input.apikey_id, 192);
  assert.equal(input.apikey_name, "claw5-gate-allow");
  assert.equal(input.api_key, "<redacted>");
});

test("a permissionRequest masks a Vault secret_id and a map of passwords keyed by name", () => {
  // The value under secret_id / SecretID / VAULT_SECRET_ID IS the credential,
  // a plain UUID with no shape; passwords_by_name is a container whose child
  // keys say nothing. Both must stay masked whole.
  const uuid = "6a1c2f3e-0b4d-4e5f-8a9b-0c1d2e3f4a5b";
  const event = redactPersistedEvent({
    type: "permissionRequest",
    tool: "mcp__vault__approle_login",
    input: {
      secret_id: uuid,
      SecretID: uuid,
      VAULT_SECRET_ID: uuid,
      ROLE_SECRET_ID: uuid,
      passwords_by_name: { prod: "XkjQmzPl" },
      secrets_by_id: { "7": "XkjQmzPl" },
      credentials_by_name: { prod: "XkjQmzPl" },
      apikey_name: { prod: "XkjQmzPl" },
    },
  });
  const encoded = JSON.stringify(event);
  assert.ok(!encoded.includes(uuid), encoded);
  assert.ok(!encoded.includes("XkjQmzPl"), encoded);
  const input = event.input as Record<string, unknown>;
  for (const key of Object.keys(input)) assert.equal(input[key], "<redacted>", key);
});

test("a tool named ..._secret_by_id still masks every argument", () => {
  const event = redactPersistedEvent({
    type: "agent_step",
    argumentsDetail: { mcp__vault__read_secret_by_id: { id: "6a1c2f3e-0b4d-4e5f-8a9b-0c1d2e3f4a5b" } },
  });
  assert.ok(!JSON.stringify(event).includes("6a1c2f3e"), JSON.stringify(event));
});

test("a request for approval has the run's own credentials masked inside the Base64 scripts of its call", () => {
  const key = "ak-Xk9mzPl2vQr7Tn4Zz81";
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const decoded = (given: unknown) => Buffer.from(given as string, "base64").toString();
  const script = `curl -H 'X-Key: ${key}' https://x.example.invalid\necho 中文`;
  const request = (tool: string, input: Record<string, unknown>) => redactPersistedEvent({ type: "permissionRequest", tool, input }, { certain: [key], nominated: [] }).input as any;
  const masked = script.replace(key, "<redacted>");

  const create = request("mcp__safe__workload_create", { display_name: "t", entry_points: [b64(script), b64("echo ok"), null] });
  assert.equal(decoded(create.entry_points[0]), masked);
  assert.deepEqual(create, { display_name: "t", entry_points: [b64(masked), b64("echo ok"), null] }, "the rest is as it was");
  assert.equal(decoded(request("mcp__safe__opsjob_create", { entry_point: b64(script) }).entry_point), masked);
  assert.equal(decoded(request("mcp__safe__opsjob_create", { inputs: [{ name: "script", value: b64(script) }] }).inputs[0].value), masked);
  assert.equal(decoded(request("mcp__safe__opsjob_create", { inputs: [{ Name: "script", VALUE: b64(script) }] }).inputs[0].VALUE), masked);
  // One that is not UTF-8 is masked too, and keeps its bytes: the person is shown them written out.
  const bytes = Buffer.concat([Buffer.from(script), Buffer.from([0xd6, 0xd0]), Buffer.alloc(14, 0xff)]);
  const kept = Buffer.from(request("mcp__safe__opsjob_create", { entry_point: bytes.toString("base64") }).entry_point, "base64");
  assert.deepEqual(kept, Buffer.concat([Buffer.from(masked), Buffer.from([0xd6, 0xd0]), Buffer.alloc(14, 0xff)]));
  // Base64 can have the shape of a credential in it: masked there, the script could not be decoded any more.
  const shaped = `${Buffer.from("echo ok\nrm -rf /data   #").toString("base64")}${"/AKIAABCDEFGHIJKLMNOP".padEnd(24, "A")}`;
  assert.equal(request("mcp__safe__opsjob_create", { entry_point: shaped }).entry_point, shaped);
  // What is no script, or is the credential itself, is masked as in any event.
  assert.equal(request("mcp__safe__opsjob_create", { entry_point: `run ${key}` }).entry_point, "run <redacted>");
  const hex = "0123456789abcdef".repeat(2);
  const raw = redactPersistedEvent({ type: "permissionRequest", tool: "mcp__safe__opsjob_create", input: { entry_point: hex } }, { certain: [hex], nominated: [] });
  assert.ok(!JSON.stringify(raw).includes(hex), JSON.stringify(raw));
  // The call in the run's history is as it was made, or a model that copies it would send the masked script.
  const input = { entry_point: b64(script) };
  assert.deepEqual(redactPersistedEvent({ type: "toolUsed", argumentsDetail: { mcp__safe__opsjob_create: input } }, [key]).argumentsDetail, { mcp__safe__opsjob_create: input });
});

test("a secret of several lines is masked also when only some of its lines are printed", () => {
  // Made here, so that no text in this file has the form of a key.
  const digest = (seed: string, form: "base64" | "hex") => createHash("sha384").update(seed).digest(form);
  const body = [digest("line 1", "base64"), digest("line 2", "base64"), `${digest("line 3", "base64").slice(0, 30)}==`];
  const label = (edge: string) => `-----${edge} KEY FILE-----`;
  const pem = [label("BEGIN"), ...body, label("END")].join("\n");
  const hex = digest("id", "hex").slice(0, 32);
  const file = JSON.stringify({ type: "account", token_uri: "https://oauth2.example.invalid/token", home: "/workspace/projects/internationalization", key_id: hex, private_key: pem }, null, 2);
  const masked = (text: string, secret: string) => (redactPersistedEvent({ type: "toolResult", output: text }, { certain: [], nominated: [secret] }) as { output: string }).output;
  const numbered = (text: string) => text.split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n");
  const cut = (text: string) => `KEY=${text}`.split("\n").map((line) => line.split("=")[0]).join("\n");
  for (const secret of [pem, file]) {
    for (const text of [secret, numbered(secret), cut(secret), secret.split("\n").slice(0, 6).join("\n"), secret.split("\n").slice(2).join("\n"), numbered(pem)]) {
      const out = masked(text, secret);
      for (const part of [...body.map((line) => line.replace(/=+$/, "")), hex]) assert.ok(!out.includes(part), `${part} is left in ${out}`);
    }
  }
  // A host name may have the form of a generated part, with a scheme or without. A password in the address is still one.
  const [cluster, password] = [digest("cluster", "hex").slice(0, 32), digest("password", "hex").slice(0, 32)];
  const config = `server: https://${cluster}.k8s.example.invalid:6443\nissuer: ${cluster}.auth.example.invalid\nproxy: http://robot:${password}@proxy.example.invalid/x\nkey: ${hex}`;
  const hosts = `connect to https://${cluster}.k8s.example.invalid:6443/healthz, then ${cluster}.auth.example.invalid`;
  assert.equal(masked(hosts, config), hosts);
  assert.equal(masked(`login robot ${password} key ${hex}`, config), "login robot <redacted> key <redacted>");
  // Hex may happen to have no letter.
  const digits = "31415926535897932384626433832795";
  assert.equal(masked(`2\t${digits}`, `user: robot\npin: ${digits}`), "2\t<redacted>");
  // Nor need it stand alone: a prefix stays, the hex does not.
  assert.equal(masked(`token = pat${hex}`, `[DEFAULT]\ntoken = pat${hex}`), "token = pat<redacted>");
  // A password in an address may hold an `@` of its own.
  const [first, second] = [digest("first", "hex").slice(0, 32), digest("second", "hex").slice(0, 32)];
  assert.equal(masked(`url postgres://admin:${first}@${second}@db.example.invalid/prod`, `a=1\nDB=postgres://admin:${first}@${second}@db.example.invalid/prod`), "url postgres://<redacted>@<redacted>@db.example.invalid/prod");
  // A token of the other Base64 alphabet is broken by `-` and `_` into short pieces, and is masked whole. Paths and names of words are not.
  const token = "x7Kq2mVb-R4tLz9Wc_h8Np3sYd";
  const paths = "/workspace/projects/MyProject2/data and my-Service-Account-2024-production-key";
  const settings = `data: /workspace/projects/MyProject2/data\nname: my-Service-Account-2024-production-key\ntoken: ${token}`;
  assert.equal(masked(`2\t${token}\n${paths}`, settings), `2\t<redacted>\n${paths}`);
  // The ordinary lines of such a file are ordinary text elsewhere, and stay.
  const plain = `"type": "account" at https://oauth2.example.invalid/token in /workspace/projects/internationalization\n${label("BEGIN")} marks a key`;
  assert.equal(masked(plain, file), plain);
  // A secret of one line is hunted whole, as before: a part of it is not.
  assert.equal(masked(`part ${body[0]}`, `${body[0]}.${body[1]}`), `part ${body[0]}`);
});

test("a payload works out the parts of a secret once, not for each of its strings", () => {
  let reads = 0;
  const key = ["first", "second"].map((seed) => createHash("sha384").update(seed).digest("base64"));
  const secrets = { certain: [], get nominated() { reads += 1; return [key.join("\n")]; } };
  const out = redactEgressPayload({ messages: Array.from({ length: 200 }, (_, i) => `${i}\t${key[i % 2]}`) }, secrets);
  assert.deepEqual(out.messages.slice(0, 2), ["0\t<redacted>", "1\t<redacted>"]);
  assert.equal(reads, 1);
});

test("a script in an Agent Sandbox's environment is hidden whole, and its lines stay ordinary text", () => {
  const commit = createHash("sha1").update("a commit").digest("hex");
  const script = `#!/bin/sh\nset -e\ngit checkout ${commit}\n`;
  const values = new SandboxValues();
  values.add("mcp__sandbox__template_create", { spec: { environment: [{ name: "SETUP", value: script }] } });
  const masked = (text: string) => redactEgressPayload({ text }, values.joined([])).text;
  assert.equal(masked(`runs ${script}`), "runs <redacted>");
  assert.equal(masked(`HEAD is now at ${commit}`), `HEAD is now at ${commit}`);
  // The run's own credential of several lines is still looked for in parts beside it.
  const key = createHash("sha384").update("own").digest("base64");
  assert.equal(redactEgressPayload(`2\t${key}`, values.joined({ certain: [], nominated: [`user: robot\n${key}`] })), "2\t<redacted>");
});
