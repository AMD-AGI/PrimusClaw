// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The key-name half of redaction. redactSecrets() catches credentials by their
// *shape* (ak-..., a JWT, 64 hex chars); this catches them by the name of the
// field they sit in, which is the only thing that works for a value with no
// distinguishing form -- `userPassword: "hunter2"` looks like ordinary text.
//
// Lives here rather than in api/ or brain/ because both sides redact the same
// payloads: brain's redactPersistedEvent() masks an agent-loop event on the way
// to NATS, and api's redactPublicJson() masks the same event again on the way
// out over SSE. Two copies of a security control drift, and a sensitive name
// added to one of them leaves the other quietly leaking.

/**
 * Credential words that are sensitive on their own, wherever they appear in a
 * key name. Plurals are listed explicitly rather than matched by a suffix rule
 * because `tokens` must NOT be here: `input_tokens` / `prompt_tokens` /
 * `max_tokens` are usage counters that the UI renders.
 */
const SENSITIVE_WORDS = new Set([
  "token",
  "secret",
  "secrets",
  "password",
  "passwords",
  // The spellings a real config file uses. `password` written out in full is
  // the exception rather than the rule once a vendor is involved: MySQL reads
  // MYSQL_PWD, OpenSSH prompts for a passphrase, and /etc/shadow's ancestor
  // named the field `passwd`. Each is a password under another name and none
  // of them contains the word.
  //
  // `pwd` is NOT here. It is in QUALIFIED_WORDS below: bare `PWD` is the shell
  // working directory, which every container sets, and treating it as a
  // credential collected `/workspace/project` as a secret and cut it out of
  // every transcript that named a path. That is the bug this whole pass
  // exists to prevent, caused by the pass itself.
  "passwd",
  "passphrase",
  "passphrases",
  "authorization",
  // The whole auth family, as words rather than as a list of header names.
  // `x-auth`, `x-auth-key`, `authentication-info` and
  // `proxy-authentication-info` are all credential-bearing and none of them
  // was caught by naming `authorization` alone -- which is the failure mode a
  // fixed list has, and the reason this file matches by word.
  //
  // Splitting by word is what makes this safe to state so broadly: `oauth`,
  // `author`, `authors`, `authored` and `authenticated` are each a single
  // word and none of them is `auth`, so none of them trips this.
  "auth",
  "auths",
  "authentication",
  "authenticate",
  "authorisation",
  "credential",
  "credentials",
  "cookie",
  "cookies",
  // Spellings with no internal boundary to split on, so the pair rule below
  // cannot see them.
  "apikey",
  "apikeys",
  "accesskey",
  "secretkey",
  "privatekey",
  "platformkey",
  "virtualkey",
  // Postgres spells its password variable as one run of letters, so there is
  // no boundary for splitWords to break on and no pair rule that can see it:
  // `PGPASSWORD` arrives as the single word `pgpassword`. `PGPASS` is the same
  // variable's shorter spelling. Only names that are genuinely written this
  // way belong here -- MySQL's `MYSQL_PWD` has an underscore and is caught as
  // `pwd` above, which is the general rule doing the work rather than a list.
  "pgpassword",
  "pgpass",
  // A personal access token is a credential whose name says "token" only in
  // expanded form; the spelling that reaches a config file is GITHUB_PAT.
  "pat",
  "pats",
  // A DSN is a connection string, and a connection string is a password with
  // a hostname attached.
  "dsn",
  "connectionstring",
]);

/**
 * Words that are a credential only when something qualifies them, because
 * standing alone they name something else entirely.
 *
 * `pwd` is the case that forced this category to exist. `MYSQL_PWD`, `DB_PWD`
 * and `mysql_pwd_hash` are passwords; bare `PWD` is the shell's working
 * directory, set in every container that has ever run, and its value is an
 * absolute path. Reading that as a credential does not merely mask a field --
 * it puts the path on the substring-replacement list and deletes it from every
 * line of the transcript that mentions it.
 *
 * The rule is "not the whole key" rather than a list of permitted qualifiers,
 * so `DB_PWD` and a vendor prefix nobody has thought of yet are both covered
 * without anyone maintaining a set of prefixes. What it gives up is a field
 * named exactly `pwd` that really does hold a password; that value is still
 * caught by shape if it has one, and the alternative was corrupting every
 * transcript in the fleet.
 */
const QUALIFIED_WORDS = new Set(["pwd"]);

/**
 * Adjacent word pairs that are sensitive together but harmless apart -- `key`
 * alone matches `keyboard_layout` and every `foreign_key`, so it is only
 * sensitive when qualified.
 */
