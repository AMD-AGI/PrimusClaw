// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A secret's values and an addon's Helm values are not in an approval's words or in an event a client reads. */
import test from "node:test";
import assert from "node:assert/strict";
import { maskToolInput, maskToolResult, redactSecrets, sandboxEnvironmentValues, writesMaskedValue } from "@claw/utils";
import { redactPublicJson } from "../src/events/redaction.js";
import { approvalAction, approvalTarget } from "../src/notifications/approval-target.js";

const FAKE = "ZmFrZS12YWx1ZS0x";
const CALLS: Array<[string, Record<string, unknown>, string[]]> = [
  ["mcp__safe__secret_create", { name: "demo-general", type: "general", params: [{ SETTING: FAKE }], workspace_ids: ["ws-demo"] },
    ["demo-general", "general", "ws-demo", "SETTING"]],
  ["mcp__safe__secret_create", { name: "demo-image", type: "image", params: [{ server: "registry.example", username: "fake-user", password: FAKE }], workspace_ids: ["ws-demo"] },
    ["demo-image", "image", "ws-demo", "registry.example", "username", "password"]],
  ["mcp__safe__secret_update", { secret_id: "demo-general", params: [{ SETTING: FAKE }], workspace_ids: ["ws-demo"] },
    ["demo-general", "ws-demo", "SETTING"]],
  ["mcp__safe__addon_create", { cluster_id: "cluster-demo", release_name: "demo-addon", template: "demo-template", values: `adminPw: ${FAKE}` },
    ["cluster-demo", "demo-addon", "demo-template"]],
  ["mcp__safe__addon_update", { cluster_id: "cluster-demo", addon_id: "demo-addon", template: "demo-template", values: `adminPw: ${FAKE}` },
    ["cluster-demo", "demo-addon", "demo-template"]],
];

test("a sandbox key answer keeps its key out of the copies, under any server name", () => {
  const key = `e2b_${"0123456789abcdef".repeat(3).slice(0, 40)}`;
  const answer = JSON.stringify({ keyID: "k1", key });
  const name = "mcp__agent-sandbox__sandbox_key_create";
  const shown = maskToolResult(name, answer);
  assert.ok(!shown.includes(key));
  assert.ok(shown.includes("k1"));
  assert.ok(!maskToolResult("mcp__box__sandbox_key_create", answer, true).includes(key));
  assert.equal(maskToolResult(name, shown), shown, "idempotent");
});

test("an e2b key in free text is redacted", () => {
  const key = `e2b_${"0123456789abcdef".repeat(3).slice(0, 40)}`;
  const out = redactSecrets(`key ${key} done`).text;
  assert.ok(!out.includes(key));
});

test("approval words name what is approved and hold no value", () => {
  for (const [tool, input, kept] of CALLS) {
    const before = structuredClone(input);
    for (const text of [approvalTarget(tool, input), approvalAction(tool, input, true).action, approvalAction(tool, input, false).action]) {
      assert.ok(!text.includes(FAKE) && !text.includes("fake-user"), text);
      for (const word of kept) assert.ok(text.includes(word), `keeps ${word}: ${text}`);
    }
    assert.deepEqual(input, before, "the input is not changed in place");
  }
});

test("an event a connector or a client sends through the API is masked the same way", () => {
  for (const [tool, input] of CALLS) {
    for (const event of [{ tool, input }, { tool, input: JSON.stringify(input) }, { argumentsDetail: { [tool]: input } }]) {
      const out = JSON.stringify(redactPublicJson(event));
      assert.ok(!out.includes(FAKE), out);
    }
  }
});

