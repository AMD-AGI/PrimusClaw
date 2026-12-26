// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { hasCredentialWord, isCredentialName, isSensitiveKey } from "./sensitive-keys.js";

// Secret redaction utilities used across Brain / API before any out-bound
// write. redactSecrets() overwrites secret-shaped literals with
// "<redacted>"; scanForSecretLeak() is a non-mutating probe over the same
// literal catalogue used by workspace archive flows. Both are string-only
// with no Brain / API dependency so they can run in any layer.

const TOKEN_LITERAL_RE =
  /(CLAW_INTERNAL_TOKEN[\s=:"']*)([A-Fa-f0-9]{32,})/g;
const BEARER_RE = /(?:authorization\s*:\s*)?(Bearer\s+)([A-Za-z0-9._\-]{20,})/gi;
const X_API_KEY_RE = /(x-api-key\s*[:=]\s*["']?)([^\s"',;]{20,})/gi;
// Aggregated raw hex 32-byte token (the internal RPC token shape). Matched
// alone catches stray tokens that lost their CLAW_INTERNAL_TOKEN prefix
// during transformation (e.g. logged "token=<hex>").
const HEX_TOKEN_32B_RE = /\b[A-Fa-f0-9]{64}\b/g;
// A sha256 has the same shape, so one is kept where the text says it is a digest: a label right before it (`sha256:`,
// `checksum = `, `SHA256 (file) = `, `sha256 of <file> is `, `SHA-256 hash: `, a table's cell, markdown or quotes around either), or a
// `sha256sum` output line, `<hex>  <file>` (a name with a dot or a slash in it, or `-`: another word there may be who a key belongs to),
// whose own line or the line that introduces it (the nearest one before it that is not blank, a code fence or another such line) says
// it is a digest, or, under a line that ends by naming sha256 and says a value follows (`The sha256 of a.txt is:`, `sha256 已算出`, a
// table's header), alone on its line or after a file's name (`- a.txt: `, `| a.txt | `).
// A credential's word on the line, or on the line that introduces it, wins. `tokenizer`, `keyboard` and `monkey` are not such words.
// Parts of the expressions below, as text (`\x60` is a backtick). A file's name is a path, or a name with one of these endings: a dot alone is
// in a setting's name too (`vault.kek`, `app.master`).
const FILE_ENDINGS = "txt|md|rst|jsonl?|ya?ml|toml|ini|cfg|conf|csv|tsv|log|lock|xml|html?|css|[cm]?[jt]s|[jt]sx|py|ipynb|sh|rb|go|rs|c|h|cc|cpp|hpp|java|jar|kt"
  + "|so|dll|dylib|exe|bin|dat|img|iso|qcow2|tar|t?gz|bz2|xz|zst|zip|7z|rar|whl|deb|rpm|apk|dmg|msi|pdf|docx?|xlsx?|pptx?"
  + "|png|jpe?g|gif|svg|webp|mp[34]|wav|safetensors|gguf|pth?|onnx|np[yz]|parquet|patch|diff";
const NAME_CHAR = String.raw`[^\s"'\x60*|:：=,;，；()（）]`;
const FILE_NAME = String.raw`(?:(?=${NAME_CHAR}{0,200}/${NAME_CHAR})${NAME_CHAR}{1,300}|${NAME_CHAR}{1,200}\.(?:${FILE_ENDINGS}))(?![A-Za-z0-9])`;
// ` of the download`, ` of the file a.txt`: what was hashed, in more than one word. Only these words: any other may name another value.
const OF_FILES = String.raw`[ \t]+(?:of|for)[ \t]+(?:(?:the|this|that|these|those|an?|your|my|our|its|each|both|all|two)[ \t]+)?`
  + String.raw`(?:(?:downloaded|uploaded|created|generated|new|full|whole|source|release|final|local|remote)[ \t]+){0,2}`
  + String.raw`(?:(?:(?:file|image|archive|package|asset|artifact)[ \t]+)?["'\x60*_]{0,6}${FILE_NAME}`
  + String.raw`|(?:download|upload|file|image|archive|tarball|binary|package|asset|artifact|script|document|attachment|wheel|installer|content|output)s?(?![\w./=-]))`;
// What may stand between a label and its hash: what was hashed, markdown or quotes, and a colon, an equals sign, a cell's bar or "is".
const AFTER_LABEL = String.raw`(?:[ \t]*[(（][^()（）]{0,200}[)）]|[ \t]+of[ \t]+\S{1,200}|${OF_FILES}(?=["'\x60*_ \t]{0,6}(?:[:：|]|is\b|是|为)))?`
  + String.raw`(?:[ \t]|\\?["'\x60]|\*\*)*(?:(?:值[ \t]*)?(?:(?:是|为)[:：]?|[:=：|]|is\b)(?:[ \t]|\\?["'\x60]|\*\*)*)?$`;
const DIGEST_LABEL_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?:sha-?256(?:sum)?(?:[ \t]+(?:hash|value))?|sha-?256sum[ \t]+["'\x60]?${FILE_NAME}["'\x60]?(?=[ \t]*[:：])|checksum|digest)`
  + AFTER_LABEL, "i");
// A Chinese label says less: anything can stand before it (`验证码摘要：`), and no list of words knows every credential. So it counts only
// where the line, or the one that introduces it, names sha256 as well.
const CHINESE_DIGEST_LABEL_RE = new RegExp(/(?:校验[和值码]|(?:摘要|哈希|散列)值?)/.source + AFTER_LABEL);
const SHA256_WORD_RE = /(?<![A-Za-z0-9])sha-?256(?:sum)?(?![A-Za-z0-9])/i;
/**
 * A line that ends by naming sha256: after the name only what was hashed, and words that say a value follows. Any other word may name
 * something else that is given on the next line (`sha256 生成的访问码：`, `sha256 of the file, then the code:`). Not a part of another
 * algorithm's name (`hkdf-sha256`, `TLS_AES_128_GCM_SHA256`), and not a setting's value (`algorithm: sha256`, `hash.algorithm=sha256`);
 * a quote before it may open the text itself (`{"text":"sha256 of both files:`), and a quoted setting's value fails the next rule.
 */
const ENDS_NAMING_SHA256_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9./-]|[A-Za-z0-9]_|[:=：][ \t\x60*_]{0,8})sha-?256(?![A-Za-z0-9])`
  // Found once and not taken apart again, or a long line of dots would be read once for every way to split it.
  + String.raw`(?:(?=(?<what>${OF_FILES}|[ \t]+(?:of|for)[ \t]+[^\s,;:=，；：（()）]{1,200}))\k<what>)?`
  + String.raw`(?:[ \t"'\x60*_:：=,，.。!！|\\]|[(（][^()（）]{0,80}[)）]|(?:hash|digest|checksum|value|is|as follows|below)(?![A-Za-z0-9])`
  + String.raw`|64[ -]?(?:characters?|chars?|hex|位)(?![A-Za-z0-9])|完整|的|十六进制|摘要|校验[和值码]|哈希|散列|值|结果|是|为|如下|已?经?(?:算出|计算)(?:来|完成|好)?了?)*$`, "i");
/**
 * And it says that a value follows: it ends with a colon or such a word, or it is all bold. Else it may be an item of a list (`- sha256`).
 */
const VALUE_FOLLOWS_RE =
  /(?:[:：]|(?<![A-Za-z0-9])(?:is|below|as follows)|是|为|如下|(?:算出|计算)(?:来|完成|好)?了?)[ \t"'`*_.。!！\\]{0,12}$|^[ \t]*(?:[-*+•>][ \t]+)?\*\*[^*]{1,400}\*\*[ \t]*$/i;
/** A comment (or a heading, which looks the same) stands between a list's name and its items: it does not introduce them (`keys:`, `# sha256`). */
const COMMENT_RE = /^[ \t]*(?:#|\/\/|\/\*|;|--|<!--)/;
/** A line under another one, whose name counts for it as well: `signing_keys:`, then `  sha256:`. */
const NESTED_RE = /^(?:[ \t]|[-*+•>][ \t])/;
/** The rule under a table's header, and a header's end: a row without a rule under it is no header (`| algorithm | sha256 |`). */
const TABLE_RULE_RE = /^[ \t]*\|(?:[ \t]*:?-{1,80}:?[ \t]*\|){1,20}[ \t]*$/;
const ROW_END_RE = /\|[ \t]*$/;
/** What stands before, and after, a hash that is alone on its line: a list's or a quote's mark, markdown, quotes, a JSON string's end. */
const ALONE_BEFORE_RE = /^[ \t]*(?:(?:[-*+•>]|\d{1,2}[.)])[ \t]+)?["'`*_]{0,6}$/;
const ALONE_AFTER_RE = /^\\?["'`*_]{0,6}[.。]?(?:[ \t]*\|)?\\?["'}\]]{0,6}[ \t]*$/;
/** A file's name and what separates it from its hash, in a list or a table. No equals sign: that follows a setting's name. */
const FILE_BEFORE_RE = new RegExp(
  String.raw`^[ \t]*(?:(?:[-*+•>|]|\d{1,2}[.)])[ \t]+)?["'\x60*_]{0,6}${FILE_NAME}["'\x60*_]{0,6}[ \t]*[:：|][ \t]*["'\x60*_]{0,6}$`, "i");
const SUM_LINE_BEFORE_RE = /(?:^|["'`])[ \t]*$/;
const SUM_LINE_AFTER_RE = /(?:  | \*)(?:-|(?=[^\s"'`@\\]{0,300}[./])[^\s"'`@\\]{1,300})(?=$|[\s"'`\\])/y;
// Also inside a longer name (`tokenValue`, `TOKENSHA`, `keystore`): only the words listed after it are known to be something else.
const CREDENTIAL_WORD_RE =
  /token(?!i[sz])|kdf|(?<![a-z])[kd]ek(?![a-z])|(?<!mon|don|tur|hoc|joc|whis)key(?!board|stroke|frame|note|word)|secret(?!ar|ion|iv)|password|passwd|passphrase|pwd|bearer|authorization|cookie|credential|hmac|signature|密钥|秘钥|私钥|密码|口令|令牌|凭证|凭据|签名|[加验]签|[认验]证码|[鉴鑒鑑][别別][码碼]|[鉴鑒鑑][权權]|授权码|金[钥鑰]|[密秘私]鑰|密碼|權杖|憑[證據]|簽名|[加驗]簽|[認驗]證碼|授權碼/i;
/** `sig` as a word or a part of a camel case name (`?sig=`, `sigValue`, `hubSig`), not in `SIGTERM`, `sign` or `design`. */
const SIG_WORD_RE = /(?<![A-Za-z])(?:sig(?![a-z])|SIG(?![A-Za-z]))|(?<=[a-z0-9])Sig(?![a-z])/;
/**
 * A short code or a phrase that lets a person in, also inside a longer name (`userPinCode`, `accessCodeHash`): its hash is found by
 * trying them all. `PIN` alone only in capitals, since one also pins an image.
 */
const PIN_RE = /(?<![A-Z])PINs?(?![A-Za-z])|(?:(?<![A-Za-z])[Pp]in|(?<=[a-z0-9])Pin|(?<![A-Z])PIN)[ _-]?(?:[Cc]ode|CODE)(?!c|d|r|base|path|gen)/;
const ACCESS_CODE_RE =
  /(?:access|[2m]fa|recovery|backup|security|verification|one[ _-]?time|activation|invite|invitation)[ _-]?code(?!c|d|r|base|path|gen)|mnemonic|seed[ _-]?phrase|(?:访问|訪問|激活|啟用|动态|動態|恢复|恢復|备份|備份|邀请|邀請)[码碼]|助[记記][词詞]/i;
/** The longest line that is searched for a credential's word. Splitting one into words takes about half a second per million characters. */
const MAX_SEARCHED_LINE = 32_768;
/**
 * The words above, and every other one this package takes for a credential's in a variable's name (`jwt`, `dsn`, `auth`, `DB_PASS`).
 * A line too long to search (a file of data on one line) is taken for one that has such a word, so its hashes are masked.
 */
const namesCredential = (line: string): boolean =>
  line.length > MAX_SEARCHED_LINE || CREDENTIAL_WORD_RE.test(line) || SIG_WORD_RE.test(line) || PIN_RE.test(line) || ACCESS_CODE_RE.test(line)
  || hasCredentialWord(line);
const DIGEST_WORD_RE = /(?<![A-Za-z0-9])(?:sha-?256(?:sum)?|checksum|digest)s?(?![A-Za-z0-9])|校验和|摘要/i;
/** A line that says nothing of the hashes around it: blank, a code fence, the rule under a table's header, or a hash with a name. */
const NEUTRAL_LINE_RE = /^[ \t]*(?:(?:```|~~~)[A-Za-z0-9]{0,20}[ \t]*|\|(?:[ \t]*:?-{1,80}:?[ \t]*\|){1,20}[ \t]*|[A-Fa-f0-9]{64}(?:  | \*)[^\s]{1,300}[ \t]*)?$/;
const HASH_IN_LINE_RE = /(?<![A-Za-z0-9])[A-Fa-f0-9]{64}(?![A-Za-z0-9])/;
/** Whether the line is one of a list or a table of files with their hashes: the next one is introduced by what introduced it. */
function isFileWithHash(line: string): boolean {
  if (line.length > 640) return false;
  const m = HASH_IN_LINE_RE.exec(line);
  return !!m && FILE_BEFORE_RE.test(line.slice(0, m.index)) && ALONE_AFTER_RE.test(line.slice(m.index + 64)) && !namesCredential(line);
}
/**
 * A real line end, or a JSON string's `\n` / `\r`: a transcript is redacted as serialized JSON. Not one in a Windows path (`C:\new\cfg`,
 * or `C:\\new` in JSON): the line would seem to start in the middle of it, and what it says before the path would not be read.
 */
const LINE_BREAK_RE = /[\r\n]|(?<!\\|(?<![A-Za-z0-9])[A-Za-z]:[^\s"]{0,200})\\[rn]/g;
// Vendor token shapes. These are matched by what the value looks like, not by
// the name of the field holding it, which is the only thing that works when a
// credential is stored somewhere unremarkable -- `CONFIG=ghp_...`, a token
// pasted into a comment, a key echoed by a tool. The name-based passes cannot
// see any of those.
//
// Every alternative is anchored on a LEADING \b, and that is not decoration.
// Without it each prefix matched mid-identifier and took the rest of the word
// with it: `sk-` inside `task-management-system` redacted to `ta<redacted>`,
// `hf_` inside `myhf_...` to `my<redacted>`. This pass runs over transcripts
// that are replayed to the model, so a partial match does not mask a secret,
// it silently rewrites the conversation -- the exact failure mode the
// name-based pass was narrowed to stop.
//
// `sk-` is the hard one, and two rounds of generic heuristics failed on it.
// The prefix is two letters, so it occurs inside ordinary hyphenated
// identifiers, and every property tried as a stand-in for "this is a key" has
// an ordinary identifier that satisfies it:
//
//   requirement                          ordinary string that satisfies it
//   a 16+ unbroken run                   sk-internationalization-settings
//   32+ chars with a digit and a capital sk-HTTP2-client-configuration-for-Production
//
// That is not a coincidence to be patched around. Entropy tests on a mixed
// alphabet all have a boundary, and hyphenated English is on the wrong side of
// every boundary low enough to catch a real key.
//
// So `sk-` is matched by its DOCUMENTED prefixes and their documented minimum
// lengths instead of by one generic rule. `sk-ant-api03-` is Anthropic's,
// `sk-proj-` and `sk-svcacct-` are OpenAI's project and service-account forms,
// `sk-live-`/`sk-test-` are the hyphenated Stripe-style spellings. The bare
// legacy form (`sk-` + 48 base64url, no internal separators) is admitted only
// as one unbroken 32+ alphanumeric run containing a digit, which no English
// word reaches -- the longest are around 30 letters and have no digits.
//
// The cost, stated plainly: an undocumented or future `sk-` format whose body
// is separator-dense and under 32 characters is not caught by shape. It is
// still caught by name -- these arrive in `llm_api_key` and in `*_API_KEY`
// vars, which both passes already cover -- and this is the direction to err
// in, because a false positive here is not a masked secret but a hole cut in
// a transcript that gets replayed to the model.
//
// The other rule, and the one that had nothing to do with `sk-`: what the
// pattern CONSUMES must be the whole token, separators included. Writing a
// requirement as the final consumed segment made the match stop at the last
// long run, so `sk-ant-api03-<93>-<6>AA` redacted to `<redacted>-BBBBBBAA` and
// published the key's last eight characters. Partial redaction is the worst
// outcome available: it mangles the text AND it leaks.
const VENDOR_TOKEN_RE = new RegExp([
  "\\bgh[pousr]_[A-Za-z0-9]{16,}",                      // GitHub classic
  "\\bgithub_pat_[A-Za-z0-9_]{20,}",                    // GitHub fine-grained
  "\\bxox[baprs]-[A-Za-z0-9-]{10,}",                    // Slack
  // sk-: documented vendor prefixes with their documented minimum bodies.
  "\\bsk-ant-api03-[A-Za-z0-9_-]{80,}",                 // Anthropic
  "\\bsk-ant-[A-Za-z0-9_-]{40,}",                       // Anthropic, older
  "\\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}",   // OpenAI, base64url
  // Stripe and its siblings are underscore-delimited and their bodies are
  // one unbroken base62 run. Nothing in this class carries word separators,
  // so the body may not either. A dash-delimited `sk-live-...` was a guess at
  // a format no vendor publishes, and it read `sk-live-payment-processing-
  // configuration` as a key; it is gone, left to the legacy rule and the name
  // pass rather than approximated.
  "\\b[rs]k_(?:live|test)_[A-Za-z0-9]{24,}",           // Stripe
  "\\bsk-(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{32,}",        // legacy bare form
  "\\bhf_[A-Za-z0-9]{20,}",                             // Hugging Face
  "\\bAKIA[0-9A-Z]{16}",                                // AWS access key id
  "\\bglpat-[A-Za-z0-9_-]{16,}",                        // GitLab
  "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}", // JWT
].join("|"), "g");
// A URL carrying inline credentials is a password with a hostname attached.
// Only the credential half is replaced so the endpoint stays legible -- knowing
// which host a run talked to is usually the point of the log line.
//
// The userinfo half is `user:password`, and BOTH halves are optional in the
// grammar. `redis://:s3cr3t@host` -- a password with no username -- is the
// spelling Redis and a few managed brokers hand out by default, and requiring
// a username meant that one was not redacted at all. The username is `*` now
// rather than `+`; the colon and the password still have to be there, so a
// bare `scheme://host` is untouched.
//
// The scheme begins where a run of scheme characters begins (the lookbehind), not at
// every letter inside it. Without that, a long run of letters with no `://` after it
// is rescanned from each of its starting positions, which is quadratic: a single line
// of 64 KB of letters took 16 seconds and blocked the event loop for all of them.
//
// The one other place a scheme may begin is straight after a line's own `+` or `-`. Those are
// scheme characters, and a patch marks every added and removed line with one, so a line that BEGINS
// with a URL (`+postgres://app:pw@db/x`, `-git+https://u:pw@host/r.git`) would otherwise read its
// marker as the front of the scheme and go unmasked. The allowance is one position per line (the
// `m` flag makes `^` a line start), so it adds at most one more start per line and stays linear.
const URL_CREDENTIALS_RE = /(?:(?<![a-zA-Z0-9+.-])|(?<=^[+-]))([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/:@]*:[^\s/@]+@/gm;

/**
 * Whether a discrete configuration VALUE looks like a credential on its own.
 *
 * Separate from the passes above, and deliberately not a pass over free text.
 * The regexes above scan prose, so they can only afford shapes with a literal
 * vendor prefix. This one is handed a single env-var value -- one whole field,
 * with a boundary at each end -- and can therefore ask a question prose cannot
 * be asked: does this entire string look like nothing but a password?
 *
 * It exists because the name-based collection in Brain's runtimeSecrets() has
 * a hole it cannot close by itself. `BUILD_CONFIG=P@ssw0rd` is a live
 * credential under a name that reads as configuration, so no name rule sees
 * it, and it carries no vendor prefix, so no shape regex sees it either.
 *
 * The conditions are narrow on purpose, and each one is a value some earlier
 * version of this rule destroyed.
 *
 * A credential candidate must be spelled entirely in the alphabet a password
 * uses, `[A-Za-z0-9._~+@!$%^&*-]`. That single condition rejects most of what
 * goes wrong, because ordinary configuration is not spelled that way: a path
 * or URL has `/`, a command has spaces, and a flag or an assignment has `=`.
 * `-DFoo=Bar1` is a real cmake value and reads as a credential to any rule
 * built on "has a symbol and mixes case"; here the `=` disqualifies it before
 * anything else is asked. `#Aa12Bb34` goes the same way on the `#`.
 *
 * It must then carry a symbol from `[@!$%^&*+~]` specifically -- the ones that
 * appear in passwords and essentially nowhere in configuration. `-`, `.` and
 * `_` are excluded from that set even though they are allowed in the value,
 * because they are how ordinary config spells everything: `Qwen3-8B`,
 * `v1.2.3`, `some.host.internal`.
 *
 * A leading `-` or `+` is flag syntax, never a credential.
 *
 * It must not parse as a familiar structured format. Two get through every
 * character-class rule, because they are built from exactly the characters a
 * password is built from: an email address (`User1@example.com`) and a
 * word-symbol-word pattern (`Foo1.*Bar2`, `Abc1+Def2`, the contents of a
 * REGEX or GLOB variable). Both are recognised by structure rather than by
 * charset -- a domain-shaped tail after an `@`, or symbol-delimited segments
 * that are every one of them a plain word with at most a trailing digit. A
 * real credential fails the second test almost by definition, because its
 * digits fall inside the segments rather than after them: `P@ssw0rd` splits
 * into `P` and `ssw0rd`, and neither is a word with a digit stuck on the end.
 *
 * All three of lower, upper and digit must be present, and at least six
 * DISTINCT characters. The distinct-character floor is the entropy half, and
 * it is what stops a short repeating pattern from qualifying on the strength
 * of one symbol. A real credential that fails it is not left in the clear --
 * it is left to the name-based pass, which is the correct place for a value
 * with no shape.
 *
 * What it deliberately does NOT catch: an all-lowercase value like `hunter2`
 * under an unremarkable name. Nothing distinguishes that from ordinary config,
 * and a rule loose enough to catch it is the rule that deleted model paths out
 * of the transcripts they appeared in. It stays covered by its name (`DB_PASSWORD`) and by
 * the key-name mask, which is where a value with no shape has to be caught.
 *
 * The asymmetry driving all of this: a missed credential here is still caught
 * by name and still masked at the key; a false positive is blind-substituted
 * out of a transcript that gets replayed to the model, and cannot be undone.
 */
const CREDENTIAL_CHARSET_RE = /^[A-Za-z0-9._~+@!$%^&*-]+$/;
const CREDENTIAL_SYMBOL_RE = /[@!$%^&*+~]/;
/** `name@host.tld` -- an address, whatever variable it was found in. */
const EMAIL_SHAPED_RE = /@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
/**
 * A plain word, optionally with digits stuck on the end: `Foo`, `Bar2`.
 *
 * The vowel is what carries the weight. Without it this also swallows
 * `Xk9$mzPl2` -- a password with the same skeleton as `Abc1+Def2` -- and the
 * two are separable only by whether the letter runs read as words at all.
 * Three letters is the floor for the same reason: at two, `aB12+cD34+eF56`
 * reads as a word between versions instead of as the password it is.
 */
const WORD_SEGMENT_RE = /^(?=[A-Za-z]*[AEIOUYaeiouy])[A-Za-z]{3,}[0-9]{0,3}$/;

/** An acronym, with or without a version on it: `SSL`, `AVX2`, `SHA256`. */
const ACRONYM_SEGMENT_RE = /^[A-Z]{2,}[0-9]{0,3}$/;

/**
 * The filler a version or architecture string puts between its words.
 *
 * `x86_64+AVX2` breaks into `x86`, `64`, `AVX2`, and only the last of those
 * is a word by any reading -- which is why a rule asking every segment to be
 * a word rejected the whole string and called an arch triple a password.
 * A bare number, and a short letter run with a version stuck on it (`x86`,
 * `gcc11`), carry nothing on their own, so they are allowed to sit between
 * the words without deciding anything -- the decision is left to the rule
 * that at least one segment must be a real word or acronym.
 *
 * A number may carry a release tag: `12rc1`, `13t`, `0b1`, `2post1`. The tag
 * is a fixed vocabulary rather than any short letter run, and it is matched
 * without regard to case, because PEP 440 normalises `RC`, `Rc` and `rc` to
 * the same thing and all three get typed. It may also stand on its own --
 * SemVer spells the same release `20.0.0-rc.1`, where `rc` is a segment by
 * itself, below the word floor and carrying no digits to make it a version.
 *
 * Naming the tags is what keeps the floor where round 4 put it. Admitting any
 * two-letter segment here would let `aB12+cD34+eF56` back in; admitting `rc`
 * by name does not, because a value still has to contain a real word or
 * acronym somewhere before any of this filler counts for anything.
 */
const RELEASE_TAG = "(?:alpha|beta|pre(?:view)?|post|rev|dev|rc|[abct]|r)";
const VERSION_SEGMENT_RE = new RegExp(
  `^(?:[0-9]{1,4}(?:${RELEASE_TAG}[0-9]{0,3})?|${RELEASE_TAG}|[A-Za-z]{1,4}[0-9]{1,3})$`,
  "i",
);

/**
 * Whether every symbol-delimited piece reads as prose or as a version.
 *
 * `Foo1.*Bar2` and `Abc1+Def2` are patterns, `x86_64+AVX2` and
 * `Node18.20+OpenSSL3` are toolchain strings, and what says so in every case
 * is that taking the symbols out leaves nothing but words, acronyms and
 * numbers. A credential's segments are none of those -- its digits and case
 * changes fall inside them, as in `Xk9$mzPl2` or `Tr0ub4dor&3x`.
 *
 * At least one segment has to be a real word or acronym. Numbers and
 * letter-number pairs are filler, and a value made only of filler --
 * `aB12+cD34+eF56` -- is not a version string, it is a password.
 */
function isProseOrVersion(value: string): boolean {
  const segments = value.split(/[^A-Za-z0-9]+/).filter((seg) => seg.length > 0);
  if (segments.length < 2) return false;
  const isWord = (seg: string) => WORD_SEGMENT_RE.test(seg) || ACRONYM_SEGMENT_RE.test(seg);
  if (!segments.some(isWord)) return false;
  return segments.every((seg) => isWord(seg) || VERSION_SEGMENT_RE.test(seg));
}
/**
 * Whether a value reads as a version or toolchain string.
 *
 * Narrower than the prose exemption above, and deliberately so: `abc-123` is
 * a word beside a number and satisfies that one, but it is also exactly what
 * a short credential looks like, and it is pinned as distinctive elsewhere.
 * What a real version has that `abc-123` does not is digits welded onto a
 * word -- `Node20`, `Python3`, `OpenSSL3`, `AVX2` -- or a release tag naming
 * itself. Requiring one of those keeps the two apart.
 *
 * Exported because the brain filters runtime secrets through a second gate of
 * its own, and a build string has to survive both. One definition here beats
 * two that drift.
 */
export function looksLikeVersionString(value: string): boolean {
  if (!isProseOrVersion(value)) return false;
  const segments = value.split(/[^A-Za-z0-9]+/).filter((seg) => seg.length > 0);
  const versioned = new RegExp(`^(?:[A-Za-z]{2,}[0-9]{1,3}|${RELEASE_TAG}[0-9]{0,3})$`, "i");
  return segments.some((seg) => versioned.test(seg));
}

export function looksLikeCredentialValue(value: string): boolean {
  if (value.length < 8 || value.length > 128) return false;
  if (!CREDENTIAL_CHARSET_RE.test(value)) return false;
  if (!CREDENTIAL_SYMBOL_RE.test(value)) return false;
  if (value.startsWith("-") || value.startsWith("+")) return false;
  if (EMAIL_SHAPED_RE.test(value)) return false;
  if (isProseOrVersion(value)) return false;
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/[0-9]/.test(value)) return false;
  return new Set(value).size >= 6;
}

/**
 * A URI, split far enough to ask whether it carries a credential.
 *
 * Deliberately not `new URL()`: that accepts far more than this needs to
 * admit, normalizes what it parses, and throws on the relative forms a config
 * file is full of. The groups are scheme, authority, path, query, fragment.
 *
 * The path alternative must start with `/`, and that is not cosmetic. Written
 * as a bare `[^?#]*` it overlapped the authority's `[^/?#]*` -- every
 * character either could match, both could match, and a non-matching input
 * made the engine try every split between them. That is quadratic on the
 * length of the input, on a predicate that runs over environment values, and
 * CodeQL is right to call it a denial of service (js/polynomial-redos).
 * Requiring the leading `/` makes the split unambiguous: exactly one place in
 * any input can begin the path.
 *
 * The fragment is CAPTURED rather than skipped. Discarding it read
 * `https://example.invalid/cb#access_token=<token>` as credential-free and
 * left a real token standing in the transcript -- an implicit-flow callback
 * puts the credential after the `#` precisely because that half does not
 * travel to the server, and there is nothing about it that is less of a
 * secret for that.
 */
const URI_RE =
  /^([A-Za-z][A-Za-z0-9+.\-]*):\/\/([^/?#]*)((?:\/[^?#]*)?)(?:\?([^#]*))?(?:#(.*))?$/;

/** `/etc/hosts`, `./build`, `../shared`, `~/.ssh/config`. */
const FS_PATH_RE = /^(?:~|\.{1,2})?\/[^\s]*$/;

/**
 * An unbroken alphanumeric run mixing all three cases of character.
 *
 * looksLikeCredentialValue requires a symbol, which is right for the value of
 * a whole variable and wrong for one component of a path or a query: the
 * separator that would have been the symbol is what split the component off in
 * the first place. `/etc/creds/Xk9mzPl2vQr7TnA4` is a secret filed under a
 * directory, and nothing but this rule sees it.
 *
 * Twelve characters and all three cases, because that is what an ordinary file
 * name is not: `id_ed25519` and `qwen3-8b` have separators, `README` has no
 * digits, `Qwen3-8B` is short. What it costs is the exemption for a path with
 * a long unpunctuated CamelCase-plus-digits component -- such a path stays
 * collected, which is the behaviour that was already there, and this is the
 * side to be wrong on for a rule that decides what NOT to redact.
 */
const OPAQUE_TOKEN_RE =
  /^(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{12,}$/;

function carriesCredential(part: string): boolean {
  return part.length > 0
    && (looksLikeCredentialValue(part) || OPAQUE_TOKEN_RE.test(part));
}

function segmentCarriesCredential(path: string): boolean {
  return path.split("/").some(carriesCredential);
}

/** `%2F` back to `/`, and the raw text when the escaping is malformed. */
function percentDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Enough for a callback URL inside a callback URL, and not enough to recurse. */
const MAX_LOCATOR_DEPTH = 3;

/**
 * Whether one `name=value` pair of a query string or fragment is a credential.
 *
 * The value is percent-decoded first, and that is the whole of the fix for the
 * case this got wrong: `redirect_uri=https%3A%2F%2Fapp.example%2Fcb` is a URL
 * an OAuth client is required to send, and encoded it satisfies every clause
 * of `looksLikeCredentialValue` -- the upper-case letters are the hex digits
 * of `%3A` and `%2F`, and the symbols are the percent signs. It was read as a
 * credential because of its escaping, which is the one property of a string
 * that says nothing at all about whether it is secret.
 *
 * Decoded, a value that is itself a location is judged as one, recursively --
 * a nested callback URL is not a key however deeply it is nested. The
 * recursion terminates because each level takes a strict substring: the inner
 * value begins after a `?` or `#` the outer one had.
 */
function paramCarriesCredential(rawValue: string, depth: number): boolean {
  const value = percentDecode(rawValue);
  if (!value) return false;
  if (depth < MAX_LOCATOR_DEPTH && (URI_RE.test(value) || FS_PATH_RE.test(value))) {
    return !locatorIsCredentialFree(value, depth + 1);
  }
  return carriesCredential(value);
}

/**
 * Whether a query string or fragment carries a credential.
 *
 * Both halves are `name=value&...` in practice -- the implicit OAuth flow
 * returns `access_token=...` in the fragment for the same reason a form posts
 * it in the query -- so both are read the same way. A bare component with no
 * `=` is tested as a value in its own right, which is what a fragment that is
 * just an opaque token looks like.
 */
function paramsCarryCredential(params: string, depth: number): boolean {
  for (const param of params.split(/[&;]/)) {
    if (!param) continue;
    const eq = param.indexOf("=");
    if (eq === -1) {
      if (paramCarriesCredential(param, depth)) return true;
      continue;
    }
    if (isSensitiveKey(param.slice(0, eq))) return true;
    if (paramCarriesCredential(param.slice(eq + 1), depth)) return true;
  }
  return false;
}


/**
 * Whether a value is a location rather than a credential: an endpoint URL or a
 * filesystem path that carries no secret of its own.
 *
 * This exists because of what a credential-shaped NAME does to a harmless
 * value. `TOKEN_ENDPOINT=https://example.invalid/oauth/token` and
 * `SSH_KEY_PATH=/home/user/.ssh/id_ed25519` are both named exactly the way an
 * OAuth client and an SSH config are supposed to name them, and neither value
 * is a secret -- the endpoint is public and the path is where the key lives,
 * not the key. The name pass collected both, and once collected a value is
 * blind-substring-replaced across payloads REPLAYED TO THE MODEL, so every
 * mention of the endpoint and every command naming that path lost the string
 * out of the middle of it. Masking the field would have been free; deleting
 * the path from the transcript is what the agent then resumes without.
 *
 * What is checked, and why each: userinfo in the authority
 * (`postgres://user:pass@host/db`) means the URL IS the credential -- that is
 * the case `database url` is in the pair list for, and it must keep being
 * collected. A query parameter named like a credential, or holding a
 * credential-shaped value, is the same leak with a different spelling -- as is
 * one in the FRAGMENT, which is where the OAuth implicit flow puts the token
 * it returns. And any
 * documented vendor shape anywhere in the string means part of it is a key
 * however the rest reads, so the whole value stays a secret.
 *
 * The predicate answers only "is this worth hunting by substring". The field
 * itself is still masked by name wherever it appears as a field, which is the
 * pass that does not guess.
 */
export function isCredentialFreeLocator(value: string): boolean {
  return locatorIsCredentialFree(value, 0);
}

function locatorIsCredentialFree(value: string, depth: number): boolean {
  if (!value || /\s/.test(value)) return false;
  // A vendor-shaped token anywhere in it: part of this string is a key.
  // 64 hex characters are one here whatever stands before them: `redactSecrets` keeps those its text calls a sha256, and a URL kept
  // as a credential's value (`WEBHOOK_SECRET=https://host/hook?sig=sha256:<hex>`) must still be masked by its exact value.
  if (redactSecrets(value).hits > 0 || value.search(HEX_TOKEN_32B_RE) >= 0) return false;
  const uri = URI_RE.exec(value);
  if (uri) {
    const [, , authority = "", path = "", query, fragment] = uri;
    // `user:pass@host` -- the URL carries its own credentials inline.
    if (authority.includes("@")) return false;
    if (query && paramsCarryCredential(query, depth)) return false;
    if (fragment && paramsCarryCredential(fragment, depth)) return false;
    return !segmentCarriesCredential(percentDecode(path));
  }
  if (FS_PATH_RE.test(value)) return !segmentCarriesCredential(value);
  return false;
}

/**
 * Whether the value is a URI (`scheme://...`) that carries a credential: inline user information, a credential in its
 * query or fragment, a vendor-shaped token anywhere in it, or a path segment that is one. A value that is not a URI is not
 * judged here. The same question {@link isCredentialFreeLocator} asks, put the other way round and for URIs only, for a caller
 * that has to tell an endpoint from a connection string (`https://store.example/api` from `mongodb://user:secret@host/db`).
 */
export function isCredentialBearingUri(value: string): boolean {
  // `jdbc:postgresql://...` wraps a URI in a scheme of its own: the URI inside is what is asked about.
  const uri = URI_RE.exec(WRAPPED_URI_RE.exec(value)?.[1] ?? value);
  if (!uri) return false;
  if (!locatorIsCredentialFree(uri[0], 0)) return true;
  // The names of the parameters, read as a person writes the name of a variable (`db_pass`, `psk`), which the rule for the fields of
  // a payload that locatorIsCredentialFree applies does not read.
  for (const params of [uri[4], uri[5]]) {
    for (const param of (params ?? "").split(/[&;]/)) {
      const eq = param.indexOf("=");
      if (eq > 0 && isCredentialName(percentDecode(param.slice(0, eq)))) return true;
    }
  }
  return false;
}

/** `scheme:other://...`: a URI inside another scheme, as a JDBC URL is. Group 1 is the inner URI. */
const WRAPPED_URI_RE = /^[A-Za-z][A-Za-z0-9+.\-]*:(?=[A-Za-z][A-Za-z0-9+.\-]*:\/\/)(.*)$/;

/**
 * Whether the 64 hex characters at an offset of `text` are written as a digest, asked at offsets that only grow: each line
 * is found and searched a fixed number of times, so many hashes on one long line cost its length.
 */
function digestFinder(text: string): (at: number) => boolean {
  let start = 0;
  let end = -1;
  let next = 0;
  let credential = false;
  let digest = false;
  let named = false;
  // The line that introduces the current one, and what it names.
  let introducer = "";
  let above = "";
  let introduced = false;
  let introducedByName = false;
  let introducedAsNext = false;
  // It ends as a table's row, and a table's rule stands under it.
  let inHeader = false;
  let ruled = false;
  let underCredential = false;
  return (at) => {
    if (at > end) {
      const known = introducer;
      const knownAbove = above;
      while (at > end) {
        const last = text.slice(start, Math.max(start, end));
        if (TABLE_RULE_RE.test(last)) ruled = true;
        else if (!NEUTRAL_LINE_RE.test(last) && !isFileWithHash(last)) {
          above = introducer;
          introducer = last;
          ruled = false;
        }
        start = next;
        LINE_BREAK_RE.lastIndex = start;
        const m = LINE_BREAK_RE.exec(text);
        end = m ? m.index : text.length;
        next = m ? m.index + m[0].length : text.length;
      }
      if (introducer !== known || above !== knownAbove) {
        introduced = DIGEST_WORD_RE.test(introducer);
        introducedByName = SHA256_WORD_RE.test(introducer);
        inHeader = ROW_END_RE.test(introducer);
        introducedAsNext = introducedByName && introducer.length <= MAX_SEARCHED_LINE && ENDS_NAMING_SHA256_RE.test(introducer)
          && (inHeader || VALUE_FOLLOWS_RE.test(introducer)) && !COMMENT_RE.test(introducer)
          && !(NESTED_RE.test(introducer) && namesCredential(above));
        underCredential = namesCredential(introducer);
      }
      const line = text.slice(start, end);
      credential = namesCredential(line);
      digest = DIGEST_WORD_RE.test(line);
      named = introducedByName || SHA256_WORD_RE.test(line);
    }
    if (credential || underCredential) return false;
    const before = text.slice(Math.max(start, at - 300), at);
    if (DIGEST_LABEL_RE.test(before) || (named && CHINESE_DIGEST_LABEL_RE.test(before))) return true;
    if (introducedAsNext && (ruled || !inHeader) && at - start < 300 && end - at <= 128 && (ALONE_BEFORE_RE.test(before) || FILE_BEFORE_RE.test(before))
      && ALONE_AFTER_RE.test(text.slice(at + 64, end))) return true;
    if (!digest && !introduced) return false;
    SUM_LINE_AFTER_RE.lastIndex = at + 64;
    return SUM_LINE_BEFORE_RE.test(before) && SUM_LINE_AFTER_RE.test(text);
  };
}

export interface RedactResult {
  text: string;
  hits: number;
}

/**
 * Replace secret-shaped literals in `text` with `<redacted>`.
 *
 * Pass `extraSecrets` (e.g. the run's internal_token) to also redact the exact
 * value — useful when the caller knows its own credential and wants to defend
 * against unconventional formats the regex catalogue missed. They are masked
 * before the patterns run, so a pattern matching part of one cannot leave the
 * rest of it in the text.
 */
export function redactSecrets(text: string, extraSecrets: string[] = []): RedactResult {
  if (!text) return { text: "", hits: 0 };
  let hits = 0;
  let out = text;
  // The exact values first: a pattern below that rewrites one piece of a known
  // value (a hex token inside a JSON blob, a URL's `user:pass@`) leaves the rest
  // of it unmatchable, and the rest -- another field, the host -- goes out as is.
  for (const secret of extraSecrets) {
    if (!secret || secret.length < 16) continue;
    // Use string-replace with global semantics; avoid regex special-char issues.
    let from = 0;
    while ((from = out.indexOf(secret, from)) !== -1) {
      hits += 1;
      out = out.slice(0, from) + "<redacted>" + out.slice(from + secret.length);
      from += "<redacted>".length;
    }
  }
  out = out.replace(TOKEN_LITERAL_RE, (_, prefix) => {
    hits += 1;
    return `${prefix}<redacted>`;
  });
  out = out.replace(BEARER_RE, (_, prefix) => {
    hits += 1;
    return `${prefix}<redacted>`;
  });
  out = out.replace(X_API_KEY_RE, (_, prefix) => {
    hits += 1;
    return `${prefix}<redacted>`;
  });
  const isDigest = digestFinder(out);
  out = out.replace(HEX_TOKEN_32B_RE, (hex: string, at: number) => {
    if (isDigest(at)) return hex;
    hits += 1;
    return "<redacted>";
  });
  out = out.replace(VENDOR_TOKEN_RE, () => {
    hits += 1;
    return "<redacted>";
  });
  out = out.replace(URL_CREDENTIALS_RE, (_, scheme) => {
    hits += 1;
    return `${scheme}<redacted>@`;
  });
  return { text: out, hits };
}

/**
 * Where a value written after a credential's name starts in a log line: `PASSWORD=`, `"api_key": "`, `Authorization: `, also
 * inside a JSON string (`\\"token\\": \\"`), and a command line's option (`--password=...`, `--db-password ...`). The name
 * starts where a name can (not inside another one; after a JSON string's `\\n`, `\\r` or `\\t`; after one or two dashes that start
 * an option) and is judged by `isSensitiveKey`; an auth scheme (`Bearer`, `Basic`, `Token`) after it is kept and the value after the
 * scheme is masked, quoted or not. Where the value ends is `NamedValueEnds`'s to find: a quoted value runs to its
 * closing quote, spaces and all, so `"password": "correct horse battery staple"` goes whole.
 */
const NAMED_VALUE_START_RE = /(?:(?<![A-Za-z0-9_.\\-])|(?<=\\[nrt])|(?<=(?:^|[^A-Za-z0-9_.\\-])-{1,2}))(\\["']|["']?)([A-Za-z_][A-Za-z0-9_.-]{0,63})\1([ \t]*[:=][ \t]*|(?<=(?:^|[^A-Za-z0-9_.\\-])-{1,2}[A-Za-z_][A-Za-z0-9_.-]{0,63})[ \t]+)((?:[Bb]asic|[Bb]earer|[Tt]oken)\s+)?(\\["']|["']?)/g;
/** What ends a JSON scalar (a number, `true`, `false`, `null`) after a quoted key: the next member, or the object or array closing. */
const JSON_SCALAR_END = /[,}\]]/;
const JSON_SCALAR_RE = /^(?:-?\d[\d.eE+-]*|true|false|null)$/;

/**
 * Which string each name of a text is in, read forward once: `closeQuoteAt(i)` for `i` that never decreases. Counted per line
 * from the quotes before the name: a line starts outside any string after a real line end, and inside a JSON string after that
 * string's `\n` / `\r` (an odd run of backslashes before `n` or `r`). A `"` after an even run of backslashes opens or closes a
 * string at the top level; a `\"` (one more than a multiple of four) opens or closes one inside a JSON string. A single quote is
 * not counted: in prose it is an apostrophe.
 */
class LineTracker {
  private at = 0;
  /** 0 outside any string, 1 inside a `"` string, 2 inside a `\"` string within it. */
  private level = 0;
  /** The backslashes right before `at`. */
  private run = 0;

  constructor(private readonly text: string) {}

  /** The quote that closes the string a name starting at `i` is in: empty when it is in none, `"`, or `\"`. */
  closeQuoteAt(i: number): string {
    const t = this.text;
    for (; this.at < i; this.at += 1) {
      const c = t[this.at];
      if (c === "\n" || c === "\r") {
        this.level = 0;
      } else if (c === "\\") {
        this.run += 1;
        continue;
      } else if ((c === "n" || c === "r") && this.run % 2 === 1) {
        this.level = 1;
      } else if (c === '"') {
        if (this.run % 2 === 0) this.level = this.level === 0 ? 1 : 0;
        else if (this.run % 4 === 1 && this.level > 0) this.level = this.level === 1 ? 2 : 1;
      }
      this.run = 0;
    }
    return this.level === 0 ? "" : this.level === 1 ? '"' : '\\"';
  }
}

/**
 * The first index at or after `from` where `at(i)` holds (the text's length when none does), for `from` that never decreases:
 * an answer found from an earlier `from` stands for every later one up to it, so the whole text is scanned at most once.
 */
function forwardFinder(length: number, at: (i: number) => boolean): (from: number) => number {
  let scannedFrom = -1;
  let found = -1;
  return (from) => {
    if (from >= scannedFrom && from <= found) return found;
    let i = from;
    while (i < length && !at(i)) i += 1;
    scannedFrom = from;
    found = i;
    return i;
  };
}

/**
 * Where each named value in one text ends, asked in the order the values start. A quoted value (`"`, `'`, or `\"`, `\'` inside a
 * JSON string) ends at its closing quote before the line's real end: a quote escaped inside it is part of it (an even run of
 * backslashes before the quote at the top level; one more than a multiple of four inside a JSON string, where the value's own
 * escaped quote is `\\\"`). Without a closing quote it ends at the line's end, where a JSON string's `\n` counts as one.
 *
 * An unquoted value runs to its line's end, or, when its name is inside a string (`LineTracker`: the first line of a log in a
 * JSON answer, any line of one, a message in quotes), to that string's closing quote if it comes first. No separator or bracket
 * ends it: a generated password holds `&`, `;`, `,`, `)`, `}` and `>` as often as letters, and an `env` line has no structure
 * after `=`; what follows a credential on its line goes with it. One exception, exact for JSON: after a quoted key, a number,
 * `true`, `false` or `null` ends at the next `,`, `}` or `]`. Trailing spaces are not the value's. Each question is answered
 * from scans that only move forward, so a log of any shape costs its length.
 */
class NamedValueEnds {
  private readonly realLineEnd: (from: number) => number;
  private readonly lineEnd: (from: number) => number;
  private readonly scalarEnd: (from: number) => number;
  private readonly closers = new Map<string, (from: number) => number>();

  constructor(private readonly text: string) {
    const t = text;
    // A JSON string's line break, `\n`, or a string's within it, `\\n`: from the first backslash of the run, so none is left over.
    const escapedBreak = (i: number) => {
      if (t[i] !== "\\" || t[i - 1] === "\\") return false;
      let j = i;
      while (t[j] === "\\") j += 1;
      return t[j] === "n" || t[j] === "r";
    };
    this.realLineEnd = forwardFinder(t.length, (i) => t[i] === "\n" || t[i] === "\r");
    this.lineEnd = forwardFinder(t.length, (i) => t[i] === "\n" || t[i] === "\r" || escapedBreak(i));
    this.scalarEnd = forwardFinder(t.length, (i) => JSON_SCALAR_END.test(t[i]));
  }

  /** The closing quote of this kind at or after `from`: the index its delimiter starts at. */
  private closer(quote: string): (from: number) => number {
    let find = this.closers.get(quote);
    if (!find) {
      const t = this.text;
      const mark = quote[quote.length - 1];
      const nested = quote.length === 2;
      find = forwardFinder(t.length, (i) => {
        if (t[i] !== mark) return false;
        let b = 0;
        while (i - b - 1 >= 0 && t[i - b - 1] === "\\") b += 1;
        return nested ? b % 4 === 1 : b % 2 === 0;
      });
      this.closers.set(quote, find);
    }
    return find;
  }

  /**
   * The end (exclusive) of the value starting at `from`, opened by `quote` (empty, or a quote with its escape), after a name that
   * was quoted (`keyQuoted`) and is inside the string `closeQuote` closes (empty: none).
   */
  end(from: number, quote: string, keyQuoted: boolean, closeQuote: string): number {
    const t = this.text;
    let end: number;
    if (/["']$/.test(quote)) {
      const mark = this.closer(quote)(from);
      const close = quote.length === 2 ? mark - 1 : mark;
      if (mark < t.length && close >= from && mark < this.realLineEnd(from)) return close;
      end = this.lineEnd(from);
    } else {
      end = this.lineEnd(from);
      if (closeQuote) {
        const mark = this.closer(closeQuote)(from);
        end = Math.min(end, closeQuote.length === 2 && mark < t.length ? mark - 1 : mark);
      }
      if (keyQuoted) {
        const scalar = Math.min(end, this.scalarEnd(from));
        if (JSON_SCALAR_RE.test(t.slice(from, scalar).trim())) end = scalar;
      }
    }
    while (end > from && /\s/.test(t[end - 1])) end -= 1;
    return end;
  }
}

/** Values a credential's name is followed by that are not a credential: a switch, a placeholder, a mask. */
const NOT_A_VALUE_RE = /^(?:true|false|null|none|nil|undefined|enabled|disabled|yes|no|on|off|required|optional|\*+|x+|\.+)$/i;
/**
 * An armored private key's BEGIN or END line, with its label (`RSA `, `EC `, `OPENSSH `, `ENCRYPTED `, or none) and, for an
 * OpenPGP key, ` BLOCK`.
 */
const PRIVATE_KEY_LINE_RE = /-----(BEGIN|END) ([A-Z0-9 ]{0,32})PRIVATE KEY( BLOCK)?-----/g;
/** A line's last word when it can be a key's base64 (or a path made of the same characters), and what stands before it. */
const KEY_TAIL_RE = /(?:^|[\s"'`:=,([{])([A-Za-z0-9+/]+={0,2})$/;
/** The base64 run that ends right where an END line starts, on the same line. */
const KEY_TOUCHING_END_RE = /[A-Za-z0-9+/]+={0,2}$/;
/** An armored key's own header lines (an encrypted PEM's, an OpenPGP key's). */
const PEM_HEADER_RE = /^\s*(?:Proc-Type|DEK-Info|Comment|Version|Hash):/;
/** A body line far from the END line counts as key material only if its base64 word is this long (a PEM line is 64). */
const KEY_WORD_MIN = 16;

/**
 * Where the masking of a key whose BEGIN line is not in the text (a log read from its tail) starts, for an END line at `endAt`
 * with nothing to keep masked before `floor`. It walks back from the END line over the lines that hold the key: lines that end in
 * a base64 word (any word for the first line above the END line, which may be a key's short last line; further up, a line that
 * is nothing else, or one whose word has KEY_WORD_MIN characters, so a log prefix such as a timestamp before each line is
 * allowed), the key's header lines, and blank lines between them. Lines are real lines or a JSON string's `\n` / `\r` ones. The
 * masking starts at the base64 word of the highest such line, so what stands before it on that line (`{"logs": "`, a timestamp)
 * is kept. When no line above the END line is key material, it starts at `floor`: what is kept before an END line is never a
 * key's body.
 */
function orphanKeyStart(text: string, endAt: number, floor: number): number {
  /** Where the line that ends at `end` starts, and where the line before it ends (-1 when this line starts at `floor`). */
  const lineStartOf = (end: number): { start: number; prev: number } => {
    for (let i = end; i > floor; i -= 1) {
      const c = text[i - 1];
      if (c === "\n" || c === "\r") return { start: i, prev: i - 1 };
      if ((c === "n" || c === "r") && i - 2 >= floor && text[i - 2] === "\\") return { start: i, prev: i - 2 };
    }
    return { start: floor, prev: -1 };
  };
  let { start, prev } = lineStartOf(endAt);
  let from = -1;
  const touching = KEY_TOUCHING_END_RE.exec(text.slice(start, endAt));
  if (touching) from = start + touching.index;
  let nearest = true;
  while (prev >= 0) {
    const end = prev;
    ({ start, prev } = lineStartOf(end));
    const line = text.slice(start, end).trimEnd();
    if (!line) continue;
    if (PEM_HEADER_RE.test(line)) {
      from = start;
      nearest = false;
      continue;
    }
    const m = KEY_TAIL_RE.exec(line);
    if (!m) break;
    const word = m[1];
    if (!nearest && word.length < KEY_WORD_MIN && line.trimStart() !== word) break;
    from = start + m.index + m[0].length - word.length;
    nearest = false;
  }
  return from < 0 ? floor : from;
}

/**
 * Armored private keys, each to its END line; their lines may be real line ends or a JSON string's `\n`. One without its END line
 * (a log cut inside it) is masked to the end of the text; one without its BEGIN line (a log read from its tail) from where its
 * body starts (`orphanKeyStart`). Each line is searched past the previous key's end, so the text is read once.
 */
function maskPrivateKeys(text: string): { text: string; hits: number } {
  let out = "";
  let kept = 0;
  let hits = 0;
  PRIVATE_KEY_LINE_RE.lastIndex = 0;
  for (let m = PRIVATE_KEY_LINE_RE.exec(text); m; m = PRIVATE_KEY_LINE_RE.exec(text)) {
    const [line, kind, label, block = ""] = m;
    hits += 1;
    if (kind === "BEGIN") {
      const endLine = `-----END ${label}PRIVATE KEY${block}-----`;
      const at = text.indexOf(endLine, m.index + line.length);
      out += `${text.slice(kept, m.index)}<redacted private key>`;
      if (at < 0) return { text: out, hits };
      kept = at + endLine.length;
    } else {
      out += `${text.slice(kept, orphanKeyStart(text, m.index, kept))}<redacted private key>`;
      kept = m.index + line.length;
    }
    PRIVATE_KEY_LINE_RE.lastIndex = kept;
  }
  return { text: out + text.slice(kept), hits };
}

/** Space in a spec dump: real, or a JSON string's escaped line ends and tabs. */
const SP = String.raw`(?:\s|\\[nrt])*`;
/**
 * A Kubernetes container's environment variable as a spec dump prints it, `{"name": "DB_PASSWORD", "value": "..."}` (also inside a
 * JSON string), and `- name: DB_PASSWORD` with `value: ...` on the next line: the credential's name is a value here, not a key,
 * so the named-value pass does not see it.
 */
const ENV_PAIR_JSON_RE = new RegExp(String.raw`(\\?")name\1${SP}:${SP}\1([A-Za-z_][A-Za-z0-9_.-]{0,63})\1${SP},${SP}\1value\1${SP}:${SP}(\1)`, "g");
const ENV_PAIR_YAML_RE = /(?:^|\n|\r|\\n|\\r)[ \t]*(?:-[ \t]+)?name:[ \t]*(\\?["']?)([A-Za-z_][A-Za-z0-9_.-]{0,63})\1[ \t]*(\r?\n|(?:\\r)?\\n)[ \t]*value:[ \t]*(\\?["']?)/g;

/** The values of Kubernetes environment variables whose name is a credential's (`ENV_PAIR_*_RE`). */
function maskEnvPairs(text: string): { text: string; hits: number } {
  type Pair = { from: number; quote: string; keyQuoted: boolean; closeQuote: string };
  const pairs: Pair[] = [];
  ENV_PAIR_JSON_RE.lastIndex = 0;
  for (let m = ENV_PAIR_JSON_RE.exec(text); m; m = ENV_PAIR_JSON_RE.exec(text)) {
    if (isSensitiveKey(m[2])) pairs.push({ from: m.index + m[0].length, quote: m[3], keyQuoted: true, closeQuote: "" });
  }
  ENV_PAIR_YAML_RE.lastIndex = 0;
  for (let m = ENV_PAIR_YAML_RE.exec(text); m; m = ENV_PAIR_YAML_RE.exec(text)) {
    if (isSensitiveKey(m[2])) {
      pairs.push({ from: m.index + m[0].length, quote: m[4], keyQuoted: false, closeQuote: m[3].startsWith("\\") ? '"' : "" });
    }
  }
  if (!pairs.length) return { text, hits: 0 };
  pairs.sort((a, b) => a.from - b.from);
  const ends = new NamedValueEnds(text);
  let out = "";
  let kept = 0;
  let hits = 0;
  for (const p of pairs) {
    if (p.from < kept) continue;
    const end = ends.end(p.from, p.quote, p.keyQuoted, p.closeQuote);
    const value = text.slice(p.from, end);
    if (!value || NOT_A_VALUE_RE.test(value)) continue;
    hits += 1;
    out += `${text.slice(kept, p.from)}<redacted>`;
    kept = end;
  }
  return { text: out + text.slice(kept), hits };
}

/**
 * `redactSecrets`, and then what a log carries that a transcript pass does not mask: a value written after a credential's name
 * (`DB_PASSWORD=...`, `"api_key": "..."`), a Kubernetes environment variable named like a credential, and an armored private key.
 * For text a log read returned, before a model sees it (an assistant's router reads logs with `ExecuteRequest.log_reads`): a job
 * prints its environment and its configuration, and names are the one thing such a value carries. Not for transcripts: there
 * `token = getToken()` and `password: required` are code and prose, and the name pass is the one `redactSecrets` keeps out of free
 * text on purpose.
 */
export function redactLogSecrets(text: string, extraSecrets: string[] = []): RedactResult {
  const first = redactSecrets(text, extraSecrets);
  const keys = maskPrivateKeys(first.text);
  let hits = first.hits + keys.hits;
  const out = keys.text;
  const ends = new NamedValueEnds(out);
  const lines = new LineTracker(out);
  let masked = "";
  let kept = 0;
  NAMED_VALUE_START_RE.lastIndex = 0;
  for (let m = NAMED_VALUE_START_RE.exec(out); m; m = NAMED_VALUE_START_RE.exec(out)) {
    const [start, q1, name, sep, scheme = "", q2] = m;
    if (!isSensitiveKey(name)) continue;
    const from = m.index + start.length;
    // `"env": [...]`, `"auth": {...}`: a structure, whose own entries are judged by their own names.
    if (!q2 && !scheme && sep.includes(":") && (out[from] === "[" || out[from] === "{")) continue;
    const end = ends.end(from, q2, q1 !== "", lines.closeQuoteAt(m.index));
    const value = out.slice(from, end);
    // Any value but a switch or a placeholder, however short: `password=abc` is a credential too.
    if (!value || NOT_A_VALUE_RE.test(value)) continue;
    hits += 1;
    masked += `${out.slice(kept, m.index)}${q1}${name}${q1}${sep}${scheme}${q2}<redacted>`;
    kept = end;
    NAMED_VALUE_START_RE.lastIndex = end;
  }
  const pairs = maskEnvPairs(masked + out.slice(kept));
  return { text: pairs.text, hits: hits + pairs.hits };
}

/**
 * Redact `text`, then truncate it to `max` characters for logging.
 *
 * The order is the point. Truncating first can cut a secret in half, leaving a
 * fragment that no longer matches the catalogue and so survives redaction —
 * still plenty to leak. Redacting first means a secret straddling the cut is
 * replaced before the cut happens.
 *
 * Only a bounded window is scanned, since callers pass values as large as a
 * whole file read. The window is `max` plus a margin wider than any secret
 * shape here, so a secret starting before the cut is still matched whole.
 */
export function safePreview(text: string, max: number): string {
  if (!text) return "";
  const MARGIN = 512;
  const window = text.length > max + MARGIN ? text.slice(0, max + MARGIN) : text;
  const redacted = redactSecrets(window).text;
  return redacted.length > max ? `${redacted.slice(0, max)}…` : redacted;
}

export interface ScanHit {
  category:
    | "token_literal" | "bearer" | "x_api_key" | "raw_hex_32" | "explicit_secret"
    | "vendor_token" | "url_credentials";
  excerpt: string;
}

/**
 * Non-destructive scan. Returns first hit or null. Used by Brain archive to
 * detect secret leaks BEFORE uploading a tarball; on hit we short-circuit
 * the upload and bubble up failure_reason='secret_leak_detected'.
 *
 * `knownSecrets` should include the current run's internal_token so a stray
 * occurrence of that exact value (regardless of context) is caught.
 */
export function scanForSecretLeak(text: string, knownSecrets: string[] = []): ScanHit | null {
  if (!text) return null;
  for (const secret of knownSecrets) {
    if (!secret || secret.length < 16) continue;
    const idx = text.indexOf(secret);
    if (idx !== -1) {
      return {
        category: "explicit_secret",
        excerpt: text.slice(Math.max(0, idx - 16), idx + secret.length + 16),
      };
    }
  }
  const checks: Array<[RegExp, ScanHit["category"]]> = [
    [TOKEN_LITERAL_RE, "token_literal"],
    [BEARER_RE, "bearer"],
    [X_API_KEY_RE, "x_api_key"],
    // The shape catalogue, scanned for the same reason it is redacted: these
    // are the credentials stored somewhere unremarkable, which is exactly the
    // kind that reaches an archive tarball. This file's own header promises
    // the two functions work off one catalogue, and a shape added only to the
    // redactor quietly breaks that -- the upload would be waved through
    // carrying a token the redactor two layers up would have masked.
    [VENDOR_TOKEN_RE, "vendor_token"],
    [URL_CREDENTIALS_RE, "url_credentials"],
    // raw 32B hex is noisy; only match alongside an explicit token name to
    // avoid false-positives on legitimate hash dumps. Skip in scan.
  ];
  for (const [re, category] of checks) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) {
      const idx = m.index ?? 0;
      return {
        category,
        excerpt: text.slice(Math.max(0, idx - 16), idx + (m[0]?.length ?? 0) + 16),
      };
    }
  }
  return null;
}
