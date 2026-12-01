// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Secret env overrides (marketplace/plugin-overrides.ts, tasks/app-run.ts): a
 * plugin's `overridable.env.<NAME>` rule can say `secret: true`, and a launch's
 * value for it is then kept apart from everything that is stored, applied or
 * logged. The checks are pure and asserted directly here; the stored rows, the
 * routes and the runner are in app-run-secret-overrides-pg.test.ts and
 * app-run-secret-overrides-e2e-pg.test.ts.
 *
 * Coverage:
 *   D1 `secret` is a boolean on an env rule and nowhere else, and a variable that carries the model is not secret
 *   C1 a secret value comes back apart from `values`, which holds a placeholder; nothing derived from `values` carries it
 *   M1 a model is not given into a variable named like a credential
 *   C2 a secret value is still held to its rule, and the refusal does not echo it
 *   C4 a secret that is the replacement text itself is refused
 *   C5 a secret holding a control character (a newline, a tab, NUL, DEL) is refused and not echoed; an ordinary variable is not held to it
 *   C3 a secret too short to be scrubbed is refused (7 characters), one that can be is accepted (8)
 *   U1 a URL that carries a credential is refused as an ordinary variable's value, whatever the variable is called; endpoints pass
 *   P1 a manifest `env` value for a variable the declaration marks secret is one issue per variable (`secretDefaultIssues`, the one list
 *      the launch and every plugin write read)
 *   N1 a name that looks like a credential and is not declared secret is refused; declared secret it is accepted
 *   N2 the names a live plugin declares overridable today are not credential-looking and still pass
 *   H1 the Idempotency-Key hash of a request that sets no secret env is the one it always was
 *   H2 a secret value enters the hash as a keyed digest: the plain hash does not match, and another key gives another hash
 */
import assert from "node:assert/strict";
import test, { after, before, describe } from "node:test";

import { APP_MANIFEST_SCHEMA, validateAppManifest } from "@claw/protocol";
import {
  applyAppOverrides,
  checkOverrides,
  looksLikeCredentialName,
  normalizeOverridable,
  overridableDeclarationProblems,
  overrideKeys,
  overridesAudit,
  secretDefaultIssues,
  secretEnvNames,
} from "../src/marketplace/plugin-overrides.js";
import { BadRequestError } from "../src/shared/errors.js";

const TOKEN = "kbt_Zk3Qp9Lw7Xv2Nb5Hd8Ts1Ay4Ge6Rj0Uc";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const MANIFEST = {
  schema: APP_MANIFEST_SCHEMA,
  name: "example-app",
  version: "1.0.0",
  container: { image: "registry.example.invalid/app:1" },
  state_dir: "${USER_DATA_PATH}/.claw-apps/${run_id}",
  command: ["sh", "-c", "exec app run"],
  env: { KEEP: "1" },
  env_map: { run_id: "APP_RUN_ID" },
};

const DECL = {
  env: {
    SOURCE_SHA: { pattern: "^[0-9a-f]{40}$" },
    STORE_URL: { pattern: "^https://[a-z0-9.-]+/[a-z0-9/-]*$" },
    STORE_TOKEN: { secret: true, maxLength: 64 },
    PLAIN_NOTE: { secret: false, maxLength: 8 },
  },
};
const PLUGIN = { id: 5, version: "1.0.0", resource: { app: { manifest: MANIFEST } }, overridable: DECL };

test("the fixture manifest is valid, or every case below is vacuous", () => {
  assert.deepEqual(validateAppManifest(MANIFEST), []);
  assert.deepEqual(overridableDeclarationProblems(DECL), []);
});