test("another tool's params and values are shown as before", () => {
  const input = { params: [{ replicas: "3" }], values: "replicas: 3" };
  assert.deepEqual(redactPublicJson({ tool: "mcp__ops__scale", input }), { tool: "mcp__ops__scale", input });
  assert.match(approvalTarget("mcp__ops__scale", input), /replicas/);
  // The same tool name on another server: its arguments are not SaFE's.
  for (const tool of ["mcp__ops__addon_update", "mcp__ops__secret_update", "addon_update"]) {
    const other = { secret_id: "demo", params: { size: 3 }, values: "replicas: 3" };
    assert.deepEqual(maskToolInput(tool, other), other);
    assert.equal(writesMaskedValue(tool, { params: "<redacted>", values: "<redacted>" }), false);
  }
});

test("the secret a call changes is the one shown, also when the call carries an `id` of its own", () => {
  for (const tool of ["mcp__safe__secret_delete", "mcp__safe__secret_update"]) {
    for (const input of [{ secret_id: "real-one", id: "decoy" }, { id: "decoy", secret_id: "real-one" }]) {
      const shown = maskToolInput(tool, input);
      assert.deepEqual(shown, { id: "real-one", other_id: "decoy" });
      assert.deepEqual(maskToolInput(tool, shown), shown);
      assert.match(approvalTarget(tool, input), /(^|\s)id=real-one other_id=decoy/);
      assert.match(JSON.stringify(approvalAction(tool, input, false)), /\bid=real-one\b/);
      assert.deepEqual(redactPublicJson({ tool, input }), { tool, input: shown });
    }
  }
});

test("an entry's server is shown only when the call creates an image secret", () => {
  const login = { server: "registry.example", username: "fake-user", password: FAKE };
  const shown = (tool: string, input: Record<string, unknown>) => approvalTarget(tool, input);
  for (const [tool, input] of [
    ["mcp__safe__secret_create", { name: "demo", type: "general", params: [{ server: FAKE }] }],
    ["mcp__safe__secret_create", { name: "demo", type: "general", params: [login] }],
    ["mcp__safe__secret_create", { name: "demo", params: [login] }],
    ["mcp__safe__secret_update", { secret_id: "demo", params: [{ server: FAKE }] }],
    ["mcp__safe__secret_update", { secret_id: "demo", params: [{ server: FAKE, username: "fake-user" }] }],
    ["mcp__safe__secret_update", { secret_id: "demo", params: [{ ...login, SETTING: "x" }] }],
    // An update has no type: a general secret can hold just these three names.
    ["mcp__safe__secret_update", { secret_id: "demo", params: [login] }],
    ["mcp__safe__secret_update", { secret_id: "demo", type: "image", params: [login] }],
  ] as Array<[string, Record<string, unknown>]>) {
    const text = shown(tool, input);
    assert.ok(text.includes("server") && !text.includes(FAKE) && !text.includes("registry.example"), text);
  }
  assert.match(shown("mcp__safe__secret_create", { name: "demo", type: "image", params: [login] }), /registry\.example/);
});

test("Helm values are shown as their top-level keys and nothing else", () => {
  const yaml = [
    "# comment: not a key",
    "image: registry.example/demo",
    "replicas: 2",
    `adminPassword: ${FAKE}`,
    "nested:",
    `  inner: ${FAKE}`,
    "script: |",
    `  export PW: ${FAKE}`,
    "list:",
    `- item: ${FAKE}`,
  ].join("\n");
  const object = { image: "demo", adminPassword: FAKE, nested: { inner: FAKE } };
  for (const [values, expected] of [
    [yaml, "keys: image, replicas, adminPassword, nested, script, list (values hidden)"],
    [object, "keys: image, adminPassword, nested (values hidden)"],
    [JSON.stringify(object, null, 2), "keys: image, adminPassword, nested (values hidden)"],
    [`{a: ${FAKE}}`, "<redacted>, 1 lines"],
    [`${FAKE}\n${FAKE}`, "<redacted>, 2 lines"],
    [JSON.stringify([FAKE]), "<redacted>, 1 lines"],
  ] as Array<[unknown, string]>) {
    const input = { cluster_id: "cluster-demo", addon_id: "demo-addon", values };
    const event = redactPublicJson({ tool: "mcp__safe__addon_update", input }) as { input: { values: string } };
    assert.equal(event.input.values, expected);
    assert.deepEqual(redactPublicJson(event), event, "masking a masked copy changes nothing");
    const texts = [approvalTarget("mcp__safe__addon_update", input), approvalAction("mcp__safe__addon_update", input, false).action];
    for (const text of texts) assert.ok(text.includes(expected) && !text.includes(FAKE), text);
  }
});

