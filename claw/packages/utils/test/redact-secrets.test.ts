// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// redactSecrets + scanForSecretLeak smoke tests against the canonical secret
// patterns the codebase enforces against.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  redactSecrets, safePreview, scanForSecretLeak, looksLikeCredentialValue,
} from "../src/security/redact-secrets.js";

test("redact CLAW_INTERNAL_TOKEN literal", () => {
  const text = "before CLAW_INTERNAL_TOKEN=abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789 after";
  const r = redactSecrets(text);
  assert.ok(r.hits >= 1, "must redact at least one hit");
  assert.equal(r.text.includes("abcdef0123456789"), false, "raw hex must not survive");
});

test("redact Authorization Bearer", () => {
  const text = `Authorization: Bearer sk-wwgPBEXkGzHHqFi649yfew\nrest of body`;
  const r = redactSecrets(text);
  assert.equal(r.text.includes("sk-wwgPBEXkGzHHqFi649yfew"), false);
  assert.match(r.text, /Bearer\s+<redacted>/);
});

test("redact x-api-key header literal", () => {
  const text = `x-api-key: ak-EXAMPLE-not-a-real-key_00000000000000000000`;
  const r = redactSecrets(text);
  assert.equal(r.text.includes("ak-EXAMPLE-not-a-real-key_00000000000000000000"), false);
  assert.ok(r.hits >= 1);
});

test("redact 64-char hex token bare", () => {
  const tok = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
  const text = `something ${tok} else`;
  const r = redactSecrets(text);
  assert.equal(r.text.includes(tok), false);
});

test("redact extra explicit secret", () => {
  const tok = "abracadabra_my_internal_token_value_64_chars_long_AAAAAAAAAAAAAA";
  const text = `value=${tok}`;
  const r = redactSecrets(text, [tok]);
  assert.equal(r.text.includes(tok), false);
  assert.match(r.text, /<redacted>/);
});

test("scanForSecretLeak detects Bearer without mutating", () => {
  const text = "x-api-key: sk-1234567890abcdefghij something";
  const hit = scanForSecretLeak(text);
  assert.ok(hit, "expected hit");
  assert.equal(hit!.category, "x_api_key");
});

test("scanForSecretLeak detects explicit secret", () => {
  const text = "logger.info: token leaked here: my-secret-12345-very-long-value";
  const hit = scanForSecretLeak(text, ["my-secret-12345-very-long-value"]);
  assert.ok(hit, "explicit-secret hit");
  assert.equal(hit!.category, "explicit_secret");
});

test("clean text returns no hit", () => {
  const text = "everything is fine here, no secrets at all";
  const r = redactSecrets(text);
  assert.equal(r.hits, 0);
  assert.equal(r.text, text);
  assert.equal(scanForSecretLeak(text), null);
});

// safePreview: redaction must happen before truncation.

test("safePreview truncates to the requested length", () => {
  const out = safePreview("x".repeat(100), 10);
  assert.equal(out, `${"x".repeat(10)}…`);
});

test("safePreview leaves short clean text untouched", () => {
  assert.equal(safePreview("hello world", 500), "hello world");
});

test("safePreview redacts a secret that straddles the cut", () => {
  // The Bearer token starts before the 40-char cut and continues past it.
  // Truncating first would slice it mid-token, leaving a fragment that no
  // longer matches the catalogue and so survives into the log.
  const text = `${"a".repeat(20)} Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz012345 trailing`;
  const out = safePreview(text, 40);
  assert.equal(out.includes("sk-abcdefghij"), false, "no fragment of the token may survive");
  assert.ok(out.includes("<redacted>"), "the token must be replaced, not merely cut off");
});

test("safePreview redacts beyond the truncation point without leaking it", () => {
  const text = `head ${"b".repeat(600)} Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz012345`;
  const out = safePreview(text, 50);
  assert.equal(out.includes("sk-abcdef"), false);
  assert.ok(out.length <= 51, "output stays bounded");
});

test("safePreview handles empty input", () => {
  assert.equal(safePreview("", 100), "");
});

// ── Token boundaries ────────────────────────────────────────────────────────
//
// These patterns run over payloads that are replayed to the model, so an
// over-broad match does not mask a secret, it destroys conversation content.
// A prefix that appears mid-identifier must not start a match.

test("a vendor prefix inside a larger word is not a token", () => {
  for (const prose of [
    "task-management-system", "risk-assessment-framework", "disk-usage-monitoring-tool",
    `myhf_${"a".repeat(24)}`, `aghp_${"a".repeat(36)}`, "whisk-abcdefghijklmnopqrst",
  ]) {
    const r = redactSecrets(prose);
    assert.equal(r.text, prose, `${JSON.stringify(prose)} must survive byte-identical`);
    assert.equal(r.hits, 0);
  }
});

test("a real token at a boundary is still redacted", () => {
  for (const secret of [
    `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz".repeat(4)}`, `ghp_${"a".repeat(36)}`,
    `hf_${"b".repeat(24)}`, "AKIAIOSFODNN7EXAMPLE", `glpat-${"c".repeat(20)}`,
  ]) {
    for (const text of [secret, `key=${secret}`, `(${secret})`, `run ${secret} now`]) {
      const r = redactSecrets(text);
      assert.equal(r.text.includes(secret), false, `${JSON.stringify(text)} must be redacted`);
    }
  }
});

