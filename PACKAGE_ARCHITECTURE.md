# PolyStella Package Architecture

This guide explains the repository structure after the package merge. It
is the starting point for deciding where a change belongs. For detailed
pipeline behavior and hard correctness contracts, use
[`ARCHITECTURE.md`](./ARCHITECTURE.md).

## Package Graph

PolyStella publishes three packages, each versioned independently, and develops
a fourth, Constellation, privately until it is ready. Arrows mean "depends on."

```mermaid
flowchart TD
  astro["@cloudflare/polystella-astro<br/>Astro integration"]
  astro --> core["@cloudflare/polystella-core<br/>translation, catalogs, adapters, providers, CLI"]
  emdash["@cloudflare/polystella-emdash<br/>native EmDash plugin"] --> core
  constellation["@cloudflare/polystella-constellation<br/>central glossary manager (private)"] --> core
```

Dependencies point toward reusable code. Core never imports Astro or
EmDash. Published dependencies between packages use compatible caret ranges.
The legacy `@cloudflare/polystella` package is retired and deprecated on npm in
favor of `@cloudflare/polystella-astro`.

| Directory                                              | Published package                                | Responsibility                                                                                                                                                        |
| :----------------------------------------------------- | :----------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/core/`](./packages/core/)                   | `@cloudflare/polystella-core`                    | Translation contracts, catalogs, prompts, batching, retries, response parsing, portable format adapters, AI provider transports, and shared Node.js catalog commands. |
| [`packages/emdash/`](./packages/emdash/)               | `@cloudflare/polystella-emdash`                  | Native EmDash translation, administrator policy, admin UI, overrides, and Astro runtime.                                                                              |
| [`packages/astro/`](./packages/astro/)                 | `@cloudflare/polystella-astro`                   | Canonical Astro integration, host policy, storage, routing, runtime APIs, and CLI.                                                                                    |
| [`packages/constellation/`](./packages/constellation/) | `@cloudflare/polystella-constellation` (private) | Central glossary manager: layered rules, drafts, approvals, releases, and one glossary bundle per content source, with a prebuilt web UI.                             |

## Core Subpaths

Core publishes namespaced subpaths. The root entrypoint exports only
translation contracts, catalogs, prompts, batching, retries, and response
parsing. Adapters, providers, and the CLI are separate subpaths so Worker
consumers never pull Node-only CLI code:

| Subpath                                            | Contents                                                                                               |
| :------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| `@cloudflare/polystella-core`                      | Translation contracts, catalogs, prompts, batching, retries, response parsing.                         |
| `@cloudflare/polystella-core/catalog`              | Catalog normalization, formatting, lookup, fallback, and interpolation.                                |
| `@cloudflare/polystella-core/catalog/translate`    | Catalog AI translation and `{{token}}` validation.                                                     |
| `@cloudflare/polystella-core/adapters`             | Portable parsing, extraction, grouping, and translation application.                                   |
| `@cloudflare/polystella-core/providers`            | All provider factories from one entrypoint.                                                            |
| `@cloudflare/polystella-core/providers/workers-ai` | Workers AI HTTP and binding factories plus their structural input types.                               |
| `@cloudflare/polystella-core/providers/anthropic`  | Anthropic HTTP factory.                                                                                |
| `@cloudflare/polystella-core/cli`                  | Shared Node.js catalog commands, filesystem policy, config loading, and glossary I/O.                  |
| `@cloudflare/polystella-core/cli/*`                | Per-command entrypoints (check-ui, config, drift, glossary, run-command, sync, sync-ui, translate-ui). |

The root, `catalog`, `adapters`, and `providers` subpaths use standard Web
APIs and run in Workerd without `nodejs_compat`. Node imports may exist only
under `cli`.

## Direct Translation Flow

The portable layers form an in-process translation pipeline:

```mermaid
flowchart LR
  source[Source bytes or record] --> parse[Adapter parses and extracts segments]
  parse --> orchestrate[Core groups, batches, prompts, and validates]
  orchestrate --> transport[Provider calls the selected model]
  transport --> orchestrate
  orchestrate --> apply[Adapter applies translations]
  apply --> output[Translated output]
```

The adapter owns source syntax. Core owns the translation protocol. The
provider owns transport-specific I/O. None of these layers needs Astro.

## Package Responsibilities

### Core

[`@cloudflare/polystella-core`](./packages/core/) is the lowest internal layer.
Its root entrypoint owns:

- `Segment`, `Glossary`, `Logger`, and `Translator` contracts.
- Prompt construction and provider-response parsing.
- Token estimation, grouping validation, and batch packing.
- Translation execution, retries, cancellation, and permanent provider errors.
- Dependency-free catalog normalization, formatting, lookup,
  fallback, and interpolation.
- Catalog AI translation and `{{token}}` validation.

Start at [`packages/core/src/index.ts`](./packages/core/src/index.ts). The main
implementations are `translator.ts`, `prompt.ts`, `batch.ts`,
`translate-batch.ts`, `translate-segments.ts`, and
[`catalog/`](./packages/core/src/catalog/).

Core's root does not know about file formats, R2, the filesystem, Astro, or any
specific AI transport.

### Adapters

The [`@cloudflare/polystella-core/adapters`](./packages/core/src/adapters/)
subpath owns portable format handling:

- The [`FileAdapter`](./packages/core/src/adapters/adapter.ts) contract.
- Markdown, MDX, JSON, YAML, and TOML adapters.
- Segment extraction, grouping, and translation application.
- Structured key paths, MDX rules, and placeholder handling.

Start at [`packages/core/src/adapters/index.ts`](./packages/core/src/adapters/index.ts)
and [`packages/core/src/adapters/`](./packages/core/src/adapters/).
Adapters depend on core for `Segment` and related contracts.

Astro-specific defaults, configuration, staging, and URL policy do not belong
here. Those wrappers live under
[`packages/astro/src/parsing/`](./packages/astro/src/parsing/).

### Providers

The [`@cloudflare/polystella-core/providers`](./packages/core/src/providers/)
subpath implements the core `Translator` contract for external model APIs:

- Workers AI over HTTP.
- Workers AI through a binding described with package-owned structural types.
- Anthropic over HTTP.
- Transport error normalization and permanent/retriable classification.

Start at [`packages/core/src/providers/index.ts`](./packages/core/src/providers/index.ts),
`workers-ai.ts`, `anthropic.ts`, and `http-error.ts`. Providers depend only on
core internally.

Provider configuration belongs to the Astro package. The mapping from Astro
options to provider factories is
[`packages/astro/src/translation/provider.ts`](./packages/astro/src/translation/provider.ts).

### CLI

The [`@cloudflare/polystella-core/cli`](./packages/core/src/cli/) subpath owns
the Node.js implementation of `check-ui`, `sync-ui`, and `translate-ui`,
including filesystem config and glossary loading. Astro and EmDash expose
those handlers through their own `polystella` executables instead of
duplicating them. Start at
[`packages/core/src/cli/run-command.ts`](./packages/core/src/cli/run-command.ts).

### EmDash

[`@cloudflare/polystella-emdash`](./packages/emdash/) owns EmDash-specific
deployment validation, plugin declarations, storage policy, routes, and native
admin UI. Git-owned catalog normalization, formatting, lookup, and translation
remain in core; EmDash layers server overrides on the normalized dictionaries.

Start at [`packages/emdash/src/index.ts`](./packages/emdash/src/index.ts). Route
registration lives in
[`packages/emdash/src/server/routes/routes.ts`](./packages/emdash/src/server/routes/routes.ts)
and composes feature route modules under
[`packages/emdash/src/server/routes/`](./packages/emdash/src/server/routes/)
(`batch-jobs.ts`, `batch-results.ts`, `catalog.ts`, `settings.ts`, `agent.ts`,
`translate-entry.ts`). The native UI lives in
[`packages/emdash/src/admin.tsx`](./packages/emdash/src/admin.tsx),
the catalog override model in
[`packages/emdash/src/catalog.ts`](./packages/emdash/src/catalog.ts), and the
companion Astro integration in
[`packages/emdash/src/astro.ts`](./packages/emdash/src/astro.ts). Server-only
code lives under [`packages/emdash/src/server/`](./packages/emdash/src/server/)
and the Astro runtime under
[`packages/emdash/src/runtime/`](./packages/emdash/src/runtime/). EmDash depends
on core's providers for Workers AI and core's CLI for the catalog commands
exposed by its binary.

When the tested `emdash` devDependency in `packages/emdash/package.json`
changes, re-check `EMDASH_BLOCK_FIELDS` and `EMDASH_UNTRANSLATED_BLOCK_TYPES` in
`packages/emdash/src/server/translate-content.ts` against EmDash's
`src/content/converters` and `src/components` for new or changed block types. A
test in `packages/emdash/tests/translate-content.test.ts` fails until you update
the version it was checked against.

### Astro

[`@cloudflare/polystella-astro`](./packages/astro/) is the canonical product
package. It composes core and owns host-specific behavior:

- Astro hooks, option validation, and virtual modules.
- Source walking, translation-pass orchestration, and local staging.
- R2 keys, reads, writes, metadata, local indexes, reports, and pruning.
- Overrides, AI markers, and URL rewriting policy.
- Content collections, custom-loader support, runtime lookup, and middleware.
- Route shims, catalog-only Astro mode, React hooks, recipes, and CLI dispatch.

The primary entry points are:

| Area                | Start here                                                                         |
| :------------------ | :--------------------------------------------------------------------------------- |
| Integration hooks   | [`packages/astro/src/index.ts`](./packages/astro/src/index.ts)                     |
| Configuration       | [`packages/astro/src/config/options.ts`](./packages/astro/src/config/options.ts)   |
| Translation pass    | [`packages/astro/src/translation/run.ts`](./packages/astro/src/translation/run.ts) |
| Storage and cache   | [`packages/astro/src/storage/`](./packages/astro/src/storage/)                     |
| Format policy       | [`packages/astro/src/parsing/`](./packages/astro/src/parsing/)                     |
| Content collections | [`packages/astro/src/content/`](./packages/astro/src/content/)                     |
| Runtime APIs        | [`packages/astro/src/runtime/`](./packages/astro/src/runtime/)                     |
| Routing             | [`packages/astro/src/routing/`](./packages/astro/src/routing/)                     |
| UI string runtime   | [`packages/astro/src/i18n/`](./packages/astro/src/i18n/)                           |
| Catalog-only mode   | [`packages/astro/src/catalog/`](./packages/astro/src/catalog/)                     |
| CLI dispatch        | [`packages/astro/src/cli.ts`](./packages/astro/src/cli.ts)                         |

Its public export map is declared in
[`packages/astro/package.json`](./packages/astro/package.json). The standalone
`polystella` executable is emitted from `src/cli.ts`. The `./client` export is
types-only and comes from [`packages/astro/client.d.ts`](./packages/astro/client.d.ts).

### Constellation

[`@cloudflare/polystella-constellation`](./packages/constellation/) is a
standalone app that produces the glossaries PolyStella projects consume. It
depends only on Core's root, `/adapters`, `/catalog/translate` and `/providers`
entrypoints, which are Web-API-only, so its matching flags, bundle shape, live
examples, key path checks, message syntaxes, prices and temperature support
follow Core's own. It never imports Core's other subpaths (`/cli` is Node code)
and does not depend on Astro or EmDash. Its root holds the model and pure logic
([`model.ts`](./packages/constellation/src/model.ts),
[`merge.ts`](./packages/constellation/src/merge.ts),
[`changes.ts`](./packages/constellation/src/changes.ts),
[`releases.ts`](./packages/constellation/src/releases.ts),
[`formats.ts`](./packages/constellation/src/formats.ts)). The internal
[`translation/`](./packages/constellation/src/translation/) folder checks
translation requests before any AI call, with `zod` for the request's shape and
Core's adapters for its content, translates catalogs with Core's
`translateCatalogEntries` and everything else with `translateSegments`, using the
translator the deployment passes in, and proves that a document kept its structure.
The internal [`jobs/`](./packages/constellation/src/jobs/) folder stores background
translation jobs, their progress and results, with SQL and files on both runtimes;
nothing makes or runs a job yet. `/server` is the HTTP
API behind ports for SQL, snapshot storage and identity
([`server/handler.ts`](./packages/constellation/src/server/handler.ts)), with
built-in passkey sign-in in
[`server/passkeys.ts`](./packages/constellation/src/server/passkeys.ts).
The whole machine API (translation, glossary downloads, approval requests,
health, readiness and the API description) and the web app's nine reads of
glossary data are defined as operations in
[`server/operations/`](./packages/constellation/src/server/operations/): each
holds its path, who may call it, the body it takes, its answers as `zod` schemas
and its handler. `handler.ts` lists every other route, and runs the steps they
all share (database, sign-in, body).
[`server/routing.ts`](./packages/constellation/src/server/routing.ts) sends each
request to its route with Hono.
[`server/refusals.ts`](./packages/constellation/src/server/refusals.ts) has the
codes the web app's requests refuse with, each with its status, meaning and what
helps.
[`server/openapi.ts`](./packages/constellation/src/server/openapi.ts) builds the
OpenAPI document from the operations whose `audience` is `public`, and a second,
internal one from those for the web app (`workspace`). A test keeps them equal to
the committed [`openapi.json`](./packages/constellation/openapi.json) and
[`workspace-openapi.json`](./packages/constellation/workspace-openapi.json),
which is neither served nor published, and another lists the operations that no
document has yet.
`/cloudflare` adapts D1, R2 and Access; `/node` (the only Node-only directory)
adapts `node:sqlite`, the filesystem and `node:http`
([`node/http.ts`](./packages/constellation/src/node/http.ts)).
The internal [`capacity/`](./packages/constellation/src/capacity/) folder decides
who may call the AI next, for people who wait and background jobs together. It
keeps its state in a SQLite table on Node and in a Durable Object on Workers.
That object is in `/cloudflare/jobs`, the only entrypoint that needs
`cloudflare:workers`, so `/cloudflare` still loads on Node. The web UI lives in
[`packages/constellation/ui/`](./packages/constellation/ui/) and ships prebuilt
in `dist/ui`, with the API reference that [`docs/installation/`](./docs/installation/)
builds from `openapi.json` under `dist/ui/reference`.
[`workspace/`](./packages/constellation/workspace/) is a private Astro test app for
the next web UI; it is not packed. Deployment-specific wiring and formats belong to the host, not
this package. The `polystella-constellation init` bin
([`node/init.ts`](./packages/constellation/src/node/init.ts)) copies
[`template/`](./packages/constellation/template/): `common/` plus `workers/`
or `node/`, a host to adapt. Its `recover` command
([`node/recover.ts`](./packages/constellation/src/node/recover.ts)) is the
operator's way to let an admin back into a Node app with passkey sign-in.

## Astro Build Flow

The integration and standalone CLI share
[`runTranslationPass`](./packages/astro/src/translation/run.ts). Astro-specific
setup remains in the integration entry.

```mermaid
sequenceDiagram
  participant Astro
  participant Integration as astro/src/index.ts
  participant Run as translation/run.ts
  participant Cache as local index and R2
  participant Content as Astro content layer

  Astro->>Integration: astro:config:setup
  Integration->>Run: runTranslationPass()
  Run->>Cache: override, local index, R2, or provider
  Run-->>Integration: staged files and run metadata
  Integration->>Integration: publish custom-loader bridge
  Astro->>Content: content sync
  Content->>Content: regular siblings read staged files
  Content->>Integration: custom-loader siblings use bridge
  Astro->>Integration: astro:build:done
  Integration->>Integration: emit build report
```

Translation must run during `astro:config:setup` because Astro syncs content
before `build:start`. See [`ARCHITECTURE.md#hook-timing`](./ARCHITECTURE.md#hook-timing).

## Where Changes Belong

| Change                                                                | Package / subpath |
| :-------------------------------------------------------------------- | :---------------- |
| Change prompts, batching, retry behavior, or translator contracts     | Core root         |
| Parse or reconstruct a portable content format                        | Core `/adapters`  |
| Add or change an external AI transport                                | Core `/providers` |
| Add or change a shared catalog CLI command                            | Core `/cli`       |
| Change Astro options, files, R2, routing, middleware, content, or CLI | Astro             |
| Change EmDash options, storage, routes, or native admin UI            | EmDash            |
| Change central glossary management, releases, or the bundle it serves | Constellation     |

If a change requires Node, Astro, filesystem, or R2 APIs, it does not belong in
the core root, `/adapters`, or `/providers`. If a provider implementation starts
importing Astro config types, move that mapping back to the Astro package
instead.

## Boundary Enforcement

The boundaries are executable, not only documented:

| Contract                                                                                                                                                                | Enforcement                                                                                                                 |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------- |
| Package dependency graph, exports, tarball contents, and shared CLI host parity                                                                                         | [`scripts/check-packages.mjs`](./scripts/check-packages.mjs)                                                                |
| Core's and Constellation's portable entrypoints avoid Node and host imports; Constellation imports only Core's root, `/adapters`, `/catalog/translate` and `/providers` | [`tests/boundaries/reusable-packages.test.ts`](./tests/boundaries/reusable-packages.test.ts)                                |
| Of Constellation's entrypoints, only `/cloudflare/jobs` needs the Workers runtime                                                                                       | [`tests/boundaries/reusable-packages.test.ts`](./tests/boundaries/reusable-packages.test.ts)                                |
| Core's and Constellation's portable entrypoints execute under Workerd without `nodejs_compat`                                                                           | [`tests/workerd/`](./tests/workerd/) and [`scripts/check-workerd-portability.mjs`](./scripts/check-workerd-portability.mjs) |
| End-to-end extraction behavior remains stable                                                                                                                           | [`scripts/check-monorepo-baseline.mjs`](./scripts/check-monorepo-baseline.mjs)                                              |
| Public export documentation matches manifests                                                                                                                           | [`docs/scripts/check-exports.ts`](./docs/scripts/check-exports.ts)                                                          |
| Public packages version independently (Constellation is private)                                                                                                        | [`.changeset/config.json`](./.changeset/config.json)                                                                        |

The root [`package.json`](./package.json) builds in dependency order: core,
EmDash, Astro, then Constellation.

## Contributor Checklist

Before opening a package-affecting change:

1. Put the change in the lowest core layer that can own it without importing a
   higher layer.
2. Export it only if downstream consumers need it; package manifests are the
   public API source of truth.
3. Add or update the smallest boundary or behavior test that protects the
   contract.
4. Add a Changesets entry, regenerate `llms-full.txt` (`pnpm build:llms`) if
   agent docs changed, and run `pnpm verify`.

## Deeper Design References

Use these stable sections for implementation details:

- [Package boundaries](./ARCHITECTURE.md#package-boundaries)
- [Pipeline](./ARCHITECTURE.md#pipeline)
- [Invariants](./ARCHITECTURE.md#invariants)
- [Adapter contract](./ARCHITECTURE.md#adapter-contract)
- [Translator contract](./ARCHITECTURE.md#translator-contract)
- [Translation batching](./ARCHITECTURE.md#translation-batching)
- [Cache key](./ARCHITECTURE.md#cache-key)
- [Cache write order](./ARCHITECTURE.md#cache-write-order)
- [Runtime bridge](./ARCHITECTURE.md#runtime-bridge)
- [Routing shims](./ARCHITECTURE.md#routing-shims)
- [UI strings](./ARCHITECTURE.md#ui-strings)