test("the list of keys is bounded in number and length", () => {
  const values = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}_${"x".repeat(80)}`, FAKE]));
  const event = redactPublicJson({ tool: "mcp__safe__addon_create", input: { values } }) as { input: { values: string } };
  const names = event.input.values.slice("keys: ".length, -" (values hidden)".length).split(", ");
  assert.equal(names.length, 21);
  assert.ok(names.slice(0, 20).every((name) => name.length === 60), event.input.values);
  assert.equal(names[20], "and 5 more");
});

test("sandbox_create envVars values are redacted while keeping variable names", () => {
  const input = { templateID: "py", envVars: { DB_PASSWORD: FAKE, MODE: "prod" } };
  const event = redactPublicJson({ tool: "mcp__agent-sandbox__sandbox_create", input }) as {
    input: { templateID: string; envVars: Record<string, string> };
  };
  assert.equal(event.input.templateID, "py");
  assert.deepEqual(event.input.envVars, { DB_PASSWORD: "[REDACTED]", MODE: "<redacted>" });
  assert.deepEqual(redactPublicJson(event), event, "masking a masked copy changes nothing");
});

test("template environment values are redacted in every sandbox template tool, under any server name", () => {
  const spec = {
    environment: [{ name: "DB_URL", value: FAKE }, { name: "REF", valueFrom: { secretKeyRef: { name: "s", key: "k" } } }],
    template: { fromImage: "img", steps: [{ type: "env", args: [`TOKEN_A=${FAKE}`] }, { type: "ENV", args: ["B", FAKE] }, { type: "run", args: ["make"] }] },
  };
  const shown = {
    environment: [{ name: "DB_URL", value: "<redacted>" }, { name: "REF", valueFrom: { secretKeyRef: { name: "s", key: "k" } } }],
    template: { fromImage: "img", steps: [{ type: "env", args: ["TOKEN_A=<redacted>"] }, { type: "ENV", args: ["B", "<redacted>"] }, { type: "run", args: "<redacted>" }] },
  };
  for (const server of ["agent-sandbox", "sandbox", "my__box"]) {
    for (const [tool, input, expected] of [
      ["template_create", { name: "t", spec }, { name: "t", spec: shown }],
      ["template_update", { name: "t", spec }, { name: "t", spec: shown }],
      ["admin_owner_policy_put", { name: "t", template: { spec } }, { name: "t", template: { spec: shown } }],
      ["sandbox_create", { templateID: "t", envVars: { MODE: FAKE } }, { templateID: "t", envVars: { MODE: "<redacted>" } }],
    ] as const) {
      const name = `mcp__${server}__${tool}`;
      const masked = maskToolInput(name, input);
      assert.deepEqual(masked, expected, name);
      assert.deepEqual(maskToolInput(name, masked), masked, "idempotent");
      assert.equal(writesMaskedValue(name, input), false, name);
      assert.equal(writesMaskedValue(name, masked), true, name);
    }
  }
  assert.ok(JSON.stringify(spec).includes(FAKE), "the call's own input is not changed");
});

test("every assignment of an env step is hidden, whatever the other arguments are", () => {
  const name = "mcp__agent-sandbox__template_create";
  for (const args of [
    [`DB_PASSWORD=${FAKE}`, ""],
    [`A=${FAKE}`, "B", `C=${FAKE}`],
  ]) {
    const input = { name: "t", spec: { template: { fromImage: "img", steps: [{ type: "env", args }] } } };
    const masked = maskToolInput(name, input) as { spec: { template: { steps: Array<{ args: unknown }> } } };
    assert.equal(masked.spec.template.steps[0]!.args, "<redacted>");
    assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
    assert.equal(writesMaskedValue(name, masked), true, name);
  }
});

test("field names that fold to a template field under Unicode case folding are read as that field", () => {
  const name = "mcp__agent-sandbox__template_create";
  const input = { name: "t", spec: { template: { fromImage: "img", steps: [{ type: "env", "argſ": [`CONFIG=${FAKE}`] }] } } };
  const masked = maskToolInput(name, input);
  assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  assert.deepEqual(masked, { name: "t", spec: { template: { fromImage: "img", steps: [{ type: "env", "argſ": ["CONFIG=<redacted>"] }] } } });
});

test("template fields are read without regard to case, as the Workload Manager reads them", () => {
  const name = "mcp__agent-sandbox__template_create";
  const spec = {
    Environment: [{ Name: "DB_URL", Value: FAKE }, { name: "X", VALUE: FAKE, value: FAKE }],
    Template: { FromImage: "img", Steps: [{ Type: "env", Args: [`TOKEN=${FAKE}`] }] },
  };
  const input = { name: "t", spec };
  const masked = maskToolInput(name, input);
  assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  assert.deepEqual(maskToolInput(name, masked), masked, "idempotent");
  assert.equal(writesMaskedValue(name, masked), true, name);
  assert.ok(JSON.stringify(spec).includes(FAKE), "the call's own input is not changed");
});

test("a Dockerfile is hidden in every copy and cannot be written back as a placeholder", () => {
  const name = "mcp__agent-sandbox__template_create";
  const input = { name: "t", dockerfile: `FROM img\nENV TOKEN=${FAKE}`, spec: { template: { fromImage: "img" } } };
  const masked = maskToolInput(name, input) as Record<string, unknown>;
  assert.equal(masked.dockerfile, "<redacted>");
  assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  assert.ok(!JSON.stringify(redactPublicJson({ tool: name, input })).includes(FAKE));
  assert.equal(writesMaskedValue(name, masked), true, name);
  assert.equal(writesMaskedValue(name, input), false, name);
  assert.deepEqual(maskToolInput(name, masked), masked, "idempotent");
});

test("a template or owner policy answer is shown without its environment values, other answers are not changed", () => {
  const spec = { template: { fromImage: "img", steps: [{ type: "env", args: [`TOKEN=${FAKE}`] }] }, environment: [{ name: "DB_URL", value: FAKE }] };
  const answer = JSON.stringify({ namespace: "ns", name: "t", spec });
  const maskedSpec = (maskToolInput("mcp__agent-sandbox__template_create", { spec }) as { spec: unknown }).spec;
  for (const tool of ["mcp__agent-sandbox__template_get", "mcp__box__template_list", "mcp__agent-sandbox__admin_owner_policy_get"]) {
    const shown = maskToolResult(tool, answer);
    assert.ok(!shown.includes(FAKE), shown);
    assert.deepEqual(JSON.parse(shown), { namespace: "ns", name: "t", spec: maskedSpec }, tool);
    assert.equal(maskToolResult(tool, shown), shown, "idempotent");
  }
  assert.equal(maskToolResult("mcp__agent-sandbox__sandbox_list", answer), answer);
  assert.equal(maskToolResult("mcp__agent-sandbox__template_get", "plain error text"), "plain error text");
  assert.ok(answer.includes(FAKE), "the answer itself is not changed");
});

test("an alternating env step hides every value, including one with an equals sign or a URL query", () => {
  const name = "mcp__agent-sandbox__template_create";
  for (const [args, shown] of [
    [["TOKEN", `${FAKE}==`], ["TOKEN", "<redacted>"]],
    [["URL", `https://user:pass@example.invalid/x?token=${FAKE}`], ["URL", "<redacted>"]],
    [["A", "B", "C", `${FAKE}=`], ["A", "<redacted>", "C", "<redacted>"]],
  ] as Array<[string[], string[]]>) {
    const masked = maskToolInput(name, { name: "t", spec: { template: { fromImage: "img", steps: [{ type: "env", args }] } } }) as {
      spec: { template: { steps: Array<{ args: string[] }> } };
    };
    assert.deepEqual(masked.spec.template.steps[0]!.args, shown, args.join(" "));
    assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  }
});