test("a password-only URI is redacted", () => {
  // redis:// and amqp:// URIs routinely carry no username at all. Requiring
  // one left the password in the clear in exactly the deployments that use it.
  for (const uri of [
    "redis://:s3cr3tpassword@cache.internal:6379/0",
    "amqp://:hunter2@broker:5672",
    "mongodb://user:pw123456@db.internal:27017/app",
  ]) {
    const r = redactSecrets(uri);
    assert.equal(r.text.includes("s3cr3tpassword"), false);
    assert.equal(r.text.includes("hunter2"), false);
    assert.equal(r.text.includes("pw123456"), false);
    assert.ok(r.text.includes("@"), "the host half must survive for the URI to stay diagnosable");
  }
  const plain = "redis://cache.internal:6379/0";
  assert.equal(redactSecrets(plain).text, plain, "a URI with no credentials is untouched");
});

// ── Leak scanning tracks the redactor ───────────────────────────────────────

test("scanForSecretLeak covers the shapes the redactor redacts", () => {
  for (const [text, category] of [
    [`token=ghp_${"a".repeat(36)}`, "vendor_token"],
    ["dsn=redis://:s3cr3tpassword@cache:6379", "url_credentials"],
  ] as const) {
    const hit = scanForSecretLeak(text);
    assert.ok(hit, `expected a hit for ${JSON.stringify(text)}`);
    assert.equal(hit!.category, category);
  }
  assert.equal(scanForSecretLeak("task-management-system is fine"), null);
});

// ── Credential-shaped values under unremarkable names ───────────────────────

test("looksLikeCredentialValue catches a symbol-bearing credential", () => {
  for (const secret of ["P@ssw0rd", "Xk9$mzPl2", "Tr0ub4dor&3x", "n7%Qw2Lz!pE"]) {
    assert.ok(looksLikeCredentialValue(secret), `${JSON.stringify(secret)} reads as a credential`);
  }
  // Six distinct characters is the entropy floor, and a repeating pattern
  // fails it however many symbols it carries. Not a gap: a value with no
  // shape is the name-based pass's job, and that pass does not have to guess.
  assert.equal(looksLikeCredentialValue("aB3!aB3!aB3!"), false, "four distinct characters is a pattern");
});

test("flag syntax and product names are not credentials", () => {
  // The premise "has a symbol and mixes case" is not enough on its own. Real
  // build config is written exactly that way, and so are product names. Each
  // of these was accepted by the previous rule; under a credential-sounding
  // var name that means the string is cut out of every transcript it appears
  // in, which for `GitHub` or `macOS` is most of them.
  for (const ordinary of [
    "-DFoo=Bar1", "-DCMAKE_BUILD_TYPE=Release", "--enable-Feature1", "+RTS -N4x",
    "#Aa12Bb34", "GitHub", "OpenAI", "iPhone", "macOS", "getUserById2",
    "TZ=America/New_York", "key=Value1", "Model-V2.1", "some.Host1.internal",
  ]) {
    assert.equal(
      looksLikeCredentialValue(ordinary), false,
      `${JSON.stringify(ordinary)} is ordinary configuration or prose`,
    );
  }
});

test("looksLikeCredentialValue leaves paths, versions and prose alone", () => {
  // The failure this whole predicate is bounded by: a MODEL_PATH was collected
  // as a secret and blind-substituted out of the transcripts it appeared in.
  // Anything with a slash or a space is a path or a sentence; anything with an
  // `=` is a flag or an assignment; and a value carrying only the punctuation
  // ordinary config uses (`-`, `.`, `_`) is not distinctive enough to hunt.
  for (const ordinary of [
    "/models/Qwen3-8B", "Qwen3-8B", "v1.2.3", "https://api.internal/v1",
    "sed -n '140,340p'", "backends/vllm_runner.py", "Staging", "abcdef123456",
    "P@w", "a".repeat(200),
  ]) {
    assert.equal(
      looksLikeCredentialValue(ordinary), false,
      `${JSON.stringify(ordinary)} must not be hunted by shape`,
    );
  }
});

test("a redacted vendor token leaves not one character of itself behind", () => {
  // Stronger than "the substring is gone": a partial match mangles the text
  // AND publishes the tail. The Anthropic shape below redacted to
  // `<redacted>-BBBBBBAA` when the key-length run was the thing consumed
  // rather than merely asserted, so the last eight characters went out in the
  // clear. Checking character-by-character is what catches that class.
  const secrets = [
    `sk-ant-api03-${"A".repeat(93)}-${"B".repeat(6)}AA`,
    `sk-ant-api03-${"Ab9_-".repeat(20)}xY7`,
    `sk-proj-${"a".repeat(48)}`,
    `sk-svcacct-${"Bq7_-".repeat(8)}Zt4`,
    `sk_live_${"c7D9".repeat(8)}`,
    `sk-${"a1B2".repeat(12)}`,
    `github_pat_11ABCDEFG0${"x".repeat(30)}_${"y".repeat(20)}`,
    `glpat-${"a".repeat(10)}-${"B9_".repeat(6)}`,
    `xoxb-1234567890-0987654321-${"AbCdEf".repeat(4)}`,
    `ghp_${"z".repeat(36)}`,
    `hf_${"m".repeat(34)}`,
    "AKIAIOSFODNN7EXAMPLE",
  ];
  for (const secret of secrets) {
    for (const text of [secret, `KEY=${secret}`, `use ${secret} here`]) {
      const out = redactSecrets(text).text;
      const leftover = out.replace(/<redacted>/g, "");
      // Every character of the secret that is not also part of the surrounding
      // text must be gone. Checked as runs of 4+ so an incidental single
      // character shared with "KEY=" or "use" is not a false alarm.
      for (let i = 0; i + 4 <= secret.length; i++) {
        const run = secret.slice(i, i + 4);
        assert.equal(
          leftover.includes(run), false,
          `${JSON.stringify(run)} (offset ${i}) survived in ${JSON.stringify(out)}`,
        );
      }
    }
  }
});