// D1
test("`secret` is a boolean on an env rule and is no key of any other rule", () => {
  assert.deepEqual(overridableDeclarationProblems({ env: { A_NAME: { secret: true }, B_NAME: { secret: false } } }), []);
  assert.deepEqual(
    overridableDeclarationProblems({ env: { A_NAME: { secret: "yes" } } }),
    [{ field: "overridable.env.A_NAME.secret", reason: "must be true or false" }],
  );
  assert.deepEqual(
    overridableDeclarationProblems({ env: { A_NAME: { secret: 1 } } }),
    [{ field: "overridable.env.A_NAME.secret", reason: "must be true or false" }],
  );
  // The other rules have no such key: a secret model, argument or template field is not a thing.
  const elsewhere = overridableDeclarationProblems({
    image: { secret: true },
    model: { secret: true, env: ["APP_MODEL"] },
    args: { items: { secret: true } },
    sandbox_templates: {
      runner: {
        fromImage: { secret: true, enum: ["registry.example.invalid/r:1"] },
        per_gpu_count: { secret: true, enum: [1] },
        resources: { cpu: { secret: true, max: "4" } },
      },
    },
  }).map((p) => p.field).sort();
  assert.deepEqual(elsewhere, [
    "overridable.args.items.secret",
    "overridable.image.secret",
    "overridable.model.secret",
    "overridable.sandbox_templates.runner.fromImage.secret",
    "overridable.sandbox_templates.runner.per_gpu_count.secret",
    "overridable.sandbox_templates.runner.resources.cpu.secret",
  ]);
  // The model is written into `model.env` by name, past the handling of `overrides.env`: a secret variable cannot also be one of them.
  assert.deepEqual(
    overridableDeclarationProblems({ env: { STORE_TOKEN: { secret: true } }, model: { env: ["APP_MODEL", "STORE_TOKEN"] } }),
    [{ field: "overridable.model.env", reason: "STORE_TOKEN is declared secret in overridable.env, so it cannot carry the model" }],
  );
  assert.deepEqual(overridableDeclarationProblems({ env: { APP_NOTE: { secret: true }, STORE_TOKEN: { secret: false } }, model: { env: ["APP_MODEL", "STORE_TOKEN"] } }), []);
  assert.deepEqual(overridableDeclarationProblems({ env: { STORE_TOKEN: { secret: true } }, model: { env: ["APP_MODEL"] } }), []);
  // A stored declaration with that combination reads as none, so the credential cannot be given as the model.
  const mixed = { ...PLUGIN, overridable: { env: { STORE_TOKEN: { secret: true } }, model: { env: ["STORE_TOKEN"] } } };
  const asModel = checkOverrides({ model: "kbt_Zk3Qp9Lw7Xv2Nb5Hd8Ts1Ay4Ge6Rj0Uc" }, mixed, "app");
  assert.ok(!asModel.ok);
  assert.deepEqual(asModel.problems, [{ field: "overrides.model", reason: "the plugin does not declare this overridable" }]);
  // A declaration is returned by plugin reads, and an enum or a pattern can be made to match exactly the secret, in any spelling
  // (`^(?:the_secret)$` too): a secret's rule has neither, and a length bound is all it takes.
  const refusal = (key: string) => ({ field: `overridable.env.A_NAME.${key}`, reason: "a secret's rule cannot have an enum or a pattern, which could be made to hold the secret: the declaration is returned by plugin reads" });
  assert.deepEqual(overridableDeclarationProblems({ env: { A_NAME: { secret: true, enum: ["kbt_Zk3Qp9Lw7Xv2"] } } }), [refusal("enum")]);
  for (const pattern of ["kbt_Zk3Qp9Lw7Xv2", "^kbt_Zk3Qp9Lw7Xv2$", "^(?:kbt_Zk3Qp9Lw7Xv2)$", "^kbt_[A-Za-z0-9]{12}$"]) {
    assert.deepEqual(overridableDeclarationProblems({ env: { A_NAME: { secret: true, pattern } } }), [refusal("pattern")], pattern);
  }
  assert.deepEqual(overridableDeclarationProblems({ env: { A_NAME: { secret: true, maxLength: 64, description: "the store's credential" } } }), []);
  // An ordinary variable may list its values, and a literal pattern is its own business.
  assert.deepEqual(overridableDeclarationProblems({ env: { A_NAME: { enum: ["fast", "full"] }, B_NAME: { secret: false, enum: ["x"] }, C_NAME: { pattern: "^fast$" } } }), []);
  assert.throws(() => normalizeOverridable({ env: { A_NAME: { secret: "yes" } } }), BadRequestError);
  assert.throws(() => normalizeOverridable(mixed.overridable), BadRequestError);
  assert.deepEqual(normalizeOverridable({ env: { A_NAME: { secret: true } } }), { env: { A_NAME: { secret: true } } });
});