const SENSITIVE_PAIRS = new Set([
  "api key",
  "access key",
  "secret key",
  "private key",
  "platform key",
  "virtual key",
  "signing key",
  "encryption key",
  // An SSH key is the private half often enough that the qualified pair is
  // worth treating as sensitive; `key` alone stays too broad to use.
  "ssh key",
  // A database URL carries its own credentials inline
  // (postgres://user:password@host/db), so the URL *is* the secret. `url`
  // alone is not: most of them are endpoints.
  "database url",
  "db url",
  "database uri",
  "db uri",
  "connection string",
]);

/**
 * Heads that are the same word in the plural, and the singular they normalize
 * to before the pair rule below is consulted.
 *
 * Only the pair rule sees this. `keys` and `tokens` standing alone stay
 * non-sensitive, which is not an oversight in either direction: bare `key` is
 * already excluded because most keys are map keys and sort keys, and bare
 * `tokens` is the usage counter every agent_done payload carries. What was
 * missing is the qualified compound -- `API_KEYS` and `ACCESS_TOKENS` are as
 * much a credential as their singulars, and both slipped through collection
 * and header rejection alike because the singular was matched by a rule that
 * spelled the head out letter for letter.
 *
 * A map rather than a suffix rule: stripping a trailing `s` would turn
 * `address` into `addres` and `status` into `statu`, and would pluralize the
 * exclusion list by accident. Two entries, both written down.
 */
const PLURAL_HEADS = new Map([["keys", "key"], ["tokens", "token"]]);

/**
 * Qualifiers that make a PLURALIZED head sensitive.
 *
 * The `key` half is exactly {@link SENSITIVE_PAIRS}, which already says which
 * qualifiers turn a key into a credential; deriving it means a pair added
 * there is covered in both numbers rather than in one.
 *
 * The `token` half has to be written out, because in the singular `token` is
 * sensitive on its own and no pair was ever needed. The list is the qualifiers
 * that actually name a credential, and it is deliberately NOT every word that
 * can precede `tokens`: `input`, `output`, `prompt`, `completion`, `max`,
 * `cached`, `reasoning`, `total` and `remaining` are all usage counters, they
 * are all rendered by the UI, and masking them would blank the numbers a user
 * reads. Those are pinned as negatives in the tests.
 */
const SENSITIVE_PLURAL_PAIRS = new Set([
  ...[...SENSITIVE_PAIRS].filter((pair) => pair.endsWith(" key")),
  "api token",
  "access token",
  "auth token",
  "authorization token",
  "bearer token",
  "refresh token",
  "session token",
  "service token",
  "secret token",
  "private token",
  "id token",
  "identity token",
]);

/**
 * Whole keys that carry an entire environment block. Matched against the full
 * normalized key rather than word-by-word so that `env` stays narrow: an
 * `environment` field of prose, or an `env_count`, is not a credential dump.
 */
const ENV_KEYS = new Set(["env", "user env", "session env", "runtime env"]);

/**
 * Whole keys that contain a sensitive word but are counters, not credentials.
 * `tokenUsage` is the checkpoint field carrying input/output token counts and
 * appears in every agent_done payload; redacting it would blank the usage
 * numbers the UI reports.
 */
const COUNTER_KEYS = new Set(["token usage", "token count", "token limit", "token len"]);

/**
 * Whole keys that name a credential rather than hold one: `apikey_id`,
 * `apiKeyName`, `access_key_id`, `credential_id`, `token_prefix`.
 *
 * The value under such a key is how a person tells one credential from
 * another, and masking it is not cosmetic. An approval card for
 * `apikey_delete {"apikey_id": 192}` came out as `"apikey_id": "[REDACTED]"`,
 * the summary model was handed `[hidden]` and wrote "the API key whose id is
 * [hidden]", and the approver was asked to allow a delete without being shown
 * which key it deletes.
 *
 * This is a closed list of whole keys, not a rule about a key's last word.
 * A trailing `id` or `name` does not by itself say the value is a label:
 * HashiCorp Vault's AppRole `secret_id` and Consul/Nomad's ACL `SecretID` ARE
 * the credential, are plain UUIDs the shape scan cannot recognise, and are
 * spelled exactly like an identifier. So the nouns here are only those whose
 * id/name/prefix is a public label -- an API key, an access key (AWS's
 * `access_key_id` is the half that is sent in the clear), a credential record
 * -- and `secret` and `password` are never among them. A token's name and
 * prefix are labels, but `token_id` is not listed: Vault's token lookup
 * returns the token itself under `id`.
 *
 * Matching the WHOLE key also keeps the list from reaching anything it did not
 * name: `VAULT_SECRET_ID`, `openai_api_key_id`, `passwords_by_name` and a tool
 * called `..._secret_by_id` are not in it and are judged by the word rules
 * below. Plural tails are not listed, because a plural is a collection.
 *
 * The exemption is for a scalar only; see {@link isSensitiveKey}. And a value
 * under one of these keys is not trusted either: the callers still pass it
 * through the shape scan, so a real key pasted into `apikey_name` is caught by
 * what it looks like.
 */