test("an ordinary identifier beginning sk- is not a token", () => {
  // Two generic rules failed here before the pattern was pinned to documented
  // vendor prefixes, and each was defeated by a plausible identifier rather
  // than by a contrived one:
  //
  //   "a 16+ unbroken run"                  sk-internationalization-settings
  //   "32+ chars with a digit and a capital" sk-HTTP2-client-configuration-...
  //
  // Both are here permanently. A rule that redacts either of them is wrong
  // however well it scores on real keys, because what it does to these is not
  // masking -- it deletes them from a transcript that gets replayed.
  for (const prose of [
    "sk-internationalization-settings",
    "sk-HTTP2-client-configuration-for-Production",
    "sk-learn-is-a-typo", "sk-load-the-data", "ask-me-anything-now",
    "sk-electroencephalography-pipeline", "sk-Batch2-Retry-Handler-Configuration",
    // A dash-delimited sk-live-/sk-test- was a guess at a format no vendor
    // publishes. Stripe's real keys are sk_live_/sk_test_ with an unbroken
    // base62 body, so the dash forms match nothing and these read as what
    // they are.
    "sk-test-user-authentication-configuration",
    "sk-live-payment-processing-configuration",
    "sk-live-deployment-orchestration-service",
  ]) {
    const r = redactSecrets(prose);
    assert.equal(r.text, prose, `${JSON.stringify(prose)} is an identifier, not a key`);
    assert.equal(r.hits, 0);
  }
});

test("the documented sk- prefixes are matched at their documented lengths", () => {
  // The other side of the same trade: pinning to prefixes must not lose the
  // real formats. One case per vendor spelling the pattern claims to know.
  for (const key of [
    `sk-ant-api03-${"Xy9_-".repeat(20)}Qq2`,
    `sk-ant-${"z".repeat(48)}`,
    `sk-proj-${"Ab3_".repeat(14)}`,
    `sk-svcacct-${"Cd4-".repeat(10)}`,
    `sk_live_${"A1b2C3d4".repeat(4)}`,
    `sk_test_${"z9Y8".repeat(8)}`,
    `rk_live_${"Q7w8E9r0".repeat(3)}`,
    `sk-${"g7H8".repeat(10)}`,
  ]) {
    assert.equal(redactSecrets(key).text, "<redacted>", `${key.slice(0, 24)}... must be redacted`);
  }
});

test("an email or a glob is not a credential whatever variable holds it", () => {
  // These are built from exactly the characters a password is built from, so
  // no charset or character-class rule separates them. Structure does: a
  // domain-shaped tail, or symbol-delimited pieces that are all plain words.
  for (const ordinary of [
    "User1@example.com", "First.Last2@sub.example.co.uk", "Ops1@mail-relay.example",
    "Foo1.*Bar2", "Abc1+Def2", "Alpha1~Beta2", "Report2.Summary3",
  ]) {
    assert.equal(
      looksLikeCredentialValue(ordinary), false,
      `${JSON.stringify(ordinary)} is an address or a pattern`,
    );
  }
  // And the credentials that share their surface shape are still caught: the
  // digits fall inside the segments rather than after them.
  for (const secret of ["P@ssw0rd", "Xk9$mzPl2vQ", "Tr0ub4dor&3x", "n7%Qw2Lz!pE"]) {
    assert.ok(looksLikeCredentialValue(secret), `${JSON.stringify(secret)} is a credential`);
  }
});