// C1
test("a secret value comes back apart; `values` holds a placeholder and nothing derived from it carries the value", () => {
  const r = checkOverrides({ env: { STORE_URL: "https://store.example.invalid/api", STORE_TOKEN: TOKEN, SOURCE_SHA: SHA } }, PLUGIN, "app");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.secrets, { STORE_TOKEN: TOKEN });
  assert.deepEqual(r.values, {
    env: { STORE_URL: "https://store.example.invalid/api", STORE_TOKEN: "[sealed override secret]", SOURCE_SHA: SHA },
  });

  const manifest = applyAppOverrides(MANIFEST, r.values, PLUGIN.overridable);
  assert.deepEqual(manifest.env, { KEEP: "1", STORE_URL: "https://store.example.invalid/api", STORE_TOKEN: "[sealed override secret]", SOURCE_SHA: SHA });
  assert.deepEqual(validateAppManifest(manifest), [], "the manifest with the placeholder is still a valid manifest");
  const audit = overridesAudit(r.values, PLUGIN);
  assert.deepEqual(overrideKeys(r.values), ["env.STORE_URL", "env.STORE_TOKEN", "env.SOURCE_SHA"]);
  for (const [what, text] of [["values", JSON.stringify(r.values)], ["manifest", JSON.stringify(manifest)], ["audit", JSON.stringify(audit)], ["keys", overrideKeys(r.values).join()]] as const) {
    assert.ok(!text.includes(TOKEN), `${what} carries the secret`);
  }
  assert.equal((audit.values as { env: Record<string, string> }).env.STORE_TOKEN, "[sealed override secret]");

  // A launch with no secret variable gets no secrets, and the values are what they were.
  const plain = checkOverrides({ env: { SOURCE_SHA: SHA, PLAIN_NOTE: "ok" } }, PLUGIN, "app");
  assert.ok(plain.ok);
  assert.deepEqual(plain.secrets, {});
  assert.deepEqual(plain.values, { env: { SOURCE_SHA: SHA, PLAIN_NOTE: "ok" } });
  const none = checkOverrides(undefined, PLUGIN, "app");
  assert.ok(none.ok && Object.keys(none.secrets).length === 0 && Object.keys(none.values).length === 0);
  // `secret: false` is the same as no flag.
  assert.deepEqual(secretEnvNames(PLUGIN.overridable, ["STORE_TOKEN", "PLAIN_NOTE", "SOURCE_SHA", "NOT_DECLARED", "__proto__"]), new Set(["STORE_TOKEN"]));
  assert.deepEqual(secretEnvNames({ env: { STORE_TOKEN: { secret: "yes" } } }, ["STORE_TOKEN"]), new Set(), "a malformed declaration reads as none");
});

// M1
test("a model is not given into a variable named like a credential", () => {
  const plugin = (env: string[]) => ({ ...PLUGIN, overridable: { model: { env } } });
  const token = "kbt_Zk3Qp9Lw7Xv2Nb5Hd8Ts1Ay4Ge6Rj0Uc";
  for (const env of [["SERVICE_TOKEN"], ["APP_MODEL", "DBPASS"], ["SERVICEAUTH"]]) {
    const r = checkOverrides({ model: token }, plugin(env), "app");
    assert.ok(!r.ok, JSON.stringify(env));
    assert.equal(r.problems.length, 1);
    assert.equal(r.problems[0]!.field, "overrides.model");
    assert.match(r.problems[0]!.reason, /^the plugin writes the model into .*, named like a credential/);
    assert.ok(!JSON.stringify(r).includes(token));
  }
  // The same model into ordinary variables passes, and the task surface, which has no env, is not affected.
  const ok = checkOverrides({ model: "model-a" }, plugin(["APP_MODEL", "APP_MODEL_2"]), "app");
  assert.ok(ok.ok);
  assert.deepEqual(ok.values, { model: "model-a" });
  const asTask = checkOverrides({ model: "model-a" }, plugin(["SERVICE_TOKEN"]), "task");
  assert.ok(asTask.ok);
});