const IDENTIFIER_KEYS = new Set(
  [
    ...["apikey", "api key", "access key", "credential"].flatMap((noun) =>
      ["id", "uuid", "name", "prefix"].map((tail) => `${noun} ${tail}`),
    ),
    "token name",
    "token prefix",
  ],
);

/**
 * Split a key into lowercase words across camelCase, snake_case, kebab-case and
 * dotted paths, so that one word list covers every spelling a JSON payload
 * might use. `OPENAI_API_KEY`, `openaiApiKey` and `x-api-key` all become
 * `["openai"?, "api", "key"]`.
 *
 * The two-step camel split is what makes acronyms work: the first pass breaks
 * `apiKey`, the second breaks the `APIKey` run into `API` + `Key` rather than
 * leaving one opaque token.
 */
function splitWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

/**
 * Whether a value stored under `key` must be masked before it leaves the
 * process.
 *
 * Matching is by word, not substring: `accessToken` and `apiKeySecret` are
 * credentials, while `tokenizer` and `brokenLink` merely contain the letters.
 * A few whole keys (`apiKeyId`, `credential_id`) name a credential instead of
 * holding one and are not masked when their value is a scalar; see
 * {@link IDENTIFIER_KEYS}.
 * The predicate errs towards redacting -- a masked field that turned out to be
 * harmless is a cosmetic bug, a leaked one is not -- so anything genuinely safe
 * that trips it belongs in {@link COUNTER_KEYS} with a note on why.
 *
 * `value`, when the caller has it, is what is stored under `key`. It matters
 * only for {@link IDENTIFIER_KEYS}: their exemption holds for a scalar and
 * never for an object or array.
 */
export function isSensitiveKey(key: string, value?: unknown): boolean {
  const words = splitWords(key);
  if (words.length === 0) return false;
  const normalized = words.join(" ");
  if (COUNTER_KEYS.has(normalized)) return false;
  if (ENV_KEYS.has(normalized)) return true;
  // Only a scalar is a label. An object or array under an identifier key is a
  // container whose children can be anything -- `{apikey_name: {prod: "..."}}`
  // is a map from a name to a key -- so it is masked as a whole, as any other
  // credential-named key is. Callers that walk a JSON tree pass the value;
  // those that judge a header, env or query-parameter name have only strings.
  if (IDENTIFIER_KEYS.has(normalized) && (value === null || typeof value !== "object")) return false;
  for (let i = 0; i < words.length; i += 1) {
    if (SENSITIVE_WORDS.has(words[i]!)) return true;
    // Qualified only: sensitive as part of a name, never as the whole of one.
    if (words.length > 1 && QUALIFIED_WORDS.has(words[i]!)) return true;
    if (i + 1 < words.length) {
      const next = words[i + 1]!;
      if (SENSITIVE_PAIRS.has(`${words[i]} ${next}`)) return true;
      // `API_KEYS`, `ACCESS_TOKENS`: the same compound in the plural. Only the
      // head is normalized, and only to a singular this file lists, so a
      // qualifier that means nothing here still means nothing pluralized.
      const singular = PLURAL_HEADS.get(next);
      if (singular && SENSITIVE_PLURAL_PAIRS.has(`${words[i]} ${singular}`)) return true;
    }
  }
  return false;
}

/**
 * Whether a word of the key, or the key with its boundaries taken out, ends in one of the credential words
 * or compounds of the lists above: `SERVICEAUTH`, `GITHUBTOKEN`, `DBPWD`, `DATABASEURL`,
 * `MYDATABASE_URL`. {@link splitWords} sees `SERVICEAUTH` as one word, and `MYDATABASE`
 * is not `database`, so no rule in {@link isSensitiveKey} can match them; this is the
 * same lists read from the end of the name, for a name a person writes (an environment
 * variable) and not for the fields of a payload, which is why it is a separate question
 * and `isSensitiveKey` is unchanged.
 *
 * A word must be strictly longer than the credential word it ends in (a name that is the
 * word alone is `isSensitiveKey`'s). A compound is also found when it is the whole name,
 * since written without a boundary (`DBURL`) it is one word to the rule, which knows the
 * compound only as two. `pat` is not tried, since it ends too many words (`COMPAT`);
 * `oauth` is the protocol's name and not `auth`, as in {@link isSensitiveKey}; `tokens`,
 * which is a counter, is on none of the lists, and the plural compounds are only the
 * credential ones in {@link SENSITIVE_PLURAL_PAIRS}.
 */