test("a toolchain or version string is not a credential", () => {
  // TOOLCHAIN=x86_64+AVX2 is ordinary config, and redacting it takes the
  // architecture out of every command in the transcript that mentions it.
  // What these have that a password does not is a real word or acronym in
  // among the version numbers.
  for (const build of [
    "x86_64+AVX2", "Python3.12+NumPy2", "Node18.20+OpenSSL3",
    "gcc11+CUDA12", "llvm15+MLIR2", "rocm6.2+HIP6",
    // A version may carry a release tag, and these are real build strings:
    // rc1 is a release candidate, and the bare t is the free-threaded 3.13
    // build. Read loosely as PEP 440 rather than parsed.
    "Python3.12rc1+NumPy2", "Python3.13t+NumPy2",
    "Django4.2post1+Celery5", "Ruby3.4dev0+Rails8",
    // PEP 440 normalises the tag's case, so all of these get typed by hand
    // and all of them mean the same release.
    "Python3.12RC1+NumPy2", "Python3.13T+NumPy2", "Django4.2POST1+Celery5",
    // SemVer spells the same prerelease with the tag as its own segment,
    // which is neither long enough to be a word nor carrying the digits that
    // would make it a version on its own.
    "Node20.0.0-rc.1+OpenSSL3", "Node20.0.0-alpha.2+ICU74",
    "Rust1.80.0-beta.1+LLVM18",
  ]) {
    assert.equal(
      looksLikeCredentialValue(build), false,
      `${JSON.stringify(build)} is a toolchain, not a key`,
    );
  }
  // And a value made only of the filler, with no word anywhere in it, is not
  // a version string however much punctuation it borrows from one.
  for (const secret of ["aB12+cD34+eF56", "Xk9$mzPl2"]) {
    assert.ok(looksLikeCredentialValue(secret), `${JSON.stringify(secret)} is a credential`);
  }
});

test("a bare version number is left alone at every spelling of it", () => {
  // These carry no symbol from the credential set, so they never reach the
  // segment rules at all -- which is worth pinning, because it means a change
  // to those rules cannot start redacting a version out of a build log.
  for (const version of [
    "1.0.0rc2", "2.1.0b1", "3.9.0a1", "1.21.0", "4.2.0post1", "0.1.0dev0",
  ]) {
    const r = redactSecrets(version);
    assert.equal(r.text, version, `${JSON.stringify(version)} is a version`);
    assert.equal(r.hits, 0);
  }
});

// A line of tens of kilobytes is ordinary input here (a minified file, a log line, a patch), and every
// pass over it has to stay linear: the URL-credential pass was quadratic in the length of a run of
// letters, so 64 KB of them blocked the event loop for about sixteen seconds.
test("redaction stays linear on a long single line of any shape", () => {
  const N = 65536;
  const shapes: Record<string, string> = {
    letters: "a".repeat(N),
    hex: "0123456789abcdef".repeat(N / 16),
    "base64-ish": "QUJD".repeat(N / 4),
    "words with dashes": "ab-".repeat(N / 3),
    "words with dots": "a.".repeat(N / 2),
    "after a vendor prefix": "sk-" + "a".repeat(N),
    "jwt-like": "eyJ" + "a".repeat(N),
    "after a scheme-ish prefix": "http" + "a".repeat(N),
  };
  for (const [label, text] of Object.entries(shapes)) {
    const t0 = Date.now();
    const out = redactSecrets(text).text;
    const ms = Date.now() - t0;
    assert.ok(ms < 1000, `${label}: ${ms} ms`);
    assert.equal(out.length > 0, true);
  }
});

test("the URL-credential pass still finds a scheme wherever a run of scheme characters begins", () => {
  for (const [input, want] of [
    ["https://user:pass@example.invalid/x", "https://<redacted>@example.invalid/x"],
    ["git+ssh://u:p@h/x and more", "git+ssh://<redacted>@h/x and more"],
    ["see xhttp://u:p@h now", "see xhttp://<redacted>@h now"],
    ["redis://:s3cr3t@host:6379", "redis://<redacted>@host:6379"],
    ["a b://c:d@e f g://h:i@j", "a b://<redacted>@e f g://<redacted>@j"],
    ["https://host/path", "https://host/path"],
    ["no scheme user:pass@host", "no scheme user:pass@host"],
  ] as Array<[string, string]>) assert.equal(redactSecrets(input).text, want, input);
});

// A diff marks each line with a one-character `+`, `-` or space, and `+` and `-` are scheme characters. A lookbehind
// that only asked "is the previous character a scheme character" read the marker as part of the scheme, so a patch line
// that BEGINS with a URL was never matched and its password came back in the clear from the changes endpoint.
test("the URL-credential pass masks a URL at the start of a diff line, after its +/- marker", () => {
  for (const [input, want] of [
    ["+postgres://app:S3cr3tPw@db/x", "+postgres://<redacted>@db/x"],
    ["-postgres://app:S3cr3tPw@db/x", "-postgres://<redacted>@db/x"],
    ["+git+https://deploy:pw@host/r.git", "+git+https://<redacted>@host/r.git"],
    ["-git+ssh://deploy:pw@host/r.git", "-git+ssh://<redacted>@host/r.git"],
    ["+redis://:s3cr3t@cache:6379", "+redis://<redacted>@cache:6379"],
    // Past the first line, and with other lines of the patch around it.
    ["@@ -1,2 +1,2 @@\n ctx\n+postgres://app:S3cr3tPw@db/x\n-amqp://u:p@b/y\n+tail", "@@ -1,2 +1,2 @@\n ctx\n+postgres://<redacted>@db/x\n-amqp://<redacted>@b/y\n+tail"],
    ["+a\r\n+postgres://app:S3cr3tPw@db/x\r\n", "+a\r\n+postgres://<redacted>@db/x\r\n"],
    // A scheme glued to a word is that whole word's scheme, as before.
    ["x+postgres://app:S3cr3tPw@db/x", "x+postgres://<redacted>@db/x"],
    // Nothing to mask is nothing masked.
    ["+postgres://db/x", "+postgres://db/x"],
    ["+ordinary line", "+ordinary line"],
  ] as Array<[string, string]>) assert.equal(redactSecrets(input).text, want, JSON.stringify(input));
  for (const line of ["+postgres://app:S3cr3tPw@db/x", "-git+https://deploy:pw@host/r.git"]) {
    assert.equal(scanForSecretLeak(line)?.category, "url_credentials", line);
  }
});

