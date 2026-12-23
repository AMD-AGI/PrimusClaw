# Platform defaults

A deployment can mount a fixed set of skills and MCP servers into **every** chat,
plain chats included, without the user selecting anything. Everything is off by
default; with `PLATFORM_DEFAULTS_FILE` unset, chats are built exactly as before.

## Brain settings

| Variable | Default | Effect |
|---|---|---|
| `PLATFORM_DEFAULTS_FILE` | unset | Path to the defaults file below. Unset, missing, unreadable or malformed means "not enabled" (a malformed file is logged and counted, and never fails a chat). Re-read when its mtime changes. |
| `PROGRESSIVE_SKILLS_ENABLED` | `false` | Whether the file's `skills` apply. Off: only its `mcp_servers` are mounted and no skill is fetched. Also decides how a plugin's skills reach the prompt: on, they are listed by name and description like the defaults; off, every SKILL.md body is inlined. |
| `SKILL_CACHE_MAX_BYTES` | `67108864` (64 MiB) | Budget for the downloaded skill files Brain keeps in memory between turns (plugin skills and `tool_ids` skills; not the platform default skills, which are staged separately). A held skill is charged its content bytes plus 256 B per file and 1 KiB per skill, so even empty skills have a price. `0` turns the cache off and every turn downloads every skill. See "Skill cache". |

## The file

```json
{
  "skills": [
    { "tool_id": 123 },
    { "tool_id": 124, "name": "optional-directory-name" }
  ],
  "mcp_servers": {
    "example": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "token": "<SAFE_API_KEY>"
    }
  }
}
```

- `skills` reference **marketplace tool ids** (type `skill`). Array order is the
  order in the prompt. `name` overrides the directory name under `.skills/`; it
  must match `[A-Za-z0-9][A-Za-z0-9._-]*`.
- `mcp_servers` has the same schema as a request's `mcp_servers`. A server needs a
  `token` (or `api_key`); Brain sends it as `Authorization: Bearer <token>`, and
  extra `headers` are merged on top. `<SAFE_API_KEY>` is replaced inside Brain
  with the calling user's own key, so `"token": "<SAFE_API_KEY>"` authenticates
  as the caller. A server without a token (or `audience`, below) is rejected at
  connect time.
- `audience` and `scope` (optional, this file only) call a server as the session's
  user instead of with a token: Brain exchanges (RFC 8693) a short-lived token
  for the user at primus-identity, with that audience and scope, and sends it as
  the bearer. Such a server must have a `url` and no `token`, `api_key` or
  `Authorization` header; a `scope` without an `audience` is ignored. It needs
  the identity client on Brain (`IDENTITY_CLIENT_ENABLED`), that client allowed
  the audience and scope at primus-identity, and a binding of each user to that
  client: a user without one is told that access is not set up, and gets no tools
  from the server. The fields are dropped from a request's, a `tool_ids` tool's
  and a plugin's servers. Only a turn that takes these defaults uses it: a router
  turn skips them, and in a worker turn a plugin server of the same name replaces
  the entry. Moving an entry from `<SAFE_API_KEY>` to `audience` also removes its
  origin from the hosts a plugin may send `<SAFE_API_KEY>` to (below).
- `mcp_env_allow` (optional) lists the Brain environment names this file's
  `mcp_servers` may use as `<NAME>` placeholders, e.g. `["EXAMPLE_MCP_TOKEN"]`.
  Only this file can read the Brain's environment: a server from a request, a
  `tool_ids` tool or a plugin gets `<SAFE_API_KEY>` and an empty string for any
  other name. An unlisted name expands to an empty string here too. A `tool_ids`
  or plugin server gets `<SAFE_API_KEY>` only when its URL's host is listed in
  the Brain's `MCP_PLATFORM_KEY_ALLOWED_HOSTS` (comma separated), or, in a run
  given these defaults, when its URL has the origin (scheme, host and port) of
  one of this file's servers that sends `<SAFE_API_KEY>` in its URL, its token
  (unless its own `Authorization` header replaces it) or a header value. Elsewhere the placeholder expands to an empty string, the server then
  fails to authenticate, and Brain logs `mcp.placeholder_withheld_untrusted_host`
  with the host to list.

