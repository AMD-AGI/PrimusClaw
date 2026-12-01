<!--
Copyright Advanced Micro Devices, Inc.
SPDX-License-Identifier: MIT
-->

# Personal agent

A personal chat assistant that works through [Claw](../claw/README.md). People talk to it in their chat client; it
answers in Claw sessions run with their own Claw identity, keeps a standing assistant for each person, posts Claw's
notifications back into the chat, drives the coding agents on a person's own machine (through
[claw-connector](../connector/README.md)), and can review pull requests on a colleague's behalf. The agent's display
name defaults to "PrimusClaw Assistant"; a deployment names it with `PERSONAL_AGENT_BOT_NAME`
([configuration](docs/configuration.md)).

The entry point today is **Microsoft Teams**. The domain logic is channel-neutral and the worker process is
surface-neutral, so another channel is a new surface package plugged into the worker (see
[Adding a surface](#adding-a-surface)) rather than a rewrite.

To run your own from the published packages or image, start with the [quick start](docs/quickstart.md): the worker on
your own machine without Teams in about five minutes, then a Teams deployment and a connected developer machine.

> **Status.** Released as 0.x: the npm packages, the Teams ingress's Function package and the
> `docker.io/rocm/primusclaw:personal-agent-teams-<version>` image (see
> [CHANGELOG.md](CHANGELOG.md)). Configuration and plugin interfaces may still change between minor releases.

## Packages

`personal-agent/` is its own npm workspace (own `package-lock.json`, Node 26), next to `claw/` and `connector/`.

| Package                                    | Path                     | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@primusclaw/personal-agent`               | `packages/core`          | The channel-neutral domain: routing and commands, turns, the assistant, proactive messages, remote-agent and review state machines, feedback, limits, redaction, view models (no card JSON), locales, and every **port** (`src/ports/`) and **plugin** interface (`src/plugins/`).                                                                                                                                                                                                                                                                                                                              |
| `@primusclaw/personal-agent-runtime`       | `packages/runtime`       | Node adapters of core's ports: SQLite repositories (`node:sqlite`), Fernet (`node:crypto`), the Claw HTTP client, the token exchange, Prometheus metrics, settings and secrets from the environment, the HTTP server and its generic routes, the system clock and randomness. At `@primusclaw/personal-agent-runtime/worker`, the worker process on any surface: the features behind the router, the store and the Claw client opened from the environment, the HTTP endpoints, `/metrics`, the background loops, and the `SurfaceAdapter` interface a surface package implements to run it (`assembleWorker`). |
| `@primusclaw/personal-agent-teams`         | `packages/teams`         | The Teams surface: activity parsing, Adaptive Cards rendered from core's views, rich text, streams, the Bot Connector, the Service Bus queues, Azure Key Vault and workload identity, and the Teams `SurfaceAdapter` (`teamsSurface`) with the Teams worker's `buildWorker` and `main`.                                                                                                                                                                                                                                                                                                                         |
| `@primusclaw/personal-agent-teams-ingress` | `packages/teams-ingress` | The Teams ingress: an Azure Function (its deployable package runs on Node 24 or later) that is the bot's messaging endpoint. It verifies the Bot Framework token, binds it to the activity's serviceUrl (the worker's Bot Connector host rule), puts the activity on the inbound queue, and, only for the opt-in `OUTBOUND_MODE=servicebus`, as the outbound queue's trigger posts what the worker queues there. Released as a deployable Function package on the GitHub Release, which is how it is deployed; not published to npm.                                                                            |
| (shared fakes, not a package)              | `test-support/`          | Fakes for tests: clock, randomness, surface, store, HTTP server, card catalog and snapshots; the surface conformance kit and its reference echo surface.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### Layering

The layers are enforced in CI by [dependency-cruiser](.dependency-cruiser.cjs) (`npm run depcruise`); every rule is an
error:

- **core is channel-neutral.** It imports only itself, `zod` and the Claw wire contract. No runtime, no channel, no
  Azure, Bot Framework, fastify, `node:sqlite`, `node:crypto`, `prom-client` or any other Node built-in: a port or a
  plugin brings those in.
- **The Claw wire contract enters through one file.** `packages/core/src/protocol.ts` is the only file that imports
  `claw/packages/protocol/src`; the contract is compiled in, so a field Claw renames fails this workspace's typecheck.
- **runtime depends on core only**; **teams depends on core and runtime**; **teams-ingress depends on core and on teams'
  Bot Connector host rule** (`@primusclaw/personal-agent-teams/connector-hosts`), never on the worker or the runtime,
  so its Function package carries none of them.
- **The worker is surface-neutral.** runtime's worker (`src/worker.ts`, `src/worker/`, published as
  `@primusclaw/personal-agent-runtime/worker`) imports core and runtime's main entry, and no surface package, Azure, Bot
  Framework or other npm package; nothing else of runtime imports it, so runtime's main entry never carries it.
- **A surface package never imports another surface's.** Every package but core and runtime is a surface package (with
  its own helpers named after it: teams-ingress is teams'); slack must not import teams.
- **Packages meet through their entries** (`src/index.ts`, runtime's `src/worker.ts` and teams' `src/connector-hosts.ts`),
  never by a deep path.
- **A domain never imports its view** (`src/<area>/` must not import `src/<area>-view/`).
- **No cycles**, type-only imports included; production code never imports `test-support/`, a test or a development
  dependency; every import resolves and is declared.

A deployment's own integrations (an identity platform, a model gateway's rules, extra HTTP routes, an issue tracker for
feedback) are **plugins**: objects implementing core's plugin interfaces (`IdentityLookup`, `KeyRevoker`,
`FeedbackSink`, `ModelRefusalPolicy`, `TokenExchange`, `RouteExtension`, integrations), handed to the assembly. The
public build runs with the neutral defaults (`neutralPlugins()`); nothing is loaded dynamically.

## Architecture

```mermaid
flowchart LR
  user([Person in Teams]) --> bf[Bot Framework]
  bf --> ingress["teams-ingress (Azure Function: verifies the Bot Framework token)"]
  ingress --> inq[("Service Bus inbound queue")]
  inq --> teams
  subgraph worker [Worker process]
    teams["teams: activities, cards, streams"] --> core["core: routing, turns, assistant, ..."]
    core --> runtime["runtime: SQLite store, Claw client, HTTP"]
  end
  runtime -->|HTTPS| claw[Claw API]
  claw -->|"signed events to /claw-events/:route"| runtime
  teams -->|"OUTBOUND_MODE=direct (default)"| bc
  teams -.->|"OUTBOUND_MODE=servicebus (opt-in)"| outq[("Service Bus outbound queue")]
  outq -.-> relay["teams-ingress: outbound trigger"] -.-> bc[Bot Connector]
  bc --> user
  connector["claw-connector on a person's machine"] -->|outbound HTTPS| claw
```

- **Inbound.** Teams activities reach the worker through a Service Bus queue with one session per conversation, so a
  conversation's messages are handled in order and one poison message never blocks it. The ingress in front of the
  queue (`packages/teams-ingress`, an Azure Function) verifies the Bot Framework token, binds it to the activity's
  serviceUrl and queues the activity unchanged; it holds no state and no business logic.
- **Outbound.** By default (`OUTBOUND_MODE=direct`) the worker posts to the Bot Connector itself, which is what Teams'
  streaming and message deletion need. Nothing is behind it: a send that is not confirmed as delivered, after any retries its failure allows, is logged,
  counted (`personal_agent_outbound_undelivered_total`) and fails like any other failed step, and the next message to the
  conversation goes direct again. With `OUTBOUND_MODE=servicebus` the worker instead hands every reply to the outbound
  queue, which the ingress's outbound trigger posts (signing in as the bot's user-assigned managed identity; no streaming, no
  deletes); the two paths are never mixed in one process. The bot's token is only ever sent to Bot Connector hosts on an
  allow-list (`packages/teams/src/connector/hosts.ts`).
- **State.** One SQLite database (`PA_DB_PATH`): links between chat identities and Claw, sessions, conversation
  references, subscriptions, pending approvals, feedback. Credentials in it are encrypted with Fernet keys
  (`PA_ENCRYPTION_KEYS`).
- **HTTP.** `/healthz`; `/primus-claw-agent/link`, where the console exchanges a new Claw API key for a one-time code the
  person types as `/link CODE`; `/claw-events/<route>` for Claw's signed notifications when proactive messages are on;
  the routes a deployment's plugins add. `/metrics` (Prometheus) listens on a port of its own (`METRICS_PORT`).

### Claw and claw-connector

The worker is a client of the Claw API (`CLAW_API_URL`) and holds no model or sandbox of its own. Each person acts with
their own Claw identity: either an API key they link from the console (`/link`), or, with `PA_EXCHANGE_ENABLED`, a
token exchanged for them with the identity service (see [claw/docs/identity-client.md](../claw/docs/identity-client.md)).
Claw sends the worker notifications for each person's subscription (assistant replies, approvals, finished runs,
remote-agent events), signed with that person's secret.

Remote agents are coding agents (Claude Code, Codex, Cursor) on a person's own machine. The machine runs
[claw-connector](../connector/README.md), which only makes outbound requests to Claw; the worker talks to Claw's
remote-agent API ([claw/docs/remote-agents.md](../claw/docs/remote-agents.md)) and never to the machine. Review for a
colleague follows [claw/docs/github-review.md](../claw/docs/github-review.md).

## Development

Requires Node 26 (`claw/.nvmrc`). From `personal-agent/`:

```bash
npm ci
npm run check   # every gate CI runs, in order
npm test        # the test suite alone
```

`npm run check` runs, and CI runs the same steps:

| Step                   | What it holds the code to                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`    | `tsc` over every package, test and fake: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.                                                                                      |
| `npm run lint`         | ESLint with typescript-eslint strict (type-checked): no import cycles, complexity ≤ 15, functions ≤ 80 lines, files ≤ 600 lines, no `any`, no floating promises, no unexplained `eslint-disable`. |
| `npm run format:check` | Prettier.                                                                                                                                                                                         |
| `npm run depcruise`    | The layering rules above.                                                                                                                                                                         |
| `npm run coverage`     | The whole suite once under c8, each package against its floor on lines, statements, functions and branches: core 90 %, runtime 85 %, teams 85 %, teams-ingress 85 % (`scripts/coverage.ts`).      |
| `npm run ported-tests` | The ported-tests ledgers against the tests that actually ran in that coverage run.                                                                                                                |

Tests use `node:test` with `tsx`: `node --import tsx --test packages/core/test/<file>.test.ts` runs one file.

### Building the packages

The four packages are published to npm in lockstep (one version for all four, naming each other by it exactly).
Inside the workspace nothing is built: `tsconfig.json`'s `paths` point each package name at its `src/`, so typecheck,
lint, the layers and the tests all read the sources. What npm gets is built from them:

```bash
npm run build        # scripts/build.ts: packages/*/dist (esbuild bundles, tsc declarations, the licence)
npm run check-pack   # scripts/check-pack.ts: pack, inspect, install in an empty directory, import, type-check
npm run build-ingress   # scripts/build-ingress.ts: the ingress's Function package, a reproducible zip and its sha256
```

Each package entry is one ES module bundle, its dependencies (and the other packages) left to npm; runtime's worker
(`dist/worker.js`, its `./worker` export) imports runtime's main entry by name rather than carrying a second copy. Core's bundle and
declarations carry the Claw wire contract from `claw/packages/protocol`, which is not published on its own. A file a
module reads at run time (the store's `schema.sql`) ships next to the bundle. `check-pack` fails on a file in a tarball
that should not be there (sources, tests, fixtures) or one missing from it, on a manifest that cannot be published, and
on packages that do not install, import, run the worker program or compile against their declarations in a clean
directory. The ingress's Function package is different: one bundle of `packages/teams-ingress/src/main.ts` with
everything it imports (the parts of core and of teams it uses, and its npm dependencies), plus `host.json`, a
`package.json` naming the bundle, and the licences, so a Function app installs and builds nothing; the same commit
gives the same zip. CI runs all three on every change, and runs the zip in Azure Functions Core Tools' host
(`scripts/ingress-host-smoke.ts`) (`.github/workflows/personal-agent-packaging.yml`).

### The ported-tests ledgers

The worker is a port of an earlier Python implementation, and its behaviour is the specification. Each file in
`ported-tests/` records, for one line of work, where every Python test went:

```text
python-baseline: <the commit of the Python implementation the port follows>
<python test id> -> <ts test file>::<test name>          ported
<python test id> -> MERGED <ts test file>::<test name>   folded into a TS test that covers it with others
<python test id> -> INTERNAL                             tests only a deployment's own plugin or artefact
<python test id> -> DROPPED: <reason>                    no longer applies, and why
```

`npm run ported-tests` fails when a named TS test did not run and pass (a skipped, todo or missing test fails too), when
a line is malformed, or when a Python test is listed twice. So a test a ledger names can be renamed or deleted only
together with its ledger line.

## Running the worker

From the published npm packages or image, follow the [quick start](docs/quickstart.md). From a checkout:

```bash
cd personal-agent
npm ci
cp examples/worker.env.example /path/outside/the/repo/worker.env   # fill it in
node --env-file=/path/outside/the/repo/worker.env --import tsx packages/teams/src/main.ts
```

As an image (`personal-agent/Dockerfile`, built from the repository root: it builds and checks the packages as a
release would, installs the worker's three from their tarballs, and runs `dist/main.js` as uid 65534):

```bash
docker build -f personal-agent/Dockerfile -t personal-agent-teams .
docker run --env-file /path/outside/the/repo/worker.env -v personal-agent-data:/data personal-agent-teams
```

The store defaults to `/data/state.db`; the volume must be writable by uid 65534. The base image is pinned by digest
(the one `claw/Dockerfile` runs on). CI builds and smoke-tests the image on every change that
touches it and never pushes it. `/metrics` names the running build as
`personal_agent_build_info{version="<the teams package version>",node="<Node.js version>"} 1`.

A deployment's own entry builds the worker with `buildWorker(env, plugins, options)`; its MCP servers and `/whoami`
lines go in through `options.registerIntegrations(registry)`, on top of the plugins' own (`main(env, plugins)` takes no
options).

### Adding a surface

The worker process is `@primusclaw/personal-agent-runtime/worker`; Teams is one surface plugged into it. Another chat
app is a new package `packages/<surface>` that depends on core and runtime (never on teams: the layering refuses it) and
implements the worker's `SurfaceAdapter` (`packages/runtime/src/worker/surface-adapter.ts`). It adds no package to the
release's npm publish order beyond its own. The worker calls its stages in order, once each; any of them may throw to
stop the start:

| Stage                 | When                                          | What the surface gives                                                                                                                                                                                                                                                                                           |
| --------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare(env)`        | before anything else is read                  | what it refuses first (Teams: its release-gate test entry)                                                                                                                                                                                                                                                       |
| `loadSecrets(names)`  | (optional) the secrets core's settings need   | the secrets from its own source; without it they come from the environment                                                                                                                                                                                                                                       |
| `configure(settings)` | after core's settings, before the store opens | its own settings; where the HTTP endpoints listen; the `SurfaceShape` the features read: its reply style (`ReplyStyle`), its install link, how a stored conversation reference is read back (`restoreRef`, `refOf`), what a followed review keeps (`followWire`), its id on the Claw wire, its name, its version |
| `open(deps)`          | once the store and the Claw client exist      | its outbound side and core's `Surface` port (posting, editing, streams, files, its renderers of core's views); `typedEvent`, what a person's own message would have been read as; what it closes when the worker stops                                                                                           |
| `connect(context)`    | once the features behind the router are built | its inbound side: HTTP routes on the worker's server (a webhook) and/or a source the worker runs (a queue consumer, a socket), each handing core's inbound events to `context.route`                                                                                                                             |

Its program is then `runMain(() => assembleWorker(adapter, env, plugins, options))`; Teams' is `teamsSurface()` with
`buildWorker` and `main` (`packages/teams/src/assembly/worker.ts`). The worker needs none of a surface's settings:
Service Bus, the Bot Connector and Azure Key Vault are Teams'.

[docs/adding-a-surface.md](docs/adding-a-surface.md) is the whole guide: the `Surface` port and what each of its caps
means, how inbound events and outbound views map, identity, what Claw expects of a surface, packaging, a walkthrough of
a minimal reference surface ([`test-support/echo-surface/`](test-support/echo-surface)), and the conformance kit
([`test-support/surface-conformance/`](test-support/surface-conformance)) every surface package runs in CI, Teams
included.

The worker reads its whole configuration from the environment once, at start. A setting it cannot use (a required one
missing, a malformed number, an unknown word in a strict switch) stops it before it takes a message, with one line on
stderr saying why: a secret the secret source (`SECRETS_SOURCE`) cannot load exits with status 2, anything else that
stops the start (a key file that cannot be read included) with status 1. Some feature switches are lenient and read a typo as off (or, for `REMOTE_PUSH_ENABLED`, as on); the configuration
reference says which.
`SIGTERM` or `SIGINT` stops taking new work, finishes what is in hand and exits. On the inbound queue that is a drain:
the waits for a session or a message end at once, a message being handled is settled, one that arrives after the signal is
abandoned (redelivered to the next worker at once), and every session is closed, so a cutover delays messages and
never strands them behind a lock. Give the pod the default 30 s grace or more.

To answer real people it needs, besides Claw: a Teams bot registration and app package, the ingress in front of the
inbound queue (the released Function package: [quick start](docs/quickstart.md#4-the-ingress)), and a Service Bus
namespace with the inbound queue (sessions enabled). Only `OUTBOUND_MODE=servicebus` also needs an outbound queue, which the
same ingress posts to the Bot Connector, and so a bot that is a user-assigned managed identity.

## Configuration

[`examples/worker.env.example`](examples/worker.env.example) lists every setting the worker reads, with placeholder
values (all but the release gate's test entry); [`docs/configuration.md`](docs/configuration.md) describes each one.
In short:

- **Required:** `CLAW_API_URL`, `SAFE_API_URL`, `PUBLIC_BASE_URL`, `PA_ENCRYPTION_KEYS`, and either
  `SERVICEBUS_NAMESPACE` (with the worker identity) or `SERVICEBUS_LISTEN_CONNECTION_STRING`, and, in the default direct
  outbound mode, the bot's identity (`BOT_*`). `OUTBOUND_MODE=servicebus` needs `SERVICEBUS_SEND_CONNECTION_STRING` too and
  takes no bot identity.
- **Secrets** (`PA_ENCRYPTION_KEYS`, `PA_EXCHANGE_CLIENT_SECRET`, and a deployment's GitHub App key) come from the
  environment by default, or from Azure Key Vault with `SECRETS_SOURCE=keyvault`. Put them in a secret store, never in
  a file in a repository.
- **Features** are off until switched on: notifications from Claw (`PROACTIVE_ENABLED`), the assistant
  (`ASSISTANT_ENABLED`), remote agents (`REMOTE_AGENTS_ENABLED`), the token exchange (`PA_EXCHANGE_ENABLED`), review
  for a colleague (`PA_GITHUB_REVIEW_ENABLED`) and more.
- **Setting names.** The worker's own settings, the ones every chat surface shares (the store, the encryption keys, the
  exchange, review, the per-person limits and the like), carry the `PA_` prefix (personal agent). Releases up to 0.8.0
  named them `TEAMS_` (`TEAMS_ENCRYPTION_KEYS`, `TEAMS_USER_MESSAGE_LIMIT`, ...); those names are still read, so an
  existing deployment needs no change. When both are set the `PA_` name wins, and a worker that reads a `TEAMS_` name
  logs one warning at start naming its `PA_` replacement. A surface's own settings keep the surface's prefix
  (`TEAMS_STREAMING`, `TEAMS_AI_LABEL`). The full list is in
  [`docs/configuration.md`](docs/configuration.md#setting-names).

## Releasing (maintainers)

A release is the tag `personal-agent-vX.Y.Z` on a commit of `main` whose four `package.json` files name `X.Y.Z`.
`X.Y.Z` is chosen by the repository's versioning rules ([CHANGELOG.md](../CHANGELOG.md#versioning)), which Claw and the
connector follow too.
Pushing it starts
[personal-agent-release.yml](../.github/workflows/personal-agent-release.yml). Its `package` job (no credential, no
OIDC) runs `npm run check`, builds the packages, packs and checks them with `check-pack --version X.Y.Z`, builds the
ingress's Function package (`personal-agent-teams-ingress-X.Y.Z.zip` and its `.sha256`) and runs it in a Functions host,
takes the release notes from this version's section of [CHANGELOG.md](CHANGELOG.md), and builds and smoke-tests the
image. Then, each behind a GitHub environment's required reviewers:

- `publish-npm` (environment `npm-publish`) attests the four tarballs and the Function package, creates the GitHub
  Release with those notes, attaches the tarballs, the zip and its `.sha256`, and publishes the packages to npm with
  Trusted Publishing (OIDC, `--provenance`, no npm token), core, then runtime, then teams. teams-ingress is not
  published: the ingress is deployed from the Function package on the release, and its npm package has no users. The
  repository variable `PERSONAL_AGENT_INGRESS_NPM_PUBLISH` stays unset (the workflow would publish it only while that
  variable is exactly `true`). These are the tarballs
  `check-pack` checked and the zip the host ran: the job checks out and installs nothing. A
  version already on npm is skipped when it is byte-for-byte the same tarball and fails the run otherwise, so a release
  that failed part-way is finished by dispatching the workflow on its tag with `dry-run` off.
- `publish-image` (environment `image-publish`) runs only while the repository variable
  `PERSONAL_AGENT_IMAGE_PUBLISH` is exactly `true`. It pushes the image the `package` job built and smoke-tested to
  `<PERSONAL_AGENT_IMAGE_PREFIX>/personal-agent-teams:X.Y.Z` (prefix default `docker.io/primussafe`), attests it and
  adds `Image: <repository>:X.Y.Z@sha256:<digest>` to the release notes. The registry it logs in to is the prefix's
  host, derived in the same step as the push target, so changing the prefix moves both. Docker Hub's credentials
  (`DOCKER_USERNAME`/`DOCKER_PASSWORD`) are only given to `docker.io`; another registry needs
  `PERSONAL_AGENT_REGISTRY_USERNAME`/`PERSONAL_AGENT_REGISTRY_PASSWORD`, and without credentials the job fails rather
  than push anywhere else. While the switch is off, a release publishes the packages only.

Once the release succeeds, [image-relay.yml](../.github/workflows/image-relay.yml) copies the image named on that
`Image:` line, by digest and unchanged, to `docker.io/rocm/primusclaw-private:personal-agent-teams-X.Y.Z`, behind the
`image-publish` reviewers. AMD's publication scan publishes it from there to `docker.io/rocm/primusclaw` under the same
digest, so the attestation above holds for it too. Claw releases (`claw-vX.Y.Z`) are relayed the same way, from the
build their notes name. The copy needs `ROCM_STAGING_USERNAME`/`ROCM_STAGING_TOKEN` in the `image-publish`
environment; without them the job says so and copies nothing.

`workflow_dispatch` with `dry-run` on (the default) runs the `package` job on any ref and publishes nothing; a pull
request that changes the workflow does the same. [`scripts/release-workflow-check.sh`](scripts/release-workflow-check.sh),
the first step of every run, evaluates each job's condition for every kind of run (pull request, branch, tag, dry run,
dispatch, fork, switch on and off), runs the step that resolves the image target against a set of prefixes and the
login step with a stand-in `skopeo`, and then mutates the workflow once per rule to see each rule refuse.

**What stops an unreviewed publish.** A tag push runs the workflow file as it is at the tag, so the checks inside it
(tag shape, the commit being in `main`, the environments having reviewers) catch honest mistakes. The control is the
two environments, whose required reviewers approve each publish, the Trusted Publisher entries on npmjs.com, which name
`npm-publish`, and a tag ruleset that lets only repository admins create `personal-agent-v*` tags.

**One-time setup** (a repository admin, and a member of the `primusclaw` npm organisation):

1. Environment `npm-publish` exists for the connector; it needs no change. Create the environment `image-publish`
   the same way: **Required reviewers** set, **Allow administrators to bypass** off, no branch restriction (a tag is
   the ref).
2. Add a tag ruleset matching `refs/tags/personal-agent-v*` that restricts creation to repository admins.
3. Publish 0.1.0 of each package once by hand from a clean checkout of the merged `main`: `npm ci && npm run build &&
npm run check-pack -- --out /tmp/pa`, then `npm publish /tmp/pa/<tarball> --access public` for core, runtime,
   teams, logged in to npm with 2FA. The ingress's package is not published to npm.
4. On npmjs.com, for each of the three packages: Settings > Trusted publishing > GitHub Actions: Organization
   `AMD-AGI`, Repository `PrimusClaw`, Workflow filename `personal-agent-release.yml`, Environment `npm-publish`. Then
   Publishing access: require two-factor authentication and disallow tokens. Leave the repository variable
   `PERSONAL_AGENT_INGRESS_NPM_PUBLISH` unset: a release attaches the ingress's tarball and its Function package and
   publishes the other three.
5. When the image is to be published: `DOCKER_USERNAME`/`DOCKER_PASSWORD` must be able to push to the prefix's
   namespace (or set `PERSONAL_AGENT_IMAGE_PREFIX` and, for a registry other than `docker.io`, the
   `PERSONAL_AGENT_REGISTRY_*` pair), then set the repository variable `PERSONAL_AGENT_IMAGE_PUBLISH` to `true`.

**Cutting a release.**

1. Set the version in the four `package.json` files (and the exact versions teams and teams-ingress name the others by), add its
   section to [CHANGELOG.md](CHANGELOG.md), and merge that to `main`.
2. Tag the merged commit and push the tag: `git tag personal-agent-vX.Y.Z <sha-on-main> && git push origin
personal-agent-vX.Y.Z`.
3. The `package` job's summary lists the commit, whether the workflow at that commit equals `main`'s, and each
   tarball's and the Function package's sha256. A reviewer checks them and approves `publish-npm` (and
   `publish-image`).
4. Check it: `npm view @primusclaw/personal-agent-teams version`; `gh attestation verify <tarball> --repo
AMD-AGI/PrimusClaw` on each tarball and on the Function package attached to the release; with the image,
   `gh attestation verify oci://<repository>:X.Y.Z --repo AMD-AGI/PrimusClaw`.

## Security

Report vulnerabilities through the private process in the repository's [SECURITY.md](../SECURITY.md), never in a public
issue. That file also states the posture a production deployment of PrimusClaw is expected to meet.