test("the marker allowance keeps the URL-credential pass linear on a diff of long lines", () => {
  const N = 65536;
  for (const [label, line] of Object.entries({
    "a long word": "+" + "a".repeat(N),
    "a long dashed word": "-" + "ab-".repeat(N / 3),
    "a long scheme-ish run": "+" + "a.".repeat(N / 2),
    "markers only": "+".repeat(N),
  })) {
    const text = `${line}\n`.repeat(4);
    const t0 = Date.now();
    redactSecrets(text);
    const ms = Date.now() - t0;
    assert.ok(ms < 1000, `${label}: ${ms} ms`);
  }
});

test("an exact secret is masked whole even when a pattern matches part of it", () => {
  // Masked by pattern first, the hex token went and the password beside it stayed;
  // the URL's `user:pass@` went and its host and database stayed.
  const blob = JSON.stringify({ token: "0123456789abcdef".repeat(4), password: "Zz9Yy8Xx7Ww6Vv5Uu4Tt" });
  const dsn = "postgres://svc:pw@db.internal/team";
  const r = redactSecrets(`env CFG=${blob} DB_URL=${dsn}`, [blob, dsn]);
  assert.equal(r.text, "env CFG=<redacted> DB_URL=<redacted>");
  assert.equal(r.hits, 2);
});

const DIGEST = "d9014c4624844aa5bac314773d6b689ad467fa4e1d1a50a1b8a99d5a95f72ff5";

test("a 64-hex string the text calls a digest is kept", () => {
  for (const text of [
    `sha256:${DIGEST}`,
    `image: registry.example/tokenizer@sha256:${DIGEST}`,
    `oid sha256:${DIGEST}`,
    `SHA-256: ${DIGEST}`,
    `sha256 ${DIGEST}`,
    `file_sha256=${DIGEST}`,
    `Checksum: ${DIGEST}`,
    `digest = "${DIGEST}"`,
    `{"sha256": "${DIGEST}"}`,
    `SHA256 (hello.txt) = ${DIGEST}`,
    `**sha256**: \`${DIGEST}\``,
    `**SHA256:** \`${DIGEST}\``,
    `hello.txt 的 sha256 是 \`${DIGEST}\``,
    `SHA-256 值为：${DIGEST}`,
    `The sha256 is ${DIGEST}.`,
    `The sha256 of hello.txt is ${DIGEST}.`,
    `The SHA-256 of \`hello.txt\` is \`${DIGEST}\``,
    `| sha256 | \`${DIGEST}\` |`,
    `SHA-256 hash: \`${DIGEST}\``,
    `The SHA-256 hash of \`hello.txt\` is ${DIGEST}`,
    `a.txt 已创建，sha256 如下\n\n- 完整摘要：\`${DIGEST}\``,
    `- **SHA256 摘要**：\`${DIGEST}\``,
    `SHA-256 摘要（十六进制）：${DIGEST}`,
    `sha256 校验和为 ${DIGEST}`,
    `hello.txt 的 SHA-256：\n文件校验值: ${DIGEST}`,
    `**哈希值（sha256）**：\`${DIGEST}\``,
    `算法 sha256\n| 哈希 | \`${DIGEST}\` |`,
    `{"text":"sha256 如下\\n\\n- 摘要：${DIGEST}"}`,
    `sha256sum hello.txt\n${DIGEST}  hello.txt`,
    `Checksums:\n\n\`\`\`text\n${DIGEST} *keyboard.bin\n${DIGEST}  tokenizer.json\n\`\`\`\n`,
    `sha256sum monkey.txt\n${DIGEST}  monkey.txt`,
    `the design of the tokenization, SIGTERM sent, keywords read, secretary told: sha256:${DIGEST}`,
    `文件的 sha256：\n${DIGEST}  hello.txt`,
    `用于鉴别文件完整性的 sha256: ${DIGEST}`,
    `{"command":"sha256sum hello.txt","output":"${DIGEST}  hello.txt\\n"}`,
    `{"text":"sha256sum hello.txt\\n ${DIGEST}  hello.txt"}`,
    `the token was rotated\nthe image is\nsha256: ${DIGEST}`,
    `pin the image by path, compass and author: sha256:${DIGEST}`,
    `pin the image to this sha256:\n${DIGEST}`,
    `{"pin":"sha256:${DIGEST}"}`,
    `the spin code, the access codec and the verification codebase: sha256:${DIGEST}`,
    `Digest from \`sha256sum a.txt\`: **${DIGEST}** (64 hex characters).`,
    `- sha256 of the download: \`${DIGEST}\``,
    `sha256 of the downloaded file \`jq-1.7.1.tar.gz\`: ${DIGEST}`,
    `The checksum of the release asset is ${DIGEST}`,
    `sha256 of image docker.io/x/y is ${DIGEST}`,
    // Alone on its line, under one that ends by naming sha256.
    `sha256:\n${DIGEST}`,
    `完整 sha256：\n\`${DIGEST}\``,
    `✅ **a.txt（内容 hello，5 字节，无换行）的 sha256 已算出**\n\n\`${DIGEST}\`\n\n- 文件在工作区`,
    `a.txt 里是不带换行的 hello，它的 sha256 完整摘要是：\n\n\`${DIGEST}\``,
    `sha256 如下：\n\n\`\`\`\n${DIGEST}\n\`\`\``,
    `The SHA-256 of \`a.txt\` is:\n\n**${DIGEST}**`,
    `Here is the full SHA-256 digest (64 hex characters):\n\n- \`${DIGEST}\``,
    `{"text":"✅ **sha256 已算出**\\n\\n\`${DIGEST}\`\\n\\n- 5 字节"}`,
    `{"text":"完整 sha256：\\n\`${DIGEST}\`"}`,
    `**sha256（\`sha256sum hello.txt\`）**\n\n- **${DIGEST}**`,
    // After a file's name, in a list or a table under such a line.
    `两个文件的 sha256：\n- a.txt：\`${DIGEST}\`\n- \`b.txt\`: ${DIGEST}`,
    `| 文件 | SHA256 |\n|---|---|\n| a.txt | \`${DIGEST}\` |\n| b.txt | \`${DIGEST}\` |`,
    `{"text":"sha256 of both files:\\n1. a.txt: ${DIGEST}\\n2. dist/b: ${DIGEST}"}`,
  ]) {
    const r = redactSecrets(text);
    assert.equal(r.text, text);
    assert.equal(r.hits, 0, text);
  }
});