Mount order, lowest priority first: platform defaults, request `mcp_servers`,
`tool_ids`, plugin. A skill the request already supplies (plugin, local, or
`tool_ids`) under the same name wins over the default; a plugin skill is then
listed like any other plugin skill (see below), a local or `tool_ids` skill stays
fully inlined.

**A session that acts as a user is given none of the defaults.** A run whose request
carries `withhold_sandbox_keys` (a session with `config.acting_as`, see
`github-review.md`) reads text that strangers wrote, and a default MCP server whose token
is `<SAFE_API_KEY>` is called with the requester's own key, so one of its tools is the
requester's access in the hands of that text; a default skill steers the model towards
it. Such a run has no default MCP server and no default skill (none is listed in the
prompt or fetched from the marketplace), and what it is offered is what its own request
carries: the review tools the API adds for such a session, and a `mcp_servers`,
`tool_ids` or plugin that the request itself names. This holds for every run Brain makes
for the session (a message, a turn claimed from the queue, a task of a DAG, a sub-agent,
which starts from its parent's tools). Every other session is given the defaults as before.

## How skills load (progressive disclosure)

The prompt carries one line per default skill: name and a one-line description
(from the SKILL.md frontmatter `description`, else the first body paragraph,
capped at 300 characters). The body is **not** in the prompt. The model loads a
skill with the `load_skill` tool (`name`, and optionally `file` for one of the
skill's other text files). Brain answers it from its own staged copy: a skill is
instructions for the model, so reading one never starts a sandbox, and a turn
that only loads skills and calls MCP tools runs without one. The SKILL.md comes
back with a footer listing the skill's other files and where its scripts run.

A file longer than 16000 characters comes in parts. Each part ends at a line
break where it can, and one that is not the last says so and gives the `offset`
to pass to `load_skill` for the next; the footer comes with the last part of a
SKILL.md. `load_skill` is exempt from the generic 6000-character tool-result cap
(head 4000 plus tail 1500, with advice to re-run with `head`/`tail`/`grep`,
which for a skill means `read` or `bash` and so a sandbox): a part, its footer
(at most 100 paths of at most 120 characters, the rest counted) and the notices
fit a bound of its own, and a skill of any length is read through `load_skill`
alone. A skill name is at most 255 characters (the name repeats in those notices,
and a longer one could not be a directory in the sandbox); `load_skill` refuses
a longer one.

The sandbox is for running commands. The skill directory is written into it the
first time a sandbox tool call names `.skills`, immediately before that call
(supporting files and scripts included), so `bash python3
/workspace/.skills/<name>/scripts/x.py` finds the script. A chat that never runs
a skill's script never writes one and never starts a sandbox on its account.
`load_skill` is offered only when the prompt lists skills, is part of the
read-only set (plan mode, the `readonly` and `explore` sub-agents) and is subject
to `tools_allowlist` like any other tool. A model that reads `.skills/...` with
`read` or `bash` anyway still gets the file, from the sandbox, written first.

A run whose `tools_allowlist` does not name `load_skill` (any list written before
the tool existed, for example `["read", "bash", "mcp__x__*"]`) is not offered it,
and the router refuses it. Such a run gets the skill hint from before the tool
instead: each list line ends with `[read <skills dir>/<name>/SKILL.md]`, and the
model is told to read SKILL.md with the `read` tool. So are the sub-agent
skill-read refusal's advice (it names `read`, not `load_skill`) and the size the
list may take (the path is part of each line). Its skills stay readable, at the
cost they had before: the read starts a sandbox. Add `load_skill` to the list to
get the sandbox-free load. `load_skill` is in the default `HITL_AUTO_ALLOW`, next
to `read`, so enabling HITL does not ask for approval to load a skill.

Limits: 50 entries and 8000 characters of list; further default skills are
summarized as "N more skills not listed". Keep SKILL.md short (about 300 lines)
and move detail into files next to it, which the agent reads only when SKILL.md
points to them. `tool_ids` skills are looked up and downloaded through the same
resolver and base URL and stay inlined.

### Plugin skills

With `PROGRESSIVE_SKILLS_ENABLED=true`, a plugin's skills use the same list and
the same `load_skill` tool and on-demand sandbox write instead of inlining every
SKILL.md body. A plugin skill
the capped list has no room for stays inlined, so no skill is ever neither listed
nor contained in the prompt. With the flag off, plugin skills are inlined as
before.

Independently of the flag, a plugin's skill files are written into the sandbox on
the first sandbox call that names `.skills` (immediately before it, supporting
files included), and a plugin without a hooks-type tool starts no sandbox at the
start of a turn: a turn that only calls MCP tools never opens one. A plugin with a
hooks tool keeps its sandbox and skill writes at the start of the turn.

### Skill cache

A plugin skill used to be listed and read from the object store again on every
turn. Brain now holds the files of each skill it has downloaded and reuses them
while the skill is unchanged, so a turn that finds a plugin skill unchanged reads
no object and reports no `download_skill` event for it.

- **Plugin skills** (`config.s3_key`): the held copy is keyed by tool id and
  `s3_key` (which carries the version) and validated every turn by one listing
  of the skill's prefix, fingerprinted by each object's ETag and size. An in-place
  upsert of the same version rewrites the objects under the same keys, so the
  version string alone would not show it; the ETag does. The listings of all of a
  turn's skills run at once.
- **`tool_ids` skills**: keyed by tool id and validated by the tool record's
  `version` and `updated_at`, which Brain already reads each turn and every
  in-place update bumps. The skill is still installed for the turn every time; only
  the fetch and the unpacking are saved.
- A skill is downloaded, and not held, whenever it cannot be told apart from a
  changed one: a store that returns no ETag, a failed listing, a record with no
  `updated_at`, or an archive that has no `SKILL.md`. Concurrent turns that need
  the same unheld version share one download.
- The cache holds bytes, never directories: each turn gets its own copy in its own
  private staging directory, so no turn can change another's files. It is bounded
  by `SKILL_CACHE_MAX_BYTES`, counted as content plus a fixed price per file and
  per skill (least recently used out first; a skill that costs more than a quarter
  of the bound is never held) and is per Brain process.
- `claw_skill_stage_total{source,outcome}` counts skills staged per turn by
  `source` (`plugin`, `tool`) and `outcome` (`hit`, `joined`, `downloaded`).

## Publishing default tools

Brain looks each default up **by id** through the in-cluster API (`INTERNAL_BACKEND_URL`, route `/v1/tools/<id>`; the gateway `SAFE_API_URL/claw-api` path is used only when it is unset) with the **calling user's** key (10 s
deadline), so a default skill is mounted only for users who can read its tool,
however many other tools exist. Publish each default tool with `is_public` true
(the upload default, `is_public=true` on `/v1/tools/upload`, or public in the
import flow) so every user can read it; a tool a user cannot read is skipped for
that user. An answer that did not come from the Claw API (for example a gateway
404 for a path it does not route) is reported as `endpoint_unreachable`, not as a
missing or unreadable tool; the metric `reason` label distinguishes `not_found`,
`forbidden`, `endpoint_unreachable` and `lookup`.

The skill archive may be flat or wrapped in a single top-level folder; either
way the directory that contains `SKILL.md` is what appears as
`.skills/<name>/` in the sandbox. Staged copies are kept on Brain for up to 24 h
(a chat can read its skill long after it started) and are re-staged if missing.

A failed or unreadable default never blocks the chat, but it is never silent: it
is logged at error level, emits an error event (`platform_defaults`) and
increments a counter.

## A knowledge skill for the assistant's router

The assistant's router has no sandbox and no `load_skill`, and a turn of it is never given the defaults above. A deployment that
wants it to answer questions about using the platform from the platform's own documentation names a **knowledge skill** (an ordinary
marketplace skill, which the defaults file can give to workers as well) in the API's settings:

| Variable | Default | Effect |
|---|---|---|
| `CLAW_ASSISTANT_KNOWLEDGE_SKILLS` | unset | Marketplace tool ids (type `skill`), comma-separated, at most 5, each optionally with the https prefix its documentation pages have: `12=https://docs.example.com/guide/`. A page is a source only under that prefix (it must end with `/`, so `guide/` never matches `guidebook`); an id without one is read and cites nothing. An entry that does not parse is left out whole and logged. Unset: the router has no such tool. |
| `CLAW_ASSISTANT_KNOWLEDGE_HELP` | unset | Where to send a question the skill does not answer, in the operator's words (a channel, a page, a team): one line, at most 300 characters. Unset: the router names none and invents none. |

With it set, a router turn is given the tool `knowledge_read(skill?, path?, page?)` and a prompt section (`router-knowledge-v3`), and
the skills are listed, by name and description, with each message. The tool answers the skill's `SKILL.md` (its index: what it covers, how
to answer from it, which file holds which topic) without a path, and one file the index or the file list names with one; a file is read
in pages of about 12,000 characters (counted as the answer's JSON spells them, which is what Brain keeps whole). So a question costs the
index and one file. A held copy is reused while the tool's row (version, last update, location) is the same, and the row is looked at
again once a minute, and no copy is kept longer than five minutes whatever the row says (an update writes the object before its row); no viewer check is made, since only the operator's setting names the tool. Name only a tool whose owner you trust as you
trust the defaults file above, which mounts a tool the same way: its owner can change its description and its files, every router turn is
given them, and a line in them that asks for a tool call or a message is not followed (the turn's own rules hold). The files are read only from the tool's
own directory of the bucket (`plugins/<id>/`, where an upload puts every version's files), never from where the tool's configuration
says if that lies elsewhere (the owner of a tool can write it): a tool whose configuration points outside it, such as a new version made
by copying another tool's configuration, is not read and is logged (`platform_skill.not_read`), so upload a skill again rather than copying one.

Notes on the platform's tools: the router reads the index before it looks up the platform's data or starts a change in it (the per-message
list says so), so a skill's `SKILL.md` can carry short notes for that platform's own tools: whose data a "my ..." question means and which
tool and argument give it, which field of a result holds which figure, which changes need a permission an ordinary user lacks and how to
read the user's grants, and the words of the platform's screens. The router follows a note over its own reading of a tool's description,
and answers a change the user's role refuses with what it needs and who can grant it instead of starting it. Keep the index within one
page (about 12,000 characters) so that the notes and the file list are read together. They are the operator's text like the rest of the
skill, and never lift a confirmation or an approval. Which tool names and fields they name is a deployment's to write: the router's own
prompt holds only what is true of any platform.

Citations: an entry of a reference file names the documentation page it comes from on a line that starts with `Doc:`, followed by one or
more addresses, white space apart. The pages on the `Doc:` lines of the text a read **returned** are that call's sources (kind `doc`,
titled from the last part of the address; at most 12 a read, each address at most 200 characters), and the router's `say` cites them as
`[n]` as it cites GitHub pages. They are produced by the tool from the operator's own file, never from the model's words, and an address
that is not https, is not under the prefix, carries a credential, or leaves the prefix with `..` is not one. The answer lists them as
`cite` and the router is told it may cite only those: an entry with no `Doc:` line, a page outside the prefix and a skill with no prefix
have nothing to cite, and the router says in words where the entry comes from. The first `say` after a turn read pages with addresses, when it
cites none of them (a source of another kind, such as a GitHub pull request, is not one), is refused once (`citation_needed`, with how to
cite: an `[n]` in the text and its address in `sources`, and no address or link in the text), and the second `say` is not asked again, so an
answer that uses none of the pages is delayed by one model round and this check does not hold it a second time; Brain counts the pages the
run kept and sends the count in the `say` request's `_meta["claw/sources_offered"]` (the request's `_meta` is Brain's, not the model's),
once in a run: a call that threw before the API answered does not use the ask up, the next one is sent it. An angle-bracket placeholder in the text (`<registry>`, `<id>`) is not a link and does not
void the reply's sources; an address, a markdown link or an HTML tag with an attribute still does. The file a skill is made of is
otherwise free: the router follows its answering rules except where they disagree with its own instructions about how a reply is written
(the router never writes an address into the text of a cited reply).

## Metrics

| Metric | Meaning |
|---|---|
| `claw_platform_default_total{kind,outcome,reason}` | Config load, skill staging and lazy-write outcomes. |
| `claw_platform_default_chats_total` | Chats offered at least one default skill. |
| `claw_platform_skill_list_chars` | Size of the prompt list. |
| `claw_platform_skill_read_total{skill}` | Default skills the agent actually read. |
| `claw_platform_skill_lazy_write_total{outcome,cold_sandbox}` | Lazy writes; `cold_sandbox` marks writes that came with a sandbox started by the same call. |
| `claw_platform_skill_lazy_write_duration_seconds` | Time of one lazy write. |
| `claw_skill_stage_total{source,outcome}` | Skills staged for a turn: `hit` (held copy), `joined` (a concurrent turn's download), `downloaded`. |