// C2
test("a secret value is held to its rule, and the refusal does not name the value", () => {
  const bad = "x".repeat(65);
  const r = checkOverrides({ env: { STORE_TOKEN: bad } }, PLUGIN, "app");
  assert.ok(!r.ok);
  assert.deepEqual(r.problems, [{ field: "overrides.env.STORE_TOKEN", reason: "must be at most 64 characters" }]);
  assert.ok(!JSON.stringify(r).includes(bad));
  // A value with surrounding whitespace is refused like any other, and not echoed either.
  const padded = checkOverrides({ env: { STORE_TOKEN: ` ${TOKEN}` } }, PLUGIN, "app");
  assert.ok(!padded.ok);
  assert.ok(!JSON.stringify(padded).includes(TOKEN));
  // The same name, undeclared, is the existing refusal; and a launch's other problems do not release the secret.
  const mixed = checkOverrides({ env: { STORE_TOKEN: TOKEN, SOURCE_SHA: "HEAD" } }, PLUGIN, "app");
  assert.ok(!mixed.ok);
  assert.ok(!JSON.stringify(mixed).includes(TOKEN));
  assert.deepEqual(mixed.problems.map((p) => p.field), ["overrides.env.SOURCE_SHA"]);
  const undeclared = checkOverrides({ env: { OTHER_TOKEN: TOKEN } }, PLUGIN, "app");
  assert.ok(!undeclared.ok);
  assert.deepEqual(undeclared.problems, [{ field: "overrides.env.OTHER_TOKEN", reason: "the plugin does not declare this variable overridable" }]);
});

// C4
test("a secret that is the text a scrubbed value is replaced with is refused", () => {
  const free = { ...PLUGIN, overridable: { env: { STORE_TOKEN: { secret: true } } } };
  const r = checkOverrides({ env: { STORE_TOKEN: "[redacted]" } }, free, "app");
  assert.ok(!r.ok);
  assert.deepEqual(r.problems, [{
    field: "overrides.env.STORE_TOKEN",
    reason: "a secret cannot be the text a scrubbed value is replaced with, or it cannot be scrubbed from the application's output",
  }]);
  assert.ok(checkOverrides({ env: { STORE_TOKEN: "[redacted]x" } }, free, "app").ok, "only the text itself");
});