test("a 64-hex string stays redacted without a digest label, or beside a credential's word", () => {
  for (const text of [
    DIGEST,
    `the value is ${DIGEST}`,
    `${DIGEST} hello.txt`,
    `${DIGEST}  `,
    `see ${DIGEST}  hello.txt`,
    // A hash with a file's name is a digest only when the text around it says so.
    `${DIGEST}  hello.txt`,
    `done\n${DIGEST}  tokenizer.json\n`,
    `{"text":"${DIGEST}  hello.txt"}`,
    `openssl rand -hex 32:\n${DIGEST}  output.json`,
    `Generated credential with openssl rand -hex 32:\n${DIGEST}  output.json`,
    `Access token:\nsha256: ${DIGEST}`,
    `apikey sha256: ${DIGEST}`,
    `masterKey sha256: ${DIGEST}`,
    `SSH_KEY.txt sha256: ${DIGEST}`,
    `Access token:\n\n\`\`\`\nsha256:${DIGEST}\n\`\`\``,
    `{"text":"密钥如下\\nsha256: ${DIGEST}"}`,
    `sha256 of the credential file:\n${DIGEST}  output.json`,
    `sha256sum a.txt\nnow the other one\n${DIGEST}  output.json`,
    `sha256 of the file, then ${DIGEST}`,
    `mysha256: ${DIGEST}`,
    // Alone on its line, but the line before names something else, or a credential, or is not the nearest one.
    `sha256 生成的访问码：\n${DIGEST}`,
    `sha256 of the file, then the code:\n${DIGEST}`,
    `sha256 已算出\n下一条是：\n${DIGEST}`,
    `令牌的 sha256：\n${DIGEST}`,
    `API key sha256:\n\n\`${DIGEST}\``,
    `HMAC-SHA256:\n${DIGEST}`,
    `sha256 已算出：\n密码 ${DIGEST}`,
    `sha256 已算出：\n${DIGEST} 是访问码`,
    `sha256 已算出：\nadmin:${DIGEST}`,
    `The checksum is:\n${DIGEST}`,
    // The line before names an algorithm, not a digest: a part of another name, a setting's value, an item of a list, a table's row.
    ...["algorithm: sha256", "hash.algorithm=sha256", `"algorithm": "sha256",`, "algorithm = `sha256`:", "algorithms:\n  - sha256", "digest sha256", "# made with sha256", "## session store, sha256", "# sha256", "  # sha256:", "// sha256:", "; sha256:", "### SHA-256", "hkdf-sha256:",
      "security.kdf=hkdf-sha256", "ssl.cipher.suites=TLS_AES_128_GCM_SHA256", "TLS_AES_128_GCM_SHA256:", "| setting | value |\n|---|---|\n| algorithm | sha256 |"]
      .flatMap((line) => [`${line}\n${DIGEST}`, `${line}\n- ${DIGEST}`, `${line}\n"${DIGEST}"`, `${line}\napp.nonce=${DIGEST}`, `${line}\nssl.session.ticket: ${DIGEST}`,
        `${line}\n  "app.master": "${DIGEST}",`, `${line}\n| conf/app | ${DIGEST} |`, `${line}\nconf/app.yaml: ${DIGEST}`]),
    `security.kdf=hkdf-sha256\nvault.kek=${DIGEST}\nvault.dek=${DIGEST}`,
    `algorithm: sha256\nstorage.a: ${DIGEST}\nstorage.b: ${DIGEST}`,
    // A setting's name has a dot in it too, and an equals sign follows a setting.
    `两个文件的 sha256：\nvault.master: ${DIGEST}`,
    `sha256 of both files:\napp.nonce=${DIGEST}`,
    `sha256 of both files:\na.txt=${DIGEST}`,
    // Another value after the words that say what was hashed, on the same line or as the end of the line before.
    ...["INFO verified checksum of part 7 sid", "checksum of chunk 3 session", "computed digest of request body nonce", "sha256 of the file nonce", "checksum of the download sid",
      "sha256 of a.txt nonce", "sha256sum session_nonce", "sha256sum app.nonce", "sha256sum a.txt nonce"]
      .flatMap((line) => [`${line}=${DIGEST}`, `${line}: ${DIGEST}`, `${line}:\n${DIGEST}`, `${line} ${DIGEST}`]),
    // Under a credential's name, whatever number of levels up.
    `recovery_codes:\n  hash:\n    sha256:\n      - ${DIGEST}`,
    `users:\n  bob:\n    - sha256:\n        ${DIGEST}`,
    `signing_keys:\n  # sha256\n  - ${DIGEST}`,
    `signing_keys:\n  sha256:\n    - ${DIGEST}`,
    `signing_keys:\n- sha256:\n  ${DIGEST}`,
    // Also when the same line stood under another name before.
    `files:\n  sha256:\n    - ${"b".repeat(64)}\nsigning_keys:\n  sha256:\n    - ${DIGEST}`,
    // The output of a key derivation is a key.
    `hkdf-sha256: ${DIGEST}`,
    `KEK sha256: ${DIGEST}`,
    `两个文件的 sha256：\n- 访问码：${DIGEST}`,
    `sha256 of a.txt and the code:\n${DIGEST}`,
    `两个文件的 sha256：\n- token.txt：${DIGEST}`,
    `access_token.txt: ${"a".repeat(64)}\nsha256: ${DIGEST}`,
    `| 用户 | 访问码 |\n|---|---|\n| a.txt | ${DIGEST} |`,
    `| sha256 | 用户 | 访问码 |\n|---|---|---|\n| x.y | ${DIGEST} |`,
    `token sha256: ${DIGEST}`,
    `sha256: ${DIGEST} (api key)`,
    `TOKEN_SHA256=${DIGEST}`,
    `secretKey digest: ${DIGEST}`,
    `password checksum: ${DIGEST}`,
    // A list of keys with who each belongs to is no sha256sum output.
    `${DIGEST}  alice`,
    `${DIGEST}  alice@example.test`,
    `${DIGEST}  active 2026-01-01`,
    `Authorization: sha256:${DIGEST}`,
    `X-Hub-Signature-256: sha256=${DIGEST}`,
    // A credential's word inside a longer name, in any case.
    ...["tokenValue", "signatureValue", "TOKENVALUE", "keyData", "sigValue", "hubSig", "SIG", "secretsMap"].map((name) => `{"${name}":"sha256:${DIGEST}"}`),
    // Every other word that names a credential in a variable's name.
    ...["JWT", "session jwt", "PAT", "DSN", "auth", "X-Auth", "DB_PASS", "salt", "PSK", "otp", "connection string", "DATABASE_URL"].map((name) => `${name} sha256: ${DIGEST}`),
    `JWT:\nsha256: ${DIGEST}`,
    // A short code: its hash is found by trying every code.
    ...["pinCode", "userPin_code", "PINCODE", "userPIN", "PIN_HASH", "accessCode", "userAccessCodeHash", "mfa_code", "oneTimeCode", "seedPhrase"]
      .flatMap((name) => [`{"${name}":"sha256:${DIGEST}"}`, `${name} sha256:\n${DIGEST}`]),
    ...["PIN", "Pin code", "access code", "2FA code", "recovery codes", "one-time code", "seed phrase", "mnemonic", "PIN 码", "访问码", "激活码", "动态码", "恢复码", "助记词", "動態碼", "助記詞"]
      .flatMap((name) => [`${name} sha256: ${DIGEST}`, `${name} sha256:\n${DIGEST}`, `The sha256 of the ${name} is:\n\n\`${DIGEST}\``]),
    `${"service".repeat(9)}jwt sha256: ${DIGEST}`,
    `${"Service".repeat(12)}JwtValue sha256: ${DIGEST}`,
    `https://h.example/hook?sig=sha256:${DIGEST}`,
    // A Windows path has no line end in it: what the line says before it counts.
    `API token stored in C:\\new\\cfg:\nsha256: ${DIGEST}`,
    `API token stored in C:\\cfg\\new:\nsha256: ${DIGEST}`,
    `{"text":"API token stored in C:\\\\new\\\\cfg: sha256: ${DIGEST}"}`,
    `sha256sum server.key\n${DIGEST}  server.key`,
    `密钥的 sha256: ${DIGEST}`,
    // A Chinese label with nothing that names sha256 near it.
    `摘要：${DIGEST}`,
    `校验和为 ${DIGEST}`,
    `身份证号的哈希值：${DIGEST}`,
    `短信验证码摘要：${DIGEST}`,
    // And beside a credential's word, sha256 or not.
    `短信验证码的 SHA-256 摘要：${DIGEST}`,
    `授權碼的 sha256 摘要：${DIGEST}`,
    `令牌摘要：${DIGEST}`,
    `令牌的 sha256 摘要：${DIGEST}`,
    `Webhook 签名的 sha256 摘要：${DIGEST}`,
    `消息认证码的 sha256 哈希值：${DIGEST}`,
    `簽名的 sha256 摘要：${DIGEST}`,
    `密鑰的 sha256 摘要：${DIGEST}`,
    ...["秘鑰", "金钥", "鉴权", "鑒權", "鑑權", "消息鉴别码"].map((word) => `sha256 如下\n${word}摘要：${DIGEST}`),
    `密码的哈希值：${DIGEST}`,
    `访问密钥如下\n校验和：${DIGEST}`,
    `摘要见下文，值是 ${DIGEST}`,
    `the hash: ${DIGEST}`,
    `{"token":"x","sha256":"${DIGEST}"}`,
  ]) {
    const r = redactSecrets(text);
    assert.equal(r.text.includes(DIGEST), false, text);
    assert.ok(r.hits >= 1, text);
  }
});