export function endsInSensitiveWord(key: string): boolean {
  const words = splitWords(key);
  // Each word on its own (`SERVICEAUTH_REGION`), and the whole name with its boundaries taken out (`MYDATABASE_URL`).
  for (const form of [...words, words.join("")]) {
    if (form.length > 3 && form.endsWith("pwd")) return true;
    for (const word of SENSITIVE_WORDS) {
      if (word === "pat" || word === "pats") continue;
      if (form.length > word.length && form.endsWith(word) && !form.endsWith("oauth")) return true;
    }
    for (const pair of SENSITIVE_PAIRS) if (form.endsWith(pair.replace(" ", ""))) return true;
    for (const pair of SENSITIVE_PLURAL_PAIRS) if (form.endsWith(`${pair.replace(" ", "")}s`)) return true;
  }
  return false;
}

/**
 * Short spellings of a password or a passcode (`DB_PASS`, `MYSQL_PW`, `APP_PSWD`, `ADMIN_PASSCODE`), and the names of a
 * credential that a variable is often called after (`STORE_JWT`, `AUTH_BEARER`, `VPN_PSK`, `TOTP`, `PASSWORD_SALT`), which
 * {@link isSensitiveKey} does not list: as words of a payload's fields they are too common (`pass` is a verb, a flag and a
 * loop count), and only a name a person writes for a variable is read this way. They are found standing alone and, like the
 * words of the lists above, at the end of a word with no boundary before them (`DBPASS`, `STOREPASSCODE`); `pass` is not
 * taken from the end of the words that merely end in it ({@link WORDS_ENDING_IN_PASS}).
 */
const SHORT_CREDENTIAL_WORDS = ["pass", "pw", "pswd", "passcode", "jwt", "bearer", "psk", "otp", "salt"];

/** Words that end in `pass` and are not a password: `COMPASS`, `BYPASS`, `ENCOMPASS`, `OVERPASS`, `UNDERPASS`, `TRESPASS`, `SURPASS`, `IMPASS`. */
const WORDS_ENDING_IN_PASS = /(?:com|by|encom|over|under|tres|sur|im)pass$/;

function isShortCredentialSpelling(form: string): boolean {
  for (const word of SHORT_CREDENTIAL_WORDS) {
    if (form === word) return true;
    if (form.length <= word.length || !form.endsWith(word)) continue;
    if (word === "pass" && WORDS_ENDING_IN_PASS.test(form)) continue;
    return true;
  }
  return false;
}

/**
 * Whether an environment variable's name reads as a credential, for a name a person writes and not for the fields of a
 * payload (which {@link isSensitiveKey} is for, and which it keeps masking exactly as before): that rule; the same words
 * and compounds at the end of a name with no boundary in it ({@link endsInSensitiveWord}: `SERVICEAUTH`, `DATABASEURL`);
 * the short spellings of a password above (alone or at the end of a word); and a name ending in `KEY` or `KEYS` (`SERVICEKEY`, `SERVICE_KEYS`), which the
 * rule leaves alone because a bare `key` is most often a map or sort key. The last three err towards refusing: a variable that is
 * not a credential and is named so (`MONKEY`, `PASS_THROUGH`) is declared secret and is merely sealed. A credential word glued to
 * the start or the middle of a word (`TOKENVALUE`) is not found: the rule goes by the name.
 */
export function isCredentialName(name: string): boolean {
  // A PIN, as the last word only: `MFA_PIN` is one, `PIN_MEMORY` and `SPIN_LOCK` are not.
  return hasCredentialWord(name) || /keys?$/i.test(name) || splitWords(name).at(-1) === "pin";
}

/**
 * Whether one of the words of `text` is a credential's by the rules above ({@link isSensitiveKey}, {@link endsInSensitiveWord}, the
 * short spellings of a password): {@link isCredentialName} without the two endings, `key` and `pin`, that ordinary words of a
 * sentence have too (`monkey`, `pin the image`). The cost grows with the square of a run of letters: cut long ones first.
 */
export function hasCredentialWord(text: string): boolean {
  if (isSensitiveKey(text) || endsInSensitiveWord(text)) return true;
  const words = splitWords(text);
  return [...words, words.join("")].some(isShortCredentialSpelling);
}