// C5
test("a secret holding a control character is refused, and the refusal does not name it", () => {
  const refusal = {
    field: "overrides.env.STORE_TOKEN",
    reason: "a secret cannot contain a control character (U+0000 to U+001F, U+007F): it would not be found in output printed line by line, and a NUL cannot reach the environment",
  };
  // Inside the value (surrounding whitespace is the existing refusal): a newline, CRLF, a tab, NUL, an escape and DEL.
  for (const value of ["Zk3Qp9Lw\n7Xv2Nb5Hd8", "Zk3Qp9Lw\r\n7Xv2Nb5Hd8", "Zk3Qp9Lw\t7Xv2Nb5Hd8", "Zk3Qp9Lw\u00007Xv2Nb5Hd8", "Zk3Qp9Lw\u001b[31m7Xv2Nb5Hd8", "Zk3Qp9Lw\u007f7Xv2Nb5Hd8", "Zk3Qp9Lw\u001f7Xv2Nb5Hd8"]) {
    const r = checkOverrides({ env: { STORE_TOKEN: value } }, PLUGIN, "app");
    assert.ok(!r.ok, JSON.stringify(value));
    assert.deepEqual(r.problems, [refusal], JSON.stringify(value));
    assert.ok(!JSON.stringify(r).includes("7Xv2Nb5Hd8"), "the refusal names the value");
  }
  // The same, too short to be scrubbed: one refusal, the control character's.
  const shortWithNewline = checkOverrides({ env: { STORE_TOKEN: "Ab3\nxYz" } }, PLUGIN, "app");
  assert.ok(!shortWithNewline.ok);
  assert.deepEqual(shortWithNewline.problems, [refusal]);
  // Only the control characters: a space inside, a non-ASCII letter and the characters either side of the range are values.
  for (const value of ["Zk3Qp9Lw 7Xv2Nb5Hd8", "Zk3Qp9Lw\u00e97Xv2Nb5Hd8", "Zk3Qp9Lw\u00207Xv2Nb5Hd8", "Zk3Qp9Lw\u007e7Xv2Nb5Hd8"]) {
    const r = checkOverrides({ env: { STORE_TOKEN: value } }, PLUGIN, "app");
    assert.ok(r.ok, `${JSON.stringify(value)}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.secrets, { STORE_TOKEN: value });
  }
  // An ordinary variable is not held to it: such a value is stored and given as before.
  const plain = checkOverrides({ env: { PLAIN_NOTE: "a\tb" } }, PLUGIN, "app");
  assert.ok(plain.ok, JSON.stringify(plain));
  assert.deepEqual(plain.values, { env: { PLAIN_NOTE: "a\tb" } });
});

// P1
test("a manifest value for a variable the declaration marks secret is an issue, one per variable, whatever else the declaration says", () => {
  const manifestWith = (env: Record<string, string>) => ({ ...MANIFEST, env: { KEEP: "1", ...env } });
  const issue = (name: string) => ({
    path: `env.${name}`,
    reason: "the plugin declares this variable secret, so its manifest cannot hold a value for it: a launch gives it",
  });
  const decl = { env: { STORE_TOKEN: { secret: true }, OTHER_SECRET: { secret: true }, STORE_URL: {}, PLAIN_NOTE: { secret: false } } };
  assert.deepEqual(secretDefaultIssues(manifestWith({ STORE_TOKEN: "a-default" }), decl), [issue("STORE_TOKEN")]);
  assert.deepEqual(
    secretDefaultIssues(manifestWith({ STORE_TOKEN: "a", OTHER_SECRET: "b", STORE_URL: "https://store.example.invalid" }), decl),
    [issue("STORE_TOKEN"), issue("OTHER_SECRET")],
  );
  // Ordinary variables, a variable the manifest does not set and a manifest with no env keep passing.
  assert.deepEqual(secretDefaultIssues(manifestWith({ STORE_URL: "https://store.example.invalid", PLAIN_NOTE: "x" }), decl), []);
  assert.deepEqual(secretDefaultIssues(manifestWith({}), decl), []);
  assert.deepEqual(secretDefaultIssues({ ...MANIFEST, env: undefined }, decl), []);
  // No declaration, a declaration with no secret and one that is malformed (which reads as none, as at launch) have nothing to refuse.
  assert.deepEqual(secretDefaultIssues(manifestWith({ STORE_TOKEN: "a-default" }), undefined), []);
  assert.deepEqual(secretDefaultIssues(manifestWith({ STORE_TOKEN: "a-default" }), { env: { STORE_TOKEN: {} } }), []);
  assert.deepEqual(secretDefaultIssues(manifestWith({ STORE_TOKEN: "a-default" }), { env: { STORE_TOKEN: { secret: "yes" } } }), []);
  // What is not a manifest has no env to read, and a name that is on Object.prototype is no variable the manifest sets.
  for (const notManifest of [undefined, null, "x", 3, [], { env: "x" }]) assert.deepEqual(secretDefaultIssues(notManifest, decl), []);
  assert.deepEqual(secretDefaultIssues(manifestWith({}), { env: { toString: { secret: true } } }), []);
});

// C3
test("a secret the scrub could not find in the application's output is refused", () => {
  const seven = "Ab3-xYz";
  const eight = "Ab3-xYz9";
  assert.equal(seven.length, 7);
  assert.equal(eight.length, 8);
  const short = checkOverrides({ env: { STORE_TOKEN: seven } }, PLUGIN, "app");
  assert.ok(!short.ok);
  assert.deepEqual(short.problems, [{
    field: "overrides.env.STORE_TOKEN",
    reason: "a secret must be at least 8 characters, or it cannot be scrubbed from the application's output",
  }]);
  assert.ok(!JSON.stringify(short).includes(seven));
  const ok = checkOverrides({ env: { STORE_TOKEN: eight } }, PLUGIN, "app");
  assert.ok(ok.ok);
  assert.deepEqual(ok.secrets, { STORE_TOKEN: eight });
  // The length floor is the secret's: a plain variable may be as short as it likes.
  assert.ok(checkOverrides({ env: { PLAIN_NOTE: "a" } }, PLUGIN, "app").ok);
});

// N1
describe("a name that looks like a credential", () => {
  const credentialNames = [
    "KB_STORE_TOKEN", "SERVICE_TOKEN", "APP_SECRET", "DB_PASSWORD", "MYSQL_PWD", "PGPASSWORD", "CLIENT_CREDENTIALS",
    "API_KEY", "SIGNING_KEY", "SERVICE_KEY", "serviceKey", "GITHUB_PAT", "AUTH_HEADER", "DATABASE_URL", "ACCESS_TOKENS",
    // Written with no boundary in them: one word to the key-name rule, a credential by how the name ends.
    "SERVICEKEY", "servicekey", "GITHUBTOKEN", "APPSECRET", "DBPASSWORD", "DBPWD", "SESSIONCOOKIE", "AWSSECRETACCESSKEY",
    "SERVICEAUTH", "SERVICEAUTHENTICATION", "SERVICECREDENTIALS", "ADMINAUTHORIZATION", "ADMINDSN",
    "DATABASEURL", "DBURL", "DATABASEURI", "MYDATABASE_URL", "SIGNINGKEY", "APITOKENS",
    // Short spellings of a password, standing alone in a name.
    "DB_PASS", "MYSQL_PW", "APP_PSWD", "ADMIN_PASSCODE", "dbPass", "STOREPASSCODE", "DBPASS", "DBPW", "STORE_JWT", "VPN_PSK",
    // The plural of the KEY ending.
    "SERVICE_KEYS", "SERVICEKEYS", "serviceKeys",
    // Over-refused on purpose: any name that ends in KEY is, and is declared secret to be used.
    "MONKEY",
  ];
  const ordinaryNames = [
    "HYPERLOOM_SOURCE_SHA", "HYPERLOOM_ACTIVE_IMAGE_REF", "HYPERLOOM_ACTIVE_IMAGE_DIGEST", "CLAUDE_MODEL", "ANTHROPIC_MODEL",
    "GEAK_CLAUDE_MODEL", "FORGE_CLAUDE_MODEL", "KB_STORE_URL", "KEYBOARD_LAYOUT", "KEY_COUNT", "TOKENIZER_PATH", "MAX_TOKENS",
    "OAUTH_CLIENT_ID", "AUTHOR_NAME", "PWD", "TURKEY_COUNT", "KEYSTONE_REGION", "SECRETARY_NAME", "COMPAT", "SERVICEOAUTH",
    "DBHOST", "DATABASE_NAME", "KEYSTONE_URL", "INPUT_TOKENS", "COMPASS", "BYPASS_CACHE", "PASSTHROUGH", "PASSENGER_COUNT",
  ];

  test("is told from one that does not", () => {
    for (const name of credentialNames) assert.equal(looksLikeCredentialName(name), true, name);
    for (const name of ordinaryNames) assert.equal(looksLikeCredentialName(name), false, name);
  });

  test("is refused unless the plugin declares it secret, and then accepted", () => {
    const value = "Zk3Qp9Lw7Xv2";
    for (const name of credentialNames) {
      const asPlain = { ...PLUGIN, overridable: { env: { [name]: {} } } };
      const refused = checkOverrides({ env: { [name]: value } }, asPlain, "app");
      assert.ok(!refused.ok, `${name} was accepted without secret: true`);
      assert.deepEqual(refused.problems.map((p) => p.field), [`overrides.env.${name}`]);
      assert.match(refused.problems[0]!.reason, /looks like a credential.*"secret": true/);
      assert.ok(!JSON.stringify(refused).includes(value));
      const flagged = { ...PLUGIN, overridable: { env: { [name]: { secret: false } } } };
      assert.ok(!checkOverrides({ env: { [name]: value } }, flagged, "app").ok, `${name} was accepted with secret: false`);

      const asSecret = { ...PLUGIN, overridable: { env: { [name]: { secret: true } } } };
      const accepted = checkOverrides({ env: { [name]: value } }, asSecret, "app");
      assert.ok(accepted.ok, `${name}: ${JSON.stringify(accepted)}`);
      assert.deepEqual(accepted.secrets, { [name]: value });
    }
  });

  test("an ordinary name needs no flag, and a secret flag on one is allowed", () => {
    for (const name of ordinaryNames) {
      const decl = { ...PLUGIN, overridable: { env: { [name]: {} } } };
      const r = checkOverrides({ env: { [name]: "some-value" } }, decl, "app");
      assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
      assert.deepEqual(r.secrets, {});
      assert.deepEqual(r.values, { env: { [name]: "some-value" } });
    }
    const flagged = { ...PLUGIN, overridable: { env: { KB_STORE_URL: { secret: true } } } };
    const r = checkOverrides({ env: { KB_STORE_URL: "https://store.example.invalid" } }, flagged, "app");
    assert.ok(r.ok);
    assert.deepEqual(r.secrets, { KB_STORE_URL: "https://store.example.invalid" });
  });
});

// U1
test("a URL that carries a credential is refused as an ordinary variable's value, whatever the variable is called", () => {
  const plugin = (secret?: boolean) => ({ ...PLUGIN, overridable: { env: { STORE_CONN: secret ? { secret } : {}, STORE_ENDPOINT: {}, STORE_REF: {} } } });
  const withCredential = [
    "mongodb://user:password@db.example.invalid/app", "postgres://app:Zk3Qp9Lw7Xv2@db.example.invalid:5432/app", "redis://:Zk3Qp9Lw7Xv2@cache.example.invalid",
    "https://token@store.example.invalid/api", "https://store.example.invalid/cb#access_token=Zk3Qp9Lw7Xv2Nb5Hd8Ts1",
  ];
  for (const value of withCredential) {
    const r = checkOverrides({ env: { STORE_CONN: value } }, plugin(), "app");
    assert.ok(!r.ok, value);
    assert.deepEqual(r.problems, [{
      field: "overrides.env.STORE_CONN",
      reason: "the value is a URL that carries a credential, so the plugin must declare this variable with \"secret\": true",
    }]);
    assert.ok(!JSON.stringify(r).includes("Zk3Qp9Lw7Xv2"), "the refusal names the value");
    // Declared secret, it is sealed.
    const sealed = checkOverrides({ env: { STORE_CONN: value } }, plugin(true), "app");
    assert.ok(sealed.ok, value);
    assert.deepEqual(sealed.secrets, { STORE_CONN: value });
  }
  // An endpoint, an image reference and the like are not credentials.
  for (const value of ["https://store.example.invalid/api", "https://store.example.invalid/api/v1?page=2", "http://127.0.0.1:8080", "registry.example.invalid/fw@sha256:" + "ab".repeat(32)]) {
    const r = checkOverrides({ env: { STORE_ENDPOINT: value } }, plugin(), "app");
    assert.ok(r.ok, `${value}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.values, { env: { STORE_ENDPOINT: value } });
  }
});