test("a known secret is masked even when it is labelled a digest", () => {
  for (const text of [`sha256: ${DIGEST}`, `sha256sum hello.txt\n${DIGEST}  hello.txt`]) {
    assert.equal(redactSecrets(text, [DIGEST]).text.includes(DIGEST), false, text);
  }
});

test("a hash on, or right under, a line too long to search stays redacted", () => {
  const data = "the build of the cluster ".repeat(1400);
  for (const text of [`${data}sha256: ${DIGEST}`, `sha256: ${DIGEST} ${data}`, `${data}\nsha256: ${DIGEST}`]) {
    assert.equal(redactSecrets(text).text.includes(DIGEST), false, text.slice(0, 40));
  }
  // Long, and short enough to search; and a short line two lines under a long one.
  assert.ok(redactSecrets(`${data.slice(0, 30_000)}sha256: ${DIGEST}`).text.includes(DIGEST));
  assert.ok(redactSecrets(`${data}\nThe checksums:\nsha256: ${DIGEST}`).text.includes(DIGEST));
});

test("a very long line with a hash in it costs no search for a credential's word", () => {
  const text = `${"the build of the cluster ".repeat(160_000)}sha256: ${DIGEST}`;
  const t0 = Date.now();
  redactSecrets(text);
  const ms = Date.now() - t0;
  assert.ok(ms < 1000, `${text.length} characters: ${ms} ms`);
});