test("a template answer's copy of its spec and its build log are hidden", () => {
  const name = "mcp__agent-sandbox__template_create";
  const answer = {
    name: "t",
    metadata: { annotations: { "kubectl.kubernetes.io/last-applied-configuration": JSON.stringify({ spec: { environment: [{ name: "DB", value: FAKE }] } }) } },
    build_log: `ENV TOKEN=${FAKE}`,
    error: { detail: { build_log: `step 2: ${FAKE}` } },
  };
  const shown = maskToolResult(name, JSON.stringify(answer));
  assert.ok(!shown.includes(FAKE), shown);
  const parsed = JSON.parse(shown);
  assert.equal(parsed.build_log, "<redacted>");
  assert.equal(parsed.error, "<redacted>");
  assert.equal(parsed.metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"], "<redacted>");
  assert.equal(maskToolResult(name, shown), shown, "idempotent");
});

test("an environment entry without a name has its value hidden too", () => {
  const name = "mcp__agent-sandbox__template_create";
  const input = { name: "t", spec: { environment: [{ value: FAKE }, { Value: FAKE, name: 3 }, { name: "OK", value: "x" }] } };
  const masked = maskToolInput(name, input);
  assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  assert.deepEqual(maskToolInput(name, masked), masked, "idempotent");
});

test("a failed template create's error and its build output are hidden in copies", () => {
  const name = "mcp__agent-sandbox__template_create";
  const answer = { error: `build failed: ENV TOKEN=${FAKE}`, status: 500, detail: { error: `termination: TOKEN=${FAKE}`, code: 1 } };
  const shown = maskToolResult(name, JSON.stringify(answer));
  assert.ok(!shown.includes(FAKE), shown);
  const parsed = JSON.parse(shown);
  assert.equal(parsed.error, "<redacted>");
  assert.equal(parsed.detail.error, "<redacted>");
  assert.equal(parsed.status, 500);
  assert.equal(parsed.detail.code, 1);
  assert.equal(maskToolResult(name, shown), shown, "idempotent");
});

test("template fields of an unexpected shape, sidecar env entries and script arguments are hidden", () => {
  const name = "mcp__agent-sandbox__template_create";
  const step = (type: string, args: unknown) => ({ template: { fromImage: "img", steps: [{ type, args }] } });
  for (const spec of [
    { environment: { CONFIG: FAKE } },
    { environment: FAKE },
    { environment: [{ name: "A", CONFIG: FAKE }] },
    { template: { fromImage: "img", sidecars: [{ name: "side", image: "img", env: [{ value: FAKE }] }] } },
    { template: { fromImage: "img", sidecars: [{ name: "side", image: "img", command: ["sh", "-c", `A=${FAKE} run`], args: [FAKE] }] } },
    step("env", FAKE),
    step("env", { CONFIG: FAKE }),
    step("env", [{ name: "CONFIG", value: FAKE }]),
    step("env", [{ CONFIG: FAKE }, "x"]),
    step("run", [`export APP_CONFIG=${FAKE}`]),
  ]) {
    const masked = maskToolInput(name, { name: "t", spec });
    assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
    assert.deepEqual(maskToolInput(name, masked), masked, "idempotent");
    assert.equal(writesMaskedValue(name, masked), true);
    assert.ok(!maskToolResult("mcp__agent-sandbox__template_get", JSON.stringify({ spec })).includes(FAKE));
  }
  const kept = { name: "t", spec: step("workdir", ["/app"]) };
  assert.deepEqual(maskToolInput(name, kept), kept);
});

test("a secret-bearing argument is hidden however its name is cased", () => {
  for (const [tool, input] of [
    ["sandbox_create", { EnvVars: { CONFIG: FAKE } }],
    ["template_create", { SPEC: { environment: [{ name: "A", value: FAKE }] }, DockerFile: `ENV A=${FAKE}` }],
    ["admin_owner_policy_put", { Template: { spec: { environment: [{ name: "A", value: FAKE }] } } }],
  ] as Array<[string, Record<string, unknown>]>) {
    const name = `mcp__agent-sandbox__${tool}`;
    const masked = maskToolInput(name, input) as Record<string, unknown>;
    assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
    assert.deepEqual(Object.keys(masked).sort(), Object.keys(input).sort());
    assert.equal(writesMaskedValue(name, masked), true, name);
  }
});

test("a server known not to be the Agent Sandbox keeps its own arguments and answers", () => {
  const input = { spec: { environment: [{ name: "A", value: "<redacted>" }] } };
  const answer = JSON.stringify({ name: "title", value: "text", error: "none" });
  assert.deepEqual(maskToolInput("mcp__documents__template_create", input, false), input);
  assert.equal(writesMaskedValue("mcp__documents__template_create", input, false), false);
  assert.equal(maskToolResult("mcp__documents__template_get", answer, false), answer);
  assert.notEqual(maskToolResult("mcp__box__template_get", answer, true), answer);
  assert.notEqual(maskToolResult("mcp__agent-sandbox__template_get", answer, false), answer);
});

test("a template answer that was cut short is hidden whole", () => {
  const cut = JSON.stringify({ spec: { environment: [{ name: "A", value: FAKE }] } }).slice(0, -3);
  assert.equal(maskToolResult("mcp__agent-sandbox__template_get", cut), "<redacted>");
});

test("a valueFrom that is not a reference keeps no value, and a reference keeps its name", () => {
  const name = "mcp__agent-sandbox__template_create";
  const env = [{ name: "A", valueFrom: { value: FAKE } }, { name: "B", valueFrom: { secretKeyRef: { name: "s", key: "k" } } }];
  const masked = maskToolInput(name, { name: "t", spec: { environment: env } }) as { spec: { environment: unknown[] } };
  assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  assert.deepEqual(masked.spec.environment[1], { name: "B", valueFrom: { secretKeyRef: { name: "s", key: "k" } } });
});

test("a step whose type aliases disagree keeps no argument, whatever its case", () => {
  const spec = { steps: [{ Type: "env", type: "run", args: ["printf 'PRIVATE_VALUE'"] }] };
  const shown = maskToolResult("mcp__agent-sandbox__template_get", JSON.stringify({ spec }));
  assert.ok(!shown.includes("PRIVATE_VALUE"));
});

test("a sidecar's or a container's arguments and command are hidden, whatever its fields say", () => {
  const name = "mcp__agent-sandbox__template_create";
  const sidecar = { name: "side", image: "img", type: "workdir", args: [`TOKEN=${FAKE}`], command: [`A=${FAKE}`] };
  const masked = maskToolInput(name, { name: "t", spec: { template: { fromImage: "img", sidecars: [sidecar] } } });
  assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  const steps = { template: { fromImage: "img", steps: [{ type: "workdir", args: ["/app"] }, { type: "user", args: ["app"] }] } };
  assert.deepEqual(maskToolInput(name, { name: "t", spec: steps }), { name: "t", spec: steps });
});

test("a mixed env step argument list hides all arguments", () => {
  const spec = { steps: [{ type: "env", args: ["A=one", "B", FAKE] }] };
  const shown = maskToolResult("mcp__agent-sandbox__template_get", JSON.stringify({ spec }));
  assert.ok(!shown.includes(FAKE), shown);
});

test("cluster role entryPoint is hidden in inputs and answers, whatever its case", () => {
  const name = "mcp__agent-sandbox__admin_owner_policy_put";
  const spec = { cluster: { roles: [{ name: "worker", entryPoint: `export K=${FAKE}`, EntryPoint: `export J=${FAKE}` }] } };
  const masked = maskToolInput(name, { template: { name: "t", spec } });
  assert.ok(!JSON.stringify(masked).includes(FAKE), JSON.stringify(masked));
  const shown = maskToolResult("mcp__agent-sandbox__admin_owner_policy_get", JSON.stringify({ templates: [{ name: "t", spec }] }));
  assert.ok(!shown.includes(FAKE), shown);
});

test("a fitted owner-policy answer hides its by summaries", () => {
  const fitted = {
    items: [{ name: "t", spec: { environment: [{ name: "A", value: FAKE }] } }],
    by: { "spec.environment": { value: { [FAKE]: 1 } } },
  };
  const shown = maskToolResult("mcp__agent-sandbox__admin_owner_policy_list", JSON.stringify(fitted));
  assert.ok(!shown.includes(FAKE), shown);
});

test("the API masks an MCP call by the server its event names, and by the tool's name when it names none", () => {
  const tool = "mcp__documents__template_create";
  const input = { spec: { environment: [{ name: "A", value: FAKE }] } };
  for (const [server, hidden] of [[{ sandbox_server: false }, false], [{ sandbox_server: true }, true], [{}, true]] as const) {
    assert.equal(!JSON.stringify(redactPublicJson({ tool, input, ...server })).includes(FAKE), hidden);
    assert.equal(!JSON.stringify(redactPublicJson({ tool, argumentsDetail: { [tool]: input }, ...server })).includes(FAKE), hidden);
    const known = (server as { sandbox_server?: boolean }).sandbox_server;
    assert.equal(!approvalTarget(tool, input, known).includes(FAKE), hidden);
    assert.equal(!approvalAction(tool, input, false, known).action.includes(FAKE), hidden);
  }
});

test("an env step's values are collected whatever its argument list holds", () => {
  const input = { name: "t", spec: { template: { fromImage: "img", steps: [{ type: "env", args: ["CONFIG=fake-config-value", "ignored"] }] } } };
  const values = sandboxEnvironmentValues("mcp__agent-sandbox__template_create", input);
  assert.ok(values.includes("fake-config-value"), JSON.stringify(values));
});

test("a Dockerfile's ENV values are collected in both forms, across continued lines", () => {
  const dockerfile = "FROM img\nENV CONFIG=fake-config-value TOKEN=\"fake-token-value\"\nENV LEGACY fake legacy value\nENV MULTI=fake-multi-value \\\n  OTHER=fake-other-value\n";
  const values = sandboxEnvironmentValues("mcp__agent-sandbox__template_create", { name: "t", dockerfile });
  for (const v of ["fake-config-value", "fake-token-value", "fake legacy value", "fake-multi-value", "fake-other-value"]) {
    assert.ok(values.includes(v), `${v} in ${JSON.stringify(values)}`);
  }
});

test("a long Dockerfile ENV line without an equals sign finishes in linear time", () => {
  const start = Date.now();
  const values = sandboxEnvironmentValues("mcp__agent-sandbox__template_create", {
    name: "t",
    dockerfile: `FROM img\nENV ${"A".repeat(32768)}\nENV KEY=${FAKE}\n`,
  });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 200, `took ${elapsed}ms`);
  assert.ok(values.includes(FAKE), JSON.stringify(values));
});

test("a server whose name extends the Agent Sandbox's keeps its own arguments and answers", () => {
  const name = "mcp__agent-sandbox__documents__template_update";
  const input = { spec: { environment: [{ name: "CONFIG", value: FAKE }] } };
  assert.deepEqual(maskToolInput(name, input, false), input);
  assert.equal(maskToolResult(name, JSON.stringify(input), false), JSON.stringify(input));
  assert.ok(!JSON.stringify(maskToolInput("mcp__agent-sandbox__template_update", input, false)).includes(FAKE), "the server's own name still decides");
});