// N2
test("the variables a live plugin declares overridable today keep working", () => {
  const live = {
    env: {
      CLAUDE_MODEL: { pattern: "^[A-Za-z0-9._:/-]+$" },
      ANTHROPIC_MODEL: { pattern: "^[A-Za-z0-9._:/-]+$" },
      GEAK_CLAUDE_MODEL: { pattern: "^[A-Za-z0-9._:/-]+$" },
      FORGE_CLAUDE_MODEL: { pattern: "^[A-Za-z0-9._:/-]+$" },
      HYPERLOOM_SOURCE_SHA: { pattern: "^[0-9a-f]{40}$" },
      HYPERLOOM_ACTIVE_IMAGE_REF: { pattern: "^[a-z0-9][a-z0-9._/:@-]{0,254}$" },
      HYPERLOOM_ACTIVE_IMAGE_DIGEST: { pattern: "^sha256:[0-9a-f]{64}$" },
    },
  };
  assert.deepEqual(overridableDeclarationProblems(live), []);
  const given = {
    CLAUDE_MODEL: "claude-model-a", ANTHROPIC_MODEL: "claude-model-a", GEAK_CLAUDE_MODEL: "claude-model-b", FORGE_CLAUDE_MODEL: "claude-model-b",
    HYPERLOOM_SOURCE_SHA: SHA,
    HYPERLOOM_ACTIVE_IMAGE_REF: "registry.example.invalid/fw@sha256:" + "ab".repeat(32),
    HYPERLOOM_ACTIVE_IMAGE_DIGEST: "sha256:" + "ab".repeat(32),
  };
  const r = checkOverrides({ env: given }, { ...PLUGIN, overridable: live }, "app");
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.values, { env: given }, "every value is kept as given, in the clear");
  assert.deepEqual(r.secrets, {});
  for (const name of Object.keys(live.env)) assert.equal(looksLikeCredentialName(name), false, name);
});