test("the digest exemption keeps redaction linear on many hashes and long labels", () => {
  const N = 65536;
  for (const [label, text] of Object.entries({
    "many digests on one line": `sha256:${DIGEST} `.repeat(4000),
    "many bare hashes on one line": `${DIGEST} `.repeat(4000),
    "many lines": `${DIGEST}  f\n`.repeat(4000),
    "many sum lines after one label": `sha256sum *\n${`${DIGEST}  a.b\n`.repeat(4000)}`,
    "a long line before a hash": `${"`".repeat(N)}${" ".repeat(N)}\n${"a".repeat(N)}\n${DIGEST}  a.b`,
    "a long markdown run after a label": `sha256${" **".repeat(N)}x ${DIGEST}`,
    "many labels with a long name": `sha256 of ${"x".repeat(199)} ${DIGEST} `.repeat(2000),
    // The line before names sha256 and does not end as it should: every way to split it must not be tried.
    "long introducing lines": Array.from({ length: 30 }, (_, i) => `sha256 of ${`${".".repeat(200)} `.repeat(3)}${" ".repeat(31000)};${i}\n${DIGEST}\n`).join(""),
    "long introducing lines with a path": Array.from({ length: 30 }, (_, i) => `sha256 of ${"./".repeat(150)}${".".repeat(31000)};${i}\n${DIGEST}\n`).join(""),
    "many paths after one introducing line": `sha256:\n${`${"a/".repeat(140)}: ${DIGEST}\n`.repeat(1000)}`,
    "a long run of capitals before a hash": `${"A".repeat(N)} sha256: ${DIGEST}`,
    "many lines of words before a hash": `${"the session was started by a user of the cluster\n".repeat(20000)}sha256: ${DIGEST}`,
    "many words on the line of a hash": `${"SessionStarted by_user of-the cluster ".repeat(3000)}sha256: ${DIGEST}`,
    "many open parentheses": `${"sha256 (".repeat(N / 8)} ${DIGEST}`,
    "a long run after a name of sha256": `sha256${" ".repeat(32_000)}x\n${DIGEST}`,
    "many names of sha256 before a hash": `${"sha256 的 ".repeat(3_500)}\n${DIGEST}`,
    "many parentheses after a name of sha256": `sha256${"(".repeat(32_000)}\n${DIGEST}`,
    "a long table": `| file | sha256 |\n|---|---|\n${`| a.b | ${DIGEST} |\n`.repeat(4000)}`,
  })) {
    const t0 = Date.now();
    redactSecrets(text);
    const ms = Date.now() - t0;
    assert.ok(ms < 1000, `${label}: ${ms} ms`);
  }
});