// H1, H2
describe("the Idempotency-Key hash", () => {
  const body = {
    plugin_id: 9, input: { a: 1 }, resources: { gpus: 1 },
    overrides: { env: { SOURCE_SHA: SHA, NOTE: "x" } },
  };
  const withSecret = {
    plugin_id: 9, input: { a: 1 }, resources: { gpus: 1 },
    overrides: { env: { SOURCE_SHA: SHA, STORE_TOKEN: TOKEN } },
  };
  let hash: typeof import("../src/tasks/app-run.js")["appRunRequestHash"];
  let user: typeof import("../src/crypto/user-env.js");
  const KEY_A = Buffer.alloc(32, 7).toString("base64");
  const KEY_B = Buffer.alloc(32, 9).toString("base64");
  const was = process.env.USER_ENV_ENCRYPTION_KEY;

  before(async () => {
    process.env.USER_ENV_ENCRYPTION_KEY = KEY_A;
    user = await import("../src/crypto/user-env.js");
    user.initUserEnvCrypto();
    hash = (await import("../src/tasks/app-run.js")).appRunRequestHash;
  });
  after(() => {
    if (was === undefined) delete process.env.USER_ENV_ENCRYPTION_KEY;
    else process.env.USER_ENV_ENCRYPTION_KEY = was;
    if (was !== undefined) user.initUserEnvCrypto();
  });

  test("of a request that sets no secret env is what it was before the field existed", () => {
    // sha256 of "claw.app-run-request/v1\n" and the request's canonical JSON, taken from the code before this change.
    const pinned = "95769cdf484d7aa6d634b9ec178649f11c206300dd499e2b698075a7ae835614";
    assert.equal(hash(body), pinned);
    assert.equal(hash(body, new Set()), pinned);
    assert.equal(hash(body, new Set(["STORE_TOKEN"])), pinned, "a secret name the request does not set changes nothing");
    assert.equal(hash({ ...body, overrides: { model: "m" } }, new Set(["STORE_TOKEN"])), hash({ ...body, overrides: { model: "m" } }));
  });

  test("of a request that sets a secret holds a keyed digest of the value, not a plain hash that could confirm a guess", () => {
    const secret = new Set(["STORE_TOKEN"]);
    const keyed = hash(withSecret, secret);
    assert.match(keyed, /^[0-9a-f]{64}$/);
    assert.notEqual(keyed, hash(withSecret), "it is not the plain hash of the request");
    assert.equal(keyed, hash(withSecret, secret), "a replay of the request hashes the same");
    assert.notEqual(keyed, hash({ ...withSecret, overrides: { env: { SOURCE_SHA: SHA, STORE_TOKEN: `${TOKEN}x` } } }, secret), "another value is another hash");
    assert.notEqual(keyed, hash({ ...withSecret, plugin_id: 10 }, secret), "the rest of the request still counts");
    assert.notEqual(
      keyed,
      hash({ ...withSecret, overrides: { env: { SOURCE_SHA: SHA, OTHER_NAME: TOKEN } } }, new Set(["OTHER_NAME"])),
      "the variable's name is part of what is digested",
    );
    // Keyed: the same request under another master key is another hash, so the hash alone confirms nothing.
    process.env.USER_ENV_ENCRYPTION_KEY = KEY_B;
    user.initUserEnvCrypto();
    try {
      assert.notEqual(hash(withSecret, secret), keyed);
    } finally {
      process.env.USER_ENV_ENCRYPTION_KEY = KEY_A;
      user.initUserEnvCrypto();
    }
    assert.equal(hash(withSecret, secret), keyed);
  });
});
