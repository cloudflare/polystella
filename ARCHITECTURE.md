# PolyStella Architecture

System-level design, hard invariants, implementation terms, and per-subsystem
reference. In-code comments stay tight ("why" only); this file is the
canonical home for the longer-form context.

For orientation, package ownership, and rules, see [`AGENTS.md`](./AGENTS.md).
For step-by-step contributor recipes ("add an adapter / a provider / a CLI
subcommand"), see
[`skills/polystella-contributor/SKILL.md`](./skills/polystella-contributor/SKILL.md).
For consumer-side wiring, see
[`skills/polystella-consumer/SKILL.md`](./skills/polystella-consumer/SKILL.md).
For the package graph and file map, see
[`PACKAGE_ARCHITECTURE.md`](./PACKAGE_ARCHITECTURE.md). For security design and
policy ownership, see [`.oss-scanner/threat_model.md`](./.oss-scanner/threat_model.md).

All cross-references in this doc and in `AGENTS.md` use **stable slug
anchors** (e.g. `#cache-key`), not section numbers. Inserting a new
section never invalidates an existing link.

---

## Contents

- [Overview](#overview)
- [Package boundaries](#package-boundaries)
- [Implementation terms](#glossary)
- [Invariants](#invariants)
- [Pipeline](#pipeline)
- [Hook timing](#hook-timing)
- [Staging vs cache directory](#staging-vs-cache)
- [Runtime bridge](#runtime-bridge)
- [Cache key](#cache-key)
- [R2 layout and branch dispatch](#r2-dispatch)
- [R2 bulk pre-list](#bulk-prelist)
- [Local staging index](#local-staging-index)
- [Dry-run vs live pass](#dry-run-vs-live)
- [Cache writes are post-translation](#cache-write-order)
- [URL rewriting layers](#url-rewriting)
- [Adapter contract](#adapter-contract)
- [Translator contract](#translator-contract)
- [Translation batching](#translation-batching)
- [Routing shims (standalone mode)](#routing-shims)
- [UI-strings pipeline](#ui-strings)
- [EmDash agent API](#agent-api)
- [Mode boundary](#mode-boundary)
- [Heartbeat](#heartbeat)
- [AbortSignal threading](#abortsignal)
- [Version constant](#version-constant)

---

## Overview

<a id="overview"></a>

PolyStella is an Astro integration that translates content into
additional locales at build time using AI, caches translations in
Cloudflare R2, and injects locale-prefixed routes for the translated
pages. The same orchestrator powers a standalone `polystella` CLI so
operators can run the pipeline outside `astro build`.

The direct in-process flow is exact:

```text
source/record -> adapter -> core -> provider -> core -> adapter -> output
```

There is no hosted core service or required network hop beyond the
selected provider transport.

```mermaid
flowchart TD
  setup["astro:config:setup or CLI"] --> workers["walk sources and process file-locale pairs"]
  prelist["R2 bulk pre-list"] --> workers
  workers --> override{"override present?"}
  override -- yes --> overrideStage["read verbatim, rewrite URLs, stage"]
  override -- no --> local{"local index and staged file match?"}
  local -- yes --> ready["keep staged bytes"]
  local -- no --> r2{"R2 cache hit?"}
  r2 -- yes --> cached["return cached bytes, rewrite URLs, stage"]
  r2 -- no --> translate["parse, extract, batch, and translate"]
  translate --> apply["apply translations and AI marker"]
  apply --> put["PUT post-apply bytes to R2"]
  put --> stage["rewrite URLs and stage"]
  overrideStage --> content["regular sibling collections read staged files"]
  ready --> content
  cached --> content
  stage --> content
  content --> routes["route shims inject /lang routes"]
  routes --> dist["Astro build emits dist"]
```

Two entry points share `runTranslationPass` in `packages/astro/src/translation/run.ts`:

- **Astro integration** (`packages/astro/src/index.ts`) — registers hooks, runs the
  pass, publishes the runtime bridge.
- **CLI** (`packages/astro/src/cli.ts`) — verb-style dispatcher. `translate`
  reuses `runTranslationPass`; `check-ui`, `sync-ui`, and `translate-ui`
  dispatch to the shared Node.js package and don't touch the markdown pipeline
  or R2.

## Package boundaries

<a id="package-boundaries"></a>

- `@cloudflare/polystella-core` owns `Segment`, glossaries, the
  `Translator` contract, prompt construction/response parsing, batching,
  retries, portable catalog lookup, and catalog AI translation. Its
  `/adapters` subpath owns portable format parsing, extraction, grouping,
  and translation application; `/providers` owns Workers AI HTTP/binding
  and Anthropic transports; `/cli` owns the Node.js catalog command
  handlers, filesystem drift/sync, config loading, and glossary loading.
- `@cloudflare/polystella-emdash` owns EmDash administrator policy, plugin
  declarations, storage, routes, native admin UI, catalog-only CLI host, and
  companion Astro runtime for catalog overrides.
- `@cloudflare/polystella-astro` owns Astro hooks, filesystem and R2 access,
  cache/marker/URL policy, routing, runtime APIs, catalog loading, and its CLI.
- `@cloudflare/polystella-constellation` (private) is a standalone central
  glossary manager that depends only on Core's root and `/providers` entrypoints: portable model,
  merge, releases, and HTTP API (`src/`, `src/server/`, `src/cloudflare.ts`),
  Node-only adapters and CLI (`src/node/`), and a prebuilt web UI (`ui/`).

Hosts own policy; Core implements what a host configures. See
[`.oss-scanner/threat_model.md`](./.oss-scanner/threat_model.md) for the
security ownership boundaries and linked tests.

Core's root, catalog, adapters, and providers entrypoints depend only on
standard Web APIs at runtime. They execute in Workers without
`nodejs_compat`; enabling the flag in a consumer remains supported. Node
imports may exist only under core's `/cli` subpath. Providers use
package-owned structural types for bindings and do not import generated
Cloudflare types.

Low-level exports moved to their owning packages during extraction. In
particular, `Segment`, `Glossary`, `Translator`,
`PermanentProviderError`, prompt helpers, and batching moved from the
Astro root to core; portable parsing/application moved to adapters; and
provider factories moved to providers. No compatibility shims preserve
the old low-level imports.

---

## Implementation terms

<a id="glossary"></a>

Vocabulary for working on the code. Product and domain terms, such as project, content item, glossary and preferred translation, are defined in [`UBIQUITOUS_LANGUAGE.md`](./UBIQUITOUS_LANGUAGE.md); rows that link there add only the code detail.

| Term                      | Meaning                                                                                                                                                                                                                                                                                 |
| :------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Adapter**               | A reusable `FileAdapter` implementation owning one file format (markdown, TOML, JSON, YAML). Astro wraps it with host policy as `FileTypeAdapter`. See [adapter contract](#adapter-contract).                                                                                           |
| **Segment**               | [Shared definition](./UBIQUITOUS_LANGUAGE.md#segment). In code, the `Segment` type in `packages/core/src/segment.ts`, emitted by `adapter.extractSegments`. Its ID is unique within one translation input: `body:N`, `fm:key`, `fm:key[i]`, or a dotted key path.                       |
| **Group**                 | [Shared definition](./UBIQUITOUS_LANGUAGE.md#group). In code, one section's ordered segments (e.g. all paragraphs under one heading) from `adapter.groupSegments`. Groups must flatten back to the extracted segments (Invariant 2); see [translation batching](#translation-batching). |
| **Batch**                 | [Shared definition](./UBIQUITOUS_LANGUAGE.md#batch). In code, one prompt round-trip's worth of segments, packed from groups under a token budget by `packGroupsIntoBatches`. Each batch carries its own document-context block.                                                         |
| **Marker**                | The AI-translation flag (e.g. `aiTranslated: true`) injected into output bytes by `adapter.applyTranslations` before the R2 PUT. Cache hits return the marker verbatim.                                                                                                                 |
| **Stage**                 | The act of writing translated bytes to `<root>/.astro/i18n-staging/<locale>/<sourcePath>`. Astro's content layer reads from here.                                                                                                                                                       |
| **Shim**                  | A generated `.astro` file under `<cacheDir>/polystella-shims/` that imports a source page and re-renders it under a locale-prefixed pattern.                                                                                                                                            |
| **Override**              | A hand-translated file at `i18n/overrides/<locale>/<mirrored-path>` that wins over AI output verbatim. Goes through URL rewriting but never written to R2.                                                                                                                              |
| **Drift**                 | A non-default-locale UI-string JSON disagreeing with the default-locale source: missing keys, extra keys, or `""` placeholders where the source is non-empty.                                                                                                                           |
| **Miss path**             | The code branch in the cache layer when an R2 GET returns nothing. Triggers translator + apply + PUT.                                                                                                                                                                                   |
| **Live phase / live run** | A run that actually translates (provider configured, `dryRun: false`). The pipeline only walks sources once in this mode.                                                                                                                                                               |
| **Bridge**                | `packages/astro/src/runtime/custom-loader-runtime.ts` — the symbol-keyed `globalThis` value holding live JS objects (R2 client, translators, glossaries) across `astro:config:setup` and sibling content collections at content-sync time.                                              |
| **Sibling collection**    | A per-locale content collection (`publications__pt-BR`, etc.) auto-registered by `polystellaCollections` alongside the user's source collection.                                                                                                                                        |
| **Branch dispatch**       | The three-mode R2 prefix selection (local / CI main / CI preview) driven by `WORKERS_CI_BRANCH` and `POLYSTELLA_CLI`. See [R2 dispatch](#r2-dispatch).                                                                                                                                  |

---

## Invariants

<a id="invariants"></a>

Hard contracts. Violating any of these breaks correctness or
production data. Always link back to the explanatory section when
adding new code that touches one.

1. **Cache key formula.** `hash = sha256(body + selectedFrontmatterValues + glossaryHash + modelId + optionalExtractionPolicyHash)`. Any change is a cache-wide invalidation. See [#cache-key](#cache-key).
2. **Group flattening.** `flat(adapter.groupSegments(...)) === segments` (reference-equal, order-preserved). Asserted at runtime. See [#translation-batching](#translation-batching).
3. **Apply before PUT.** `adapter.applyTranslations` must produce the exact bytes that get PUT to R2; any AI-translation marker is woven in inside `apply`, never after. Cache hits return the PUT bytes verbatim. See [#cache-write-order](#cache-write-order).
4. **Local cache index write isolation.** Pool workers read from `localCacheIndex` (immutable for the run) and write to `nextLocalCacheIndex` (accumulated, persisted at end). A worker MUST NOT read from `nextLocalCacheIndex`. See [#local-staging-index](#local-staging-index).
5. **Bridge timing.** `setRuntimeBridge` is called inside `astro:config:setup`; custom-loader siblings read it at content-sync time, which happens between `config:setup` and `build:start`. Translation MUST run in `config:setup` so staged files exist before regular sibling loaders execute. See [#hook-timing](#hook-timing).
6. **URL-rewrite idempotence.** Both layers (`adapter.rewriteUrls` + `rewriteInternalLinks`) must be safe to apply twice. Overrides re-rewrite without doubling prefixes. See [#url-rewriting](#url-rewriting).
7. **Path separator convention.** R2 keys use forward slashes (POSIX); local filesystem paths use `path.sep`. Sources are walked relative to project root, then joined per target.
8. **Permanent vs retriable provider errors.** Only `PermanentProviderError` short-circuits `translateBatch`'s retry loop. Wrap 4xx (400/401/403/404/422); everything else retries with exponential backoff, except output exhaustion: `OutputExhaustedError` is never resent as is, but split into smaller requests within the batch's one attempt budget. One exception, only when the caller passes a fallback chain and a later model is left: an error about the current model alone (`ModelUnavailableError`, thrown or as the `cause`, or one segment that ran out of output tokens on its own) moves the batch to the next model at once, within the same budget, even when the error is permanent. See [#translator-contract](#translator-contract).
9. **No `any`, no `!` outside tests.** Strict tsconfig flags are all on (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `noFallthroughCasesInSwitch`). Use `unknown` + type guards; for optional properties accepting explicit `undefined` from callers, declare `foo?: T | undefined`. Exception: files copied from the Nimbus component registry into `docs/src/components/ui/` may keep their `!`; our own code in the docs follows the rule.

---

## Pipeline

<a id="pipeline"></a>

`runTranslationPass` (in `packages/astro/src/translation/run.ts`) is the
orchestrator. Same function powers both the Astro integration and
the `polystella translate` CLI subcommand. Zero direct dependency on
Astro's types so the CLI can run without Astro on the import path.

Sequenced steps:

1. Load glossaries (`packages/astro/src/glossary/`). A `bundle` source makes one request and splits it per locale.
2. Walk sources (`packages/astro/src/source/walk.ts`) — respects `include` / `exclude`.
3. Bulk pre-list R2 once per (prefix × locale) — populates an
   in-memory existence predicate (see [#bulk-prelist](#bulk-prelist)).
4. Read the local staging index (see [#local-staging-index](#local-staging-index)).
5. Run a worker pool over (file, locale) pairs with
   `runWithConcurrency` (`packages/astro/src/source/pool.ts`).
6. Per pair: check override → short-circuit on local-skip → check R2 →
   translate → apply → PUT → rewrite URLs → stage.
7. Persist `nextLocalCacheIndex` to disk.
8. Prune R2 keys not touched this run (within the configured prefix
   only — never cross-prefix).
9. Return `RunTranslationResult` to the caller (build report fields,
   glossaries, counts, abort status).

`runTranslationPass` does NOT inject routes/shims, run UI-strings drift
detection, or write the build report. Those are caller responsibilities
— the integration and the CLI each handle them differently.

---

## Hook timing

<a id="hook-timing"></a>

Translation runs in `astro:config:setup`, NOT `build:start`. This is
the single most surprising ordering constraint in the integration.

`polystellaCollections` registers per-locale sibling content collections
whose loaders read from `<stagingDir>/<locale>/<collection>/...`. Astro
syncs the content layer **between `config:setup` and `build:start`**.
If we staged in `build:start`, the siblings would already be empty
when sync ran and the runtime dispatcher would always fall back to
source. Don't move staging later in the lifecycle without re-doing
the sibling loader contract.

`astro:build:done` emits `dist/i18n-r2-report.json` and logs the
custom-loader summary.

---

## Staging vs cache directory

<a id="staging-vs-cache"></a>

Translated bytes land at `<root>/.astro/i18n-staging/{locale}/...` —
under the **project root**, not `config.cacheDir`. `cacheDir` resolves
to `<root>/node_modules/.astro/` by default, which would desync from
where `polystellaCollections` reads.

Shims (the locale-prefixed route stubs Astro injects) do live under
`cacheDir` because Astro imports them via the path returned from
`injectRoute` — the indirection insulates them from the staging
location.

---

## Runtime bridge

<a id="runtime-bridge"></a>

Custom-loader sibling collections run after the integration's `config:setup`
returns, at content-sync time. Unlike regular file and glob siblings, which
read staged files directly, custom-loader siblings need live JS objects (R2
client, translators, glossaries) that cannot be serialised through the
`polystella:runtime-config` virtual module.

The bridge in `packages/astro/src/runtime/custom-loader-runtime.ts` is a
symbol-keyed `globalThis` value populated by `setRuntimeBridge` during
`config:setup` and read by sibling loaders at sync time. The global survives
Vite module-graph reloads while Astro runs both halves in one process.

`publishRuntimeBridge` in `index.ts` reuses glossary maps returned by
`runTranslationPass` when available and loads them from disk when the file
pass did not run. It constructs the translators and R2 client needed by
custom-loader siblings.

---

## Cache key

<a id="cache-key"></a>

R2 keys are content-addressed:

```
hash = sha256(body + selectedFrontmatterValues + glossaryHash + modelId + optionalExtractionPolicyHash)
```

Inputs:

- **`body`** — the raw source bytes.
- **`selectedFrontmatterValues`** — only the frontmatter fields the
  adapter considers translatable (or URL-rewrite targets). Editing
  untranslated fields (e.g. an internal `id`) doesn't invalidate the
  cache.
- **`glossaryHash`** — `hashGlossary(...)`. Changing a glossary entry
  re-translates the whole corpus for that locale.
- **`modelId`** — the per-locale resolved model. Switching models is
  an explicit invalidation. With Core's `fallbackTranslators`, a result
  can hold another model's translations; no host passes a fallback chain
  yet. A host that does owns the cache side: it must read the model that
  produced each translation (`TranslationOutcome.modelId`) before
  caching, so a fallback model's output is never stored under the main
  model's key. The formula itself does not change.
- **`optionalExtractionPolicyHash`** — included by adapters whose
  extraction boundaries are configurable. Markdown/MDX includes the
  `markdown.parser` choice; MDX also includes normalized JSX/static-data
  rules.

**Not in the hash:**

- The integration version (`POLYSTELLA_VERSION`). Recorded in R2
  metadata for diagnostics; a `0.x → 0.y` bump doesn't re-translate.
- `markdown.contextKeys` and the resulting per-batch document-context
  block — editing them doesn't bust the cache (see [#translation-batching](#translation-batching)).
- `noPrefixUrls` and other URL-rewriting config — applied
  post-cache (see [#url-rewriting](#url-rewriting)).
- Inflection rules and `matchInflections`, including a glossary bundle's
  top-level `inflectionRules`. A bundle producer that changes them changes
  the `version` of each locale whose matching they affect; Constellation
  does this for each locale with an entry that has inflections on, when the
  change is to the project's source language or the locale's own.

This is **Invariant 1**. Any change to the formula is a cache-wide
invalidation. Treat its stability as part of the public contract.

---

## R2 layout and branch dispatch

<a id="r2-dispatch"></a>

Three logical writers, distinguished by env-var signals:

| Mode             | Detection                                 | `r2.prefix`                         | `r2.readFallbackPrefixes` | `r2.readOnly` | Behaviour                                                                                                                                                                                               |
| :--------------- | :---------------------------------------- | :---------------------------------- | :------------------------ | :------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Local build      | neither env var set                       | `i18n/`                             | _(none)_                  | `true`        | Reads main's cache; on miss, translates locally and stages without writing to R2. A developer's machine can never overwrite production data.                                                            |
| CI build (main)  | `WORKERS_CI_BRANCH=main`                  | `i18n/`                             | _(none)_                  | `false`       | Production cache; the sole writer of `i18n/`.                                                                                                                                                           |
| CI build (other) | `WORKERS_CI_BRANCH=<other>`               | `previews/<sanitized-branch>/i18n/` | `["i18n/"]`               | `false`       | Preview cache; reads main's translations on miss, only writes its own variants under `previews/`.                                                                                                       |
| Explicit CLI     | `POLYSTELLA_CLI=1` + branch-from-anywhere | as above (per resolved branch)      | as above                  | `false`       | `polystella translate` (often wrapped as `pnpm translate` in consumer repos) writes to R2 per the branch's prefix. Branch resolution: `--branch` flag → `WORKERS_CI_BRANCH` env → `git rev-parse HEAD`. |

`readFallbackPrefixes` is the read-only consult list for cache misses
against the primary `prefix`. First hit wins; bytes are returned
verbatim and **not** promoted into the primary prefix (no implicit
cross-prefix copies). This keeps writes deterministic and
branch-isolated.

Branch sanitization (`[^a-zA-Z0-9_-]+` → `-`, trim) lives in the
consumer's `polystella.config.mjs`, not the package.

---

## R2 bulk pre-list

<a id="bulk-prelist"></a>

Before the live worker pool starts, `runTranslationPass` fans out one
`r2.list(prefix + locale + "/")` per (prefix × locale) pair and
populates an in-memory `Set<string>` of every cached key. The cache
layer takes an optional `existsInCache: (key) => boolean` predicate
and uses it to short-circuit the `r2.get(key)` round-trip when the
key is known to be absent.

Trade-offs:

- **Small/empty cache** — one list call returns zero results, obvious win.
- **Large cache** — `>10k` keys per locale, list pagination cost can
  exceed the savings. Operators opt out via `r2.bulkListOnStart: false`.
- **Correctness** — the set is populated before any write, and each
  pair has a unique cache key, so writes from one pair never affect
  lookups for another. No staleness window.
- **Failure mode** — if the list throws (transient R2 outage), we log
  a warning and the worker falls back to per-pair GETs. Build still
  completes correctly, just slower.

---

## Local staging index

<a id="local-staging-index"></a>

`<stagingDir>/.polystella-index.json` tracks the source hash of every
(file, locale) pair last staged. Subsequent runs use it to
short-circuit unchanged pairs entirely — no R2 GET, no staging write.

Two maps are involved:

- `localCacheIndex` — read once at the start of the run, immutable
  during the run.
- `nextLocalCacheIndex` — each pool worker writes its outcome here;
  the map is persisted at the end.

The split keeps the skip decision deterministic — a worker can't
accidentally observe another worker's just-written entry as a
"skip me" signal. This is **Invariant 4**.

---

## Dry-run vs live pass

<a id="dry-run-vs-live"></a>

`runTranslationPass` runs ONE walk per source in live mode. The
separate dry-run pass exists only when the run is non-live
(`dryRun: true` or no provider configured); it counts pairs and
optionally — under `LOG_LEVEL=debug` — emits the planned R2 keys.

Live runs compute the cache key naturally inside the worker, so the
dry-run "preview the work" pass would be pure duplication. The two
passes are mutually exclusive.

`adapter.parse` is called once per source per live run. Adapter `parse`
should still be idempotent — calling it twice during debugging or in
tests must not produce different output.

---

## Cache writes are post-translation

<a id="cache-write-order"></a>

The cache layer (`packages/astro/src/storage/cache.ts`) is format-agnostic. On a miss
it:

1. calls the translator,
2. calls the caller-supplied `apply` closure to splice translations
   back into source bytes,
3. PUTs the resulting bytes to R2 verbatim and returns them to the
   caller for staging.

Any AI-translation marker (e.g. `aiTranslated: true` baked into
frontmatter) is the caller's responsibility — it must be woven into
`apply` **before** the PUT so later cache hits return the marker
verbatim and timestamps stay truthful. This is **Invariant 3**. Never widen
the AI-translation marker contract without also bumping the cache key
formula ([#cache-key](#cache-key)), because cache hits return the cached
bytes verbatim and existing caches must remain interpretable.

`readOnly: true` skips the PUT but still returns the translated bytes:
the translator was already paid for; `readOnly` governs cache writes,
not the translation pipeline itself.

---

## URL rewriting layers

<a id="url-rewriting"></a>

Post-cache, staged bytes go through two URL rewrites:

1. **Adapter-specific key-path rewriting** for frontmatter URL keys
   (markdown) or structured URL paths (TOML/etc.) via
   `adapter.rewriteUrls`.
2. **Inline-link rewriting** via `rewriteInternalLinks` over bytes —
   markdown-only (structured-data formats have no body links).

Both layers share `rewriteUrlIfInternal` underneath, so `noPrefixUrls`
exemptions apply uniformly. Both layers are idempotent
(**Invariant 6**) — overrides re-rewrite without doubling prefixes.

---

## Adapter contract

<a id="adapter-contract"></a>

Every reusable file format implements `FileAdapter` in
`packages/core/src/adapters/adapter.ts`. Astro wraps it with cache selection,
`noTranslate`, URL, document-context, marker, and parser policies in
`packages/astro/src/parsing/`, then registers it in
`packages/astro/src/parsing/registry.ts`.

The Astro wrapper's abbreviated superset shape:

```ts
interface FileTypeAdapter<TParsed = unknown> {
  readonly extensions: readonly string[]; // [".md", ".mdx"]
  parse(source: string, sourcePath?: string): TParsed; // pure; throws on syntactic errors
  extractSegments(parsed, source, opts): Segment[]; // emit translatable units
  applyTranslations(parsed, source, translations, opts): string; // → output bytes (Invariant 3)
  selectedValuesForHash(parsed, source, opts): Record<string, unknown>; // feeds the cache hash
  peekNoTranslate(parsed): boolean; // `noTranslate: true` opt-out
  rewriteUrls?(bytes, opts): string; // post-cache, idempotent
  groupSegments?(parsed, segments): Segment[][]; // for batching (Invariant 2)
  documentContext?(parsed, opts): string | undefined; // per-batch system-prompt framing
}

interface Segment {
  id: string; // body:N | fm:key | fm:key[i] | dotted.path
  text: string; // never empty
  context?: string; // segment context hint, sent beside the text
  headingPath?: readonly string[]; // section headings, broadest first
}
```

**ID grammar.** Segment IDs are unique within one translation input
(for a file adapter, one file) and round-trip verbatim through the
translator. Markdown uses `body:n` / `fm:key` / `fm:key[i]`, with a key
that would read as an item or break a marker line quoted
(`fm:["tags[0]"]`); structured-data adapters use dotted key paths. The grammar only needs
to be self-consistent within an adapter.

**Key paths.** `key-paths.ts` parses `a.b`, `items[0]`, the one-level
wildcards `*` and `[*]`, a last `**` (every string below, arrays
included), quoted keys (`["a.b"]`, a JSON string) and `.` (the
document itself). Paths from a rule with `**` or a quoted key quote
every key that would not read back as itself, escaping `@` so an ID
never breaks a marker line; such rules skip fields under the reserved
names `parsePath` rejects. When such a rule is among a document's rules,
`resolveConcretePaths` deduplicates by field rather than by spelling, so
`*` and `**` never select one field twice. Rules with neither keep the older
unquoted form, so their concrete paths, and with them Astro's
`selectedValuesForHash` and the cache key, stay byte-identical; a
literal dotted key reached through `*` still reads the nested path.

**JSON documents vs catalogs.** The caller picks the path; Core never
guesses from the data's shape. `jsonAdapter.extractSegments` throws
when no `translatableKeys` rule selects fields for the document, before
any model call; the Astro wrapper skips such a file instead. A catalog
needs no selection. A JSON field that fails keeps its source text
(`applyTranslations` leaves any field without a translation as it
was) and is reported by its key path; a failed catalog message is left
out (`tokenFailures`). In `translateSegments`, a field still failing
its markup, glossary, untranslated or host validator check when its batch's budget is
spent is reported per field: with `partialResults` as a failed
[outcome](#translator-contract) while the other fields come back in
`translations`, otherwise by `InlineMarkupError`, its subclasses
`GlossaryMismatchError` and `UntranslatedError` (see [inline markup
placeholders](#translation-batching)) or a validator error. Fields named
`text` or `_context` have no special meaning; hints travel on
`Segment.context`. A root string, replaced whole, gets no
`topLevelAdditions`, so no AI marker.

**Cache-key composition.** Today every adapter feeds the same hash:
`body + selectedSnapshot + glossaryHash + modelId`. For structured-data
adapters, hashing the full body is over-conservative — non-translatable
fields shouldn't bust the cache. A planned variant scopes this to
declared translatable paths.

**First-registered wins.** The registry silently ignores subsequent
registrations for the same extension. Tests that need a clean slate
call `resetRegistry()` before registering.

**MDX vs MD routing.** `.mdx` uses MDX syntax rules (imports/exports, JSX,
expressions); `.md` stays plain Markdown. Route strictly by file extension
and never apply MDX rules to `.md`.

---

## Translator contract

<a id="translator-contract"></a>

One `Translator` per (provider, locale). Two concrete providers ship:
Workers AI and Anthropic. Both speak the same prompt-and-JSON-back
contract enforced by `packages/core/src/prompt.ts`.
`packages/astro/src/translation/provider.ts` only maps validated Astro configuration
to the concrete factories in `packages/core/src/providers/`.

```ts
interface Translator {
  readonly modelId: string; // resolved per-locale; in cache key
  translate(
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    onResponse?: (info: ProviderResponseInfo) => void, // finish reason, reasoning size, token usage
  ): Promise<string>; // raw text; caller parses
}
```

`translateBatch` records `onResponse` info on each attempt event and
attaches it to a failed attempt's error as `providerResponse`, so
server logs show why a reply failed. Workers AI translators also take
model `params` (extra input such as `reasoning_effort`; keys
PolyStella sets are rejected; `enable_thinking` is moved into
`chat_template_kwargs`, because Workers AI ignores it at the top level).
Both providers take `temperature` and three deadlines: `timeoutMs`
(total), `firstTokenTimeoutMs` and `idleTimeoutMs`
([`model-settings.ts`](./packages/core/src/providers/model-settings.ts)).
Unset, nothing changes: no temperature is sent, and only streamed
replies get deadlines (60 s first token, 30 s idle, 10 minutes total).
A model that refuses a temperature (Claude 4.7 and later) or a value
out of range throws `PermanentProviderError` when the translator is
built, before any call; `modelAcceptsTemperature` lets hosts refuse
earlier. None of these settings is in the cache key. Requests follow
each model's documented schema, chosen
by model id: DeepSeek gets `max_completion_tokens` and
`reasoning_effort: "none"` unless `params` set an effort or turn
thinking on; every other model, GPT OSS included, gets `messages` and
`max_tokens`. Replies are read by their shape (a chat completion,
`{ response }`, or Responses-style `output` items in any order), never
by model or position. Requests
never carry `response_format` or `guided_json`: a JSON schema would
fight the marker reply format, and `params` can't set `temperature`
either. DeepSeek and GLM replies are streamed by default; Anthropic
replies stream once a first-token or idle deadline is set. Each stream
is collected ([`stream.ts`](./packages/core/src/providers/stream.ts))
into the provider's single-reply shape, so the rest of the reply path
is shared. First-token, idle and total deadlines throw
`ProviderTimeoutError`, and a stream that ends before its finish reason
is never accepted. An Anthropic overload reported mid-stream confirms
the model unavailable, as the same HTTP error does, so a fallback chain
moves on. A binding result that isn't JSON, such as a stream
the request didn't ask for, fails instead of becoming text. A timeout
aborts the HTTP request; the binding takes no signal, so PolyStella
stops waiting (cancelling a streamed reply) while the upstream call may
continue. `ProviderTimeoutError` is retriable.

Permanent vs retriable (**Invariant 8**):

- `PermanentProviderError` short-circuits `translateBatch`'s retry
  loop. Wraps HTTP 400, 401, 403, 404, 422.
- `OutputExhaustedError` means the model stopped at its output token
  limit, so the reply is incomplete. Translators throw it from the
  provider's own stop field (Workers AI `finish_reason: "length"` or
  Responses-format `incomplete_details.reason: "max_output_tokens"`,
  Anthropic `stop_reason: "max_tokens"`), never from error text, and
  report usage through `onResponse` first. Resending the same request
  can't help, so `translateBatch` splits it instead
  ([#translation-batching](#translation-batching)). It stops at once,
  with `segmentId` set, when one segment runs out on its own.
- Everything else (5xx, network, rate limits, parse failures, model
  hallucinations) retries via `p-retry` with exponential backoff while
  the batch's budget has a call left. Production callers pass
  `retryMinTimeoutMs: 100`, `factor: 2`, `randomize: true`.
- Don't widen the permanent set without thinking about what flaky
  responses might wrongly skip retry.
- **Fallback chain exception.** It applies only when the caller passes
  `fallbackTranslators` and a later model is left. Then an error about
  the current model alone moves the batch to the next model at once,
  without that model's retry or its backoff wait: a
  `ModelUnavailableError`, thrown or as the `cause` of the error the
  provider would throw anyway, or an `OutputExhaustedError` on one
  segment alone. That holds even when the
  error is a `PermanentProviderError`. Any other `PermanentProviderError`
  (credentials, a bad request) still stops the whole call, and so does
  cancellation. On the last model, or with no chain, every error is
  handled as above, so a call without a chain behaves as before.

**Model unavailability.** The built-in HTTP providers set a
`ModelUnavailableError` as the `cause` only when the provider confirms
it in a structured field, never from message text. The status still
picks the error class, so a permanent one stays permanent:

- Workers AI REST `errors[].code`: no such model (5007), invalid model
  id (3042), not allowed for this account (5018, 3041), model terms not
  accepted (5016), needs a paid plan (5035), deprecated (5028), out of
  capacity (3040). Account limits (3036) are rate limits and are
  retried like any other.
- Anthropic `error.type`: `not_found_error` (the messages endpoint is
  fixed, so it means the model) and `overloaded_error` (529 or 503).
- Workers AI binding errors carry their code only in the message, so
  they never confirm it; with a chain they move on after the model's
  retry like any other failure.

A host translator can throw `ModelUnavailableError(modelId)` itself, or
pass it as the `cause` of a `PermanentProviderError`.

<a id="provider-error-info"></a>

**Provider error data.** `providerErrorInfo(error)` gives
`ProviderErrorInfo` for a failed provider call: `kind`, `status`, `code`
and `retryAfterMs` ([`provider-error.ts`](./packages/core/src/provider-error.ts)).
It only informs hosts: retries, splits and the fallback chain never read
it. The translators set it as a non-enumerable `providerError` on the
error they throw, or on the one `fetch` or the binding threw, so class,
message and identity stay and it survives `translateBatch`; a failed
outcome has it as `providerError`.

- `busy` is a rate limit or no capacity, `down` an outage, a timeout or a
  lost connection, `refused` a request that will fail again. A known
  provider code decides, then the status: 425, 429 and 529 are `busy`,
  other 4xx except 408 and 409 `refused`, the rest `down`. A `refused`
  status outside the permanent set, such as 413, is still retried.
- Workers AI 3021 (requests per minute, not in its error table), 3036
  (free daily allowance used up) and 3040 (no capacity) are `busy`. The
  binding's code is read from the start of its message, `3040: …`, the
  one place error text is read.
- An error reported inside a reply has status 200. A binding rejection
  has no status and no wait, because the binding drops both.
- It never holds provider text: a Workers AI code must be a number, and an
  Anthropic one a documented `error.type`.
- Cancellation, `OutputExhaustedError` and an unusable reply have none,
  and a permanent error without data is `refused`, also when an injected
  `fetch` or binding throws it.
- A custom translator's data is read field by field, and a field of the
  wrong type or range is left out.

**Fallback chain.** A [fallback chain](./UBIQUITOUS_LANGUAGE.md#fallback-chain)
is opt-in: `translator` followed by the caller's `fallbackTranslators`,
in order, on `translateBatch`, `translateSegments`,
`translateCatalogEntries` and `translateUiStringsForLocale`. Entries
are `Translator` instances, because hosts own providers, credentials
and model allowlists; Core never picks a model itself, and an allowlist
is not a chain. The chain lives on each batch's attempt budget, which
it never grows: each model with another after it gets two calls, its
first and one retry, then the next call goes to the next model; the
last model gets every call left. With `maxRetries: 4` and models A, B,
C, a batch that keeps failing calls A, A, B, B, C; with `maxRetries: 0`
only A. Retries, output-exhaustion halves and corrective resends all
take their model from the budget, so only work still unresolved
reaches the next model, and a half split from a batch can go to a
different model than its sibling. Requests that share a budget at once
(resends split to fit the prompt ceiling) claim each call and its model
in the same step, so no turn in the chain is taken twice or skipped.
Each call's attempt event names the
model it went to, so outcomes, `attempts` and `usage` follow the
models that were called. With `partialResults`, a segment still failing
when the chain and budget are spent is a failed outcome naming the
last model tried.

**Recovery and outcomes.** A reply that can't be parsed (a missing
marker, a body that isn't JSON, a stream that ended early) is discarded
whole and retried while the batch's budget has a call left; Core never
guesses where one segment's text ends. Models invent
segments, so a marker-like line with an unknown id is skipped with the
text after it, unless the segment's source has such lines itself
(`@@ -1,3 +1,3 @@`, also indented or quoted): then as many are kept as
text and more count as unparsed, after dropping an unindented one that
closes the answer unless the source has that same line. One marker that
comes twice with different text counts as unparsed too.
Only parsed replies to smaller requests after output exhaustion
survive. A parsed reply's segments that fail a check (placeholders,
inline markup, a strict glossary entry, text still in the source
language, a blocking validator finding) are resent alone, with what was
wrong, while the batch's budget has a call left; the others are kept. `translateSegments`,
`translateCatalogEntries` and `translateUiStringsForLocale` return
`outcomes`, one [`TranslationOutcome`](./UBIQUITOUS_LANGUAGE.md#translation-outcome)
per segment or catalog key: `translated` with the text and the model
whose reply was kept, or `failed` with `codes` and readable `reasons`; both carry
`attempts` (provider calls that carried it, across retries, splits and
resends), glossary `warnings` and validator `findings`. `usage` sums
token usage per model over every call. A provider error becomes the
first line of its message, so response bodies and raw replies stay out.
By default a failure still throws as before. With `partialResults`
([partial result](./UBIQUITOUS_LANGUAGE.md#partial-result)), a segment
still failing when its budget is spent, a batch whose provider call
still fails, or a segment over the [prompt ceiling](#translation-batching)
on its own becomes a failed outcome and the rest is returned.
Cancellation, `PermanentProviderError` and a
validator that throws or returns invalid findings throw either way.
The catalog fill leaves failed messages out with or without it; the
flag only stops a provider failure from throwing away other batches,
and applies the prompt ceiling.

**Failure codes.** A failed outcome's `codes`
([failure code](./UBIQUITOUS_LANGUAGE.md#failure-code),
`TRANSLATION_FAILURE_CODES` in `outcomes.ts`) name each kind of problem
in `reasons` once, for a program to act on. `reasons` and `warnings`
can quote the glossary; codes never do. The check or error class that
finds a problem sets its code, never the wording of a message: each
output check has its own, `OutputExhaustedError` gives
`OUTPUT_TOO_LONG`, the internal `IncompleteReplyError` (thrown by
`parseResponse`, and by the built-in providers for a reply with no text)
gives `INCOMPLETE_REPLY`, and any other error of the call gives
`PROVIDER_ERROR`. A failed call gives its code to every segment of its
batch still without an answer. A segment whose corrective resend fails
keeps the codes of its last check and adds the resend's. Codes are not
on `TokenValidationIssue`, because EmDash returns those to its clients.
Glossary `warnings` and validator `findings` are separate fields, so a
kept translation needs no code.

<a id="deadline"></a>

**Deadline.** `translateSegments`, `translateCatalogEntries` and
`translateUiStringsForLocale` take `deadline`, a
[time](./UBIQUITOUS_LANGUAGE.md#deadline) in epoch milliseconds that
several calls can share. When it passes, no provider call starts,
running ones are cancelled and finished work is kept; segments that
still had work to do fail with `DEADLINE_EXCEEDED` beside the codes of
their last check. As with any failure, that needs `partialResults`:
without it, a call with work left throws. Not set by Astro, EmDash or
the CLIs.

- [`deadline.ts`](./packages/core/src/deadline.ts) owns one controller,
  one timer and one listener per Core call. Its signal, for cancellation
  or the deadline, goes to provider requests and retry waits, never to
  the host's validator.
- It hangs on the attempt budget, which every call of both paths goes
  through: `takeCall` checks the clock before it counts a call, and each
  model of the chain is wrapped so that waiting for it ends in time even
  when it ignores its signal, as the Workers AI binding does.
- Checks still run on replies that came in time. The host's validator is
  one of them: it gets only the caller's `signal`, so a slow one holds
  the call past the deadline, and the host has to bound it.
- It never counts against a model: no retry, fallback or split follows.
  A cut call has its attempt event and counts in `unreportedCalls`.
- What came first stands. A permanent error still throws, and a segment
  that failed with no call left keeps only its own codes. p-retry
  reports an aborted signal over how the attempt ended, so both retry
  loops restore that result. Cancellation wins when both happened.
- A provider error whose retry the deadline cuts off gives
  `DEADLINE_EXCEEDED` alone; its attempt event has the error.
- It doesn't pass while a [checkpoint](#checkpoints)'s saved answers are
  taken, so a passed one still returns what was accepted, also when the
  last saved call ended in a permanent error.

<a id="checkpoints"></a>

**Checkpoints.** `translateSegments` and the catalog calls take
`onCheckpoint` and `continueFrom`, so a caller can stop between two
provider calls and [go on later](./UBIQUITOUS_LANGUAGE.md#checkpoint) in
another process. Not set by Astro, EmDash or the CLIs, and without them
nothing changes.

- [`checkpoint.ts`](./packages/core/src/checkpoint.ts) saves the calls,
  not the state they led to. Going on runs the same code again, and
  `sendBatch`, which every request of both paths goes through, takes the
  saved answers before it makes a call. Calls used, the place in the
  fallback chain, splits and corrections follow from them.
- That works because a translation depends only on its input, options and
  answers. Anything else that changes a request or a check would break
  it, so the validator's findings are saved too, one list per check, also
  without a validator, and requests go one after another. Findings from
  after the deadline are not saved: that check may have seen only part of
  the answers, and the rest would then pass unjudged.
- A saved answer costs no retry delay, and the caller's `onBatchAttempt`
  and `onRetry` don't see it. The attempt ledger does.
- A checkpoint is refused with `CheckpointError` before any provider call
  when its shape, version or input hash is wrong, or when the requests
  differ from the saved ones. The hash covers everything that shapes
  requests and Core's checks, so an option that does must be added to
  `fingerprintOf`. It can't cover the validator, a function.
- Whatever `onCheckpoint` throws aborts the call like a cancellation, so
  no retry or partial result holds it up.
- Provider errors are saved as how Core reacts to them, never their text,
  which can quote the provider or a key. The live error is replaced the
  same way, so stopped and uninterrupted translations end alike.
- **Raise the version** when an earlier release's checkpoint would be read
  wrong or no longer fit: a changed field, hash, or meaning of one. The
  test that continues from
  [`checkpoint-v1.json`](./packages/core/tests/fixtures/checkpoint-v1.json)
  fails then. Save the file again under the new version, never to make
  the test pass under the old one.

**Model resolution.** `resolveModelId(spec, locale)` returns either the
string `spec` directly or `spec[locale] ?? spec.default`. The result
folds into the cache key — switching models for a locale invalidates
that locale only.

**Workers AI `maxTokens` default.** Workers AI's own default output limit is
too low for multi-segment JSON responses. Our schema defaults `maxTokens` to
`8192`; lowering it truncates multi-segment translations into invalid JSON.

<a id="host-model-settings"></a>

**Model settings in the hosts.** Astro (`provider`), the CLI config
(`polystella.config.mjs` `provider`) and EmDash (`provider`) each take
`temperature`, `timeoutMs`, `firstTokenTimeoutMs` and `idleTimeoutMs`
beside `maxTokens`, and pass them to the Core factories only when set, so
unset keeps today's requests. Each host refuses a temperature for a model
`modelAcceptsTemperature` rejects when its configuration loads (Astro
`resolveOptions`, CLI `resolveCatalogConfig`, EmDash options and
settings validation), naming the model, before any translation. None of
them is in the [cache key](#cache-key). EmDash layers them: a run's
settings, then the administrator's Translation settings, then `provider`.
`provider.limits` (`maxTokens`, `temperature` and the three timeouts) are
upper bounds checked server-side when settings are saved or a run starts;
a stored value, or a queued job's, that a later limit excludes is ignored. Without a limit, a
ceiling in `contracts.ts` applies.

---

## Translation batching

<a id="translation-batching"></a>

Token-aware batching plus per-batch document-context injection.
Replaces an earlier "one prompt per file" path that truncated
multi-segment files on the model's output-token cap.

**Heading-anchored grouping (markdown).** The markdown adapter's
`groupSegments` walks the AST in DFS order and partitions emitted
segments into groups: every heading node starts a new group;
paragraphs and table cells append to the current group; frontmatter
segments form a single trailing group regardless of body shape. The
invariant `flat(groups) === segments` (reference-equal,
order-preserved) is asserted at runtime — this is **Invariant 2**.
Adapters that don't implement `groupSegments` fall through to a
single-group default in `translateSegments`, which then packs by
token budget alone. The shared block walker also gives every body
segment its `headingPath`: the plain text of the headings of the
section it belongs to, broadest first, the section's own heading last
(link URLs, raw HTML and MDX expressions left out). A heading inside a
blockquote, list item or JSX block applies only within that container.
Text before the first heading gets none. `splitMarkdownText` sets the
same paths, so EmDash Markdown fields get them too.

**Token-aware packing.** `packGroupsIntoBatches` (in
`packages/core/src/batch.ts`) is a pure function over `Segment[][]`.
Greedy-fills batches under a soft input-token budget
(`provider.batchInputTokenBudget`, default `4000`) using
`Math.ceil((id + text + 8) / 4)` per segment, plus `id + context + 8`
characters when it has a segment context hint and, for heading paths,
each distinct path once plus the ids listed under it — the `+8` covers the
marker line overhead, the `/4` is a pessimistic char→token heuristic
(under-packs for CJK, which is the safer side of the trade-off).
When a single group exceeds the budget alone, the function falls back
to paragraph-by-paragraph splitting within that group and emits
`logger.warn` so operators see the degraded case.

**Per-batch document context.** The markdown adapter's
`documentContext` reads `markdown.contextKeys` (per-glob → key list,
opt-in, default `{}`) and emits one `<Title-Cased Key>: <one-line
value>` line per resolved string-typed frontmatter value. Injected
into every batch's system prompt under a `DOCUMENT CONTEXT (for
terminology only; do not translate this block):` preamble. The "do
not translate this block" clause is load-bearing — small instruct
models occasionally echo context segments back as translation markers
without it. Catalog callers pass the same `documentContext` option for
what a call's messages are about together; there too it decides which
glossary entries and conditional style rules apply.
It is sent as plain text, not escaped: like the text to translate, it can
imitate a prompt section, so Core relies on its checks of the reply.

**Segment context.** A `Segment` can carry `context`, a short hint on
what its text means (two "Save" buttons: one saves a draft, one stores
a payment card). `buildPrompt` sends the trimmed hints of the request's
segments as one JSON object keyed by segment id, under a `SEGMENT
CONTEXT` heading after the document context; JSON escaping keeps a hint
from posing as a marker line. A request with no hints gets no block, so
its prompt is unchanged. Hints ride on the segment object, so they
follow it through masking, packing, prompt-ceiling splits and resends,
and they count toward `estimateInputTokens` and the prompt ceiling. They
are never translated or returned, and glossary selection ignores them,
so a hint alone can't pull in a preferred translation or do-not-translate
term. Catalog callers pass `messageContext`, hints keyed by catalog key,
which `translateCatalogEntries` attaches before assigning its `catalog:N`
ids; keys with no message in the call are ignored. Like
`documentContext`, hints are not in the cache key.

**Context levels.** A prompt carries up to three context blocks, in
this order, each left out when the request has nothing for it:
`DOCUMENT CONTEXT` (the whole file), `SECTION HEADINGS` (group level)
and `SEGMENT CONTEXT` (one segment). `SECTION HEADINGS` is a JSON list
with one entry per distinct `headingPath` in the request,
`{"headings": [...], "segments": [ids]}`; arrays keep a heading that
contains `>` or `/` whole. Paths ride on the segment objects like hints,
so two groups sharing a batch keep their own entries and a split group
repeats its path on every part. When a request has both hints and
headings, one line tells the model a note wins over the headings. Field
paths are not repeated: structured adapters already use the key path as
the segment id, and catalog keys stay hidden behind `catalog:N`.
Headings follow the same rules as hints: they count toward the ceiling,
never become output, and glossary selection ignores them.

**Instructions per request.** Each provider request gets only the
instructions its own segments need, decided after packing,
prompt-ceiling splits, output-exhaustion splits and retry filtering: the inline-markup rule only
when it carries a masked segment, correction notes (markup problems or
blocking validator findings) only on a resend and only for its own
segments, and in catalogs the `{{token}}` rule only when its messages
have placeholders (`%{name}` and numbered tags included), the apostrophe
rule only for brace placeholders, the ICU rule only when they branch.
Catalog retries and splits recompute the rules from the
messages each request sends. The caller's `context` and `promptInstruction`,
style rules without `when`, notes, the document context, the caller
instructions and the marker-protocol `OUTPUT FORMAT` are always sent.

**Caller instructions.** `callerInstructions` (segments, catalogs and
`buildPrompt`) is free text on how the caller wants one call translated,
such as "address the reader informally". Every request of the call
carries it, retries, splits, resends and fallback models included, in a
`CALLER INSTRUCTIONS` block between the notes and `OUTPUT FORMAT`. It is
one JSON string on one line, with the Unicode line breaks JSON leaves
alone escaped too, so its text can't pose as a segment, a marker line or
another section. The sentence after it gives the order: it wins over the
project `context`, style rules and notes, never over the output format,
the markup, placeholder and plural rules, corrections, preferred
translations or do-not-translate terms. Because it wins over style
rules, a catalog call that sets it sends Core's own message rules
(`withMessageRules`) at the top, in the prompt instruction, instead of
among the style rules. That order is only a request to the model: the checks on
its reply never read the instructions, and neither does glossary
selection. Blank text is the same as none, and without it the prompt
keeps its exact bytes. It is in no cache key, so Astro, EmDash and the CLIs, whose
caches would return a result written for other instructions, don't
expose it. Core sets no length limit of its own.

**Per-batch retry isolation.** Each batch has its own budget of
`maxRetries + 1` provider calls, made once after packing and the
prompt-ceiling split; a transient failure on batch 3 of 5 retries only
batch 3. Its retries, output-exhaustion splits and corrective resends
all draw on that budget, and it never resets, so there is no second
retry loop inside a `translateSegments` call: with `maxRetries: 0` a
failed check gets no resend, and `maxRetries: 2` means at most 3 calls.
A fallback chain shares that budget and never multiplies it: its
models take the batch's calls in turn ([#translator-contract](#translator-contract)).
Astro's `.mdx` apply retry is separate: when MDX placeholders don't
come back, it reruns the whole call with a fresh budget, as before. A `PermanentProviderError` on
any batch short-circuits the entire `translateSegments` call, with or
without `partialResults`.

**Output exhaustion splitting.** When a reply stops at the output
token limit (`OutputExhaustedError`), `translateBatch` drops the
cut-off reply and sends each half of the batch instead, in order,
halving again as needed. A batch may make `maxRetries + 1` provider
calls in total: its first call, retries and these smaller requests all
draw on that one budget, which never resets for a half. A split
happens only while the budget has a call left for each half; a spent
budget stops with the exhaustion error, and one segment that runs out
on its own stops with an error naming it. Splitting happens after
grouping and packing and keeps segment order, so **Invariant 2** is
untouched. `translateSegments` and the catalog fill count their
corrective resends and their splits on the same per-batch budget, and
keep the replies of smaller requests that succeeded, so a retry resends
only what is missing.

**Sequential within a file.** Batches within a single file run
sequentially. Parallelism already exists at the (file, locale) pair
level via the worker pool; sequential within-file batches keep
rate-limit math simple (effective in-flight requests = pool size).
`translateSegments` takes an opt-in `concurrency` (default 1) for
callers with no outer pool: EmDash content translation sends 3
batches of one entry at once. The first failure aborts the batches
still in flight.

**Applicable glossary (per message or group).** Core selects the
[applicable glossary](./UBIQUITOUS_LANGUAGE.md#applicable-glossary)
once per message or group, before batching: `selectApplicableGlossary`
(root export, `applicable-glossary.ts`) takes one unit's segments and
returns the entries its text or the document context uses, in
canonical form (`canonicalTermEntry`), sorted, plus the style rules
without `when` and the notes. It holds no version and ignores
`Segment.context` and `headingPath` (context the model only reads), so
batch order, unrelated entries, a release bump or a hint never change
it; a later per-message cache key can hash it. `translateSegments`
selects per group (each segment alone without `groups`) on the text as
sent, with inline markup masked, so a group split by
`packGroupsIntoBatches`, the prompt ceiling or an output-exhaustion
split (`translateBatchPerRequest` passes the map down) keeps its
selection in every request, a corrective resend of only some of its
segments included. A host that sends the batches of one document in
calls of its own passes the whole groups as `glossaryContext` for the
same selection; `buildBatchPrompt` and `translateBatch` (so the catalog
fill) treat each segment as its own message, so a catalog key's
selection depends only on its source. `applicableBySegment` first runs
one pass over all the units' text joined (a term found in one text is
found there too) and searches each unit only for what matched, plus
every `when: { pattern }` rule, since a pattern can anchor to one
segment; this keeps the cost near the old per-batch pass. The prompt
merges the selections of a request's segments in glossary order
(do-not-translate entries by canonical form, so two spellings of one
term stay apart) and lists each entry once, suffixed `[only: "id", …]`
when at most half of the request's segments use it and
`[except: …]` otherwise (ids JSON-escaped), with one line explaining
both; entries every segment uses, rules without `when`, and notes carry
no suffix. The public `buildPrompt` still
applies its whole glossary to every segment. An entry matches a unit
when its source term appears in one of its segments or the document
context, each text on its own (never across a join):
exact case (any case for entries with `ignoreCase: true`),
whitespace-collapsed, starting and ending at a word
boundary (a term edge that isn't a letter or digit, like `.NET`, is its
own boundary). An entry with `inflections: true` also matches its
inflected forms: the source language (`Intl.Locale(sourceLocale).language`)
picks `suffixes` (`[ending, replacement]` pairs on the term's end) and
`words` (unordered groups of whole forms, swapped at the term's last
word, so `man`→`men` never touches `human`) from
`DEFAULT_GLOSSARY_INFLECTION_RULES` (built-in `en` suffixes: `s`, `es`,
`y`→`ies`), then a glossary bundle's `inflectionRules`, then the
`inflectionRules` option, each array a language sets replacing the one
before it (Core's bundle loader merges and warns when the option replaces
a bundle array; EmDash does the same for `glossaryDefaults`). Terms ending in a digit or symbol (`R2`,
`C++`) get no inflected forms; a language with no rules matches exactly.
`ignoreCase` and `inflections` default off for both lists, and
`entryFlag` resolves an omitted flag through a per-flag default
function so a later flag can default from another: `warnOnly` defaults
to the entry's `inflections`. The prompt asks for each rendering exactly as
written, explaining the `ignore case` and `inflect` marks only when an
entry in the batch carries them, and lists a `translation` array as
equally approved renderings; do-not-translate terms are kept as written
in the source text. `matchInflections` drops the end boundary for every
entry and form (`Access` matches "Accessibility"), whatever an entry's
`inflections` says, mainly for inflected non-English sources.
`matchInflections` and `inflectionRules` are not part of `Glossary`, so
`hashGlossary` ignores them.
A style rule with `when: { terms }` is sent
only when one of its terms matches (same matcher, case-insensitive, no inflections);
`when: { pattern }` tests a JS regex against each segment's raw text and
the document context, one at a time, and the loader rejects invalid
patterns. Rules without `when`, and notes, are
always sent. `GlossaryStats` counts sent terms and rules for debug
traces. Matching runs on the masked text, so link URLs never
match. The cache key still hashes the whole glossary (**Invariant 1**
untouched); like `documentContext`, the per-message selection is not
in the key, so existing cache entries stay valid. `hashGlossary` adds
`when` and object-form entries only when present, so a glossary without
them keeps its earlier hash; an entry flag equal to its default is
dropped and a one-item `translation` array becomes a string, so
`{ translation: ["x"], inflections: false }` hashes like `"x"`. Flags
are written in `GLOSSARY_ENTRY_FLAGS` order and array renderings keep
their order with repeats removed.

**Prompt ceiling.** `maxPromptTokens` (default `8000`) bounds a whole
prompt: instructions, matched terms, style rules, notes, document
context, caller instructions, section headings and segments, estimated at 4 characters per token. After
packing by `batchInputTokenBudget`, a batch over the ceiling is split
in half until it fits, each part measured from the exact prompt it
sends, with its own instructions and context; a single segment over it throws
`PromptTooLargeError` instead of sending a prompt the model may not fit.
Its message names the document context and caller instructions only when set.
With `partialResults` that segment fails alone with `SEGMENT_TOO_LARGE`,
unsent. The rest of its group is still translated, in the smaller
requests the split leaves, with the glossary chosen for the whole group.
When only its corrective resend is over the ceiling, it keeps its last
check's codes too. The catalog fill takes `maxPromptTokens` with the same
meaning, but the default applies only with `partialResults`: with neither
set it has no ceiling, as in the CLI and EmDash. It is measured before
each batch's first call; corrective retries aren't measured.
The EmDash plugin caps only the administrator-typed glossary text
(10,000 characters); code-defined `glossaryDefaults` get a 1,000,000-
character sanity bound, like the file loader.

**Inline markup placeholders.** A segment can set `markup:
"html"` or `"markdown"`. `translateSegments` then swaps its tags (and,
for Markdown, links, images, emphasis, code spans and escapes) for
numbered `{{ps_N}}` placeholders before the model call, so URLs and
markup never reach the model. After the call, `restoreInlineMarkup`
checks that every placeholder came back once, that each closing
placeholder still follows its opening one without crossing another
pair, and that a pair that wrapped text still does. Only requests that
carry a masked segment get the placeholder rule. Segments that fail
are resent alone, with the problems listed (the catalog's corrections
pattern), while their batch's budget has a call left. A segment still
failing when it is spent throws `InlineMarkupError`, listing the failed
segments in `corrections`; with `partialResults` it becomes a failed
outcome and the segments that passed are returned. Resends draw on the batch's one budget, so
they are passes, not a second retry layer. The Markdown
adapter sets `markup: "markdown"` on `.md` body segments; MDX keeps its
own `<ph>` placeholders for inline JSX. EmDash sets `"html"` on every
text segment, and splits Markdown block fields with `splitMarkdownText`,
the adapter's body walker without frontmatter or MDX, to keep the
Worker bundle small. Placeholders don't change the cache key: cached output is
the restored text.

**Glossary output check.** `checkGlossaryOutput` (internal,
`glossary-check.ts`) checks each answered segment against the entries
its own text uses (not the document context), on the masked text before
markup is restored, with `{{…}}` tokens, tags, code spans, link targets
and URLs blanked out of both sides (`.mdx` segments aren't masked); the catalog first reduces each message to its visible text
(`messageText`, dropping plural branches the target doesn't use), so
`{user}` is never the word "user". A preferred translation needs one of its renderings,
or with `inflections` a form from the target language's rules
(`glossary-match.ts` shares the matcher with selection); a
do-not-translate term needs every spelling the source used, verbatim, so
`ignoreCase` never lets the case change and `inflections` never accepts a
target-language form. Script policy lives only in
`outputBoundary`: plain substring for `ja zh th km lo my ar he` (Arabic
and Hebrew attach clitics, `والكتاب`), start boundary for `ko`
(particles, `설정을`), whole word elsewhere. No `Intl.Segmenter`, so Node
and workerd agree (the workerd suite runs the same case table). A miss
rejects unless `warnOnly`, or the source match was loose
(`matchInflections` only, so the source may not use the entry), or the
entry inflects and the target has no rules (the check can't read word
forms, of a rendering or of an inflected do-not-translate term); those warn for both lists, even with `warnOnly: false`. In `translateSegments`, rejections join the same
corrective resends (problems merged per segment); a miss still there
when the budget is spent throws `GlossaryMismatchError`, unless a
markup failure throws `InlineMarkupError` first. Either one lists every
segment still failing, of both kinds, in `corrections`;
`GlossaryMismatchError` extends `InlineMarkupError`, so one check
catches both. With `partialResults`, each one is a failed outcome
instead. Warnings keep the translation, go to `logger.warn` and come
back as `warnings` on the segment's outcome. `translateCatalogEntries`
adds rejections to `TokenValidationIssue.problems`, so they use its
correction retry and `tokenFailures`, and puts kept keys' warnings on
their outcomes. Checks run only on
cache misses; a cached page is not rechecked.

**Untranslated check.** `isUntranslated` (internal,
`untranslated-check.ts`) runs beside the glossary check on both paths,
on the same text. A reply counts as untranslated when its letters and
digits equal the source's, the source ends with a Unicode sentence
terminal, and at least three ordinary lowercase words are left without
the do-not-translate terms and the preferred translations equal to their
source. Listed terms are matched word by word, ignoring case, markup and
punctuation, so listing a sentence as a reader sees it always works. That bar is deliberate: a text that is rightly the same comes
back the same every time, so a false alarm would block its page and
bill it on every build. Names, labels, headings and type notations stay
under it. The same language and the pairs in `NEAR_LANGUAGES` are never
compared, since a sentence can rightly be the same there. A hit fails
like a glossary rejection, with the code `UNTRANSLATED` and
`UntranslatedError`, which also extends `InlineMarkupError` and quotes
the first text's words. The reason tells a person about the
do-not-translate list; `formatCorrections` tells the model only to
translate. Cached pages are not rechecked.

**Host validators.** `translateSegments` and the catalog fill take an
optional `validator` (`TranslationValidator` in `src/validator.ts`): a
host's own check, such as a banned-word list or a length limit for
buttons. Wordlists and policies stay with the host. It runs after Core's
checks pass (markers, inline markup, message, glossary and untranslated checks), once per pass
rather than once per segment, so a host can check a whole response in
one go (one wordlist scan or one judge request): `translateSegments`
calls it once per pass over that pass's translations that passed; the
catalog fill calls it once per model response. It gets
the source `Segment`s (on the catalog path `id` is the catalog key, not
`catalog:N`), the translations, both locales and the `signal`; Core
checks the signal again when it returns. Each `TranslationFinding` names
an id, a `severity` and a `message`, plus an optional `rule`. `advisory`
keeps the text and reaches the caller as `findings` on the segment's
outcome. `blocking` fails that segment:
on the segment path it joins the corrective resends (Core quotes the
masked answer, so URLs reach the model only if a finding's own message
quotes them) and a segment still blocked when the budget is spent fails
the call with an error naming it, or with `partialResults` becomes a
failed outcome with the finding's message as its reason; a segment
resent for its markup is validated once its markup passes. On the catalog path it feeds the
selective retry (up to `maxRetries`, none by default) with the message
as the correction, and a message still blocked stays out of the
translations and is listed in `tokenFailures`. A throwing validator
fails the call without a provider retry: a broken host check should
not silently pass text, and retrying would pay for the same answers. A
finding for an id the validator was not given, or with another
severity, is an error. No validator,
no call: outcomes carry no `findings`. Validators are not in the
cache key.

**Cache-key invariance (v1 trade-off).** `documentContext` and
`markdown.contextKeys` are NOT in the cache-key hash. Changing
`contextKeys` from `["title"]` to `["title", "excerpt"]` does not
bust the cache — old cached translations are served with their
original context (or no context) until natural body-edit turnover
re-translates them. Eventually-consistent rather than strictly
consistent; the alternative (hashing context-bearing values) would
invalidate the entire cache on every config tweak.

**Observability.** When the miss path engages more than one batch,
the per-pair verbose log line includes `, ${batchCount} batches`
after the segment count. The oversize-section warning includes the
source path so operators can find files that need splitting.
`translateBatch` also accepts an optional `onBatchAttempt` observer
that receives the exact prompts, normalized response, parsed output,
timing, and batch metrics for each provider attempt. Observer failures
are ignored so diagnostics cannot change translation behavior.

---

## Routing shims (standalone mode)

<a id="routing-shims"></a>

For each entry in `routes`, polystella:

1. globs the pattern against on-disk pages,
2. writes a shim under `<cacheDir>/polystella-shims/route-<idx>.astro`
   that imports the source page and re-exports `getStaticPaths`
   expanded over non-default locales,
3. injects `/[lang]/...` route patterns pointing at the shim.

Stale shims are nuked unconditionally at the start of each build.
Global `routesImports` are deduped against per-route extras by
absolute path so the same file listed in both places only emits one
import line.

**CSS via shims.** Astro's per-route `<link rel="stylesheet">`
injection follows direct first-degree CSS imports of the route's own
module — but it does NOT follow CSS through `<SourcePage />` rendered
as a child component. Without intervention, every translated route
would ship with no stylesheet link. Operators list global CSS in
`routesImports` so each shim emits the import; per-route overrides
are supported via the object form (`{ source, imports }`).

---

## UI-strings pipeline

<a id="ui-strings"></a>

UI strings live in `src/content/i18n/<locale>.json`. Two formats are
accepted, auto-detected per file (`detectCatalogFormat` in
`packages/core/src/catalog/flatten.ts`): **flat** `Record<string, string>`
dicts (conventionally dotted keys) and **nested** groups of strings.
Every locale file must use the same format as the default-locale file
— the drift loader hard-fails on a mix. Nested files may carry an
optional `i18n_group_title` metadata key per group (a display title
for tooling that reads the JSON); it is skipped by flattening, so it
never becomes a `t()` key and never participates in drift or AI
translation. The default-locale file is the single source of truth;
non-default locales must match its key set.

`flattenCatalog` normalises both formats to dotted keys, so every
downstream stage — drift comparison, sync reconciliation, AI
translation in `packages/core/src/catalog/translate.ts` — operates on flat
dicts unchanged. Nested files are re-rendered by
`formatNestedLocaleFile` (`packages/core/src/catalog/flatten.ts`), which walks the
source JSON's natural key order (groups in order, keys in order,
blank line between top-level groups) and copies the source's group
titles verbatim — group titles are metadata, not translated.

The main Astro catalog integration and the EmDash companion integration both
use these core functions. EmDash adds its server-stored override overlay after
normalization and uses the same formatter for nested catalog exports.

Three CLI subcommands maintain the invariant:

- **`check-ui`** (`packages/core/src/cli/check-ui.ts`) — pure drift detection. Zero
  writes, zero network. Pre-commit hook target. Catches three failure
  modes: missing keys, extra keys, and **empty-placeholder values**
  (a key shared with the source dict but with `""` in the locale
  where the source value is non-empty). The build's own drift check
  at `astro:config:setup` uses the same predicate. It also reports
  **message issues** (`checkCatalogMessages` in
  `packages/core/src/cli/drift.ts`): invalid syntax, apostrophes that
  hide a placeholder, and translations whose placeholders or branches
  differ from the default-locale string. `check-ui` exits 1 on them;
  Astro builds only warn, because the runtime falls back safely.
- **`sync-ui`** (`packages/core/src/cli/sync-ui.ts` +
  `packages/core/src/cli/sync.ts`) —
  mechanical key reconciliation. Adds missing keys as empty strings,
  drops extras, preserves existing values (empty or not), re-emits
  files in source-file key order with blank-line section breaks
  preserved.
- **`translate-ui`** (`packages/core/src/cli/translate-ui.ts` +
  `packages/core/src/catalog/translate.ts`) — runs sync, skips fully translated
  locale JSONs before provider setup, then translates each queued
  locale in small sequential request batches capped by
  `provider.batchInputTokenBudget` and 25 UI strings per request.
  Queued locales run in parallel via `runWithConcurrency` with a hard
  max locale concurrency of 3.

**Layout-aware writer.** `formatLocaleFile` in `packages/core/src/cli/sync.ts`
parses the source file's text (not just its JSON) to recover top-level
key order AND which keys start a new "section" (blank line
immediately before). The output then mirrors that layout for every
locale. Without this, every sync run would churn diffs by reordering
keys alphabetically. Keep the pre-commit formatting check read-only so
it never rewrites the staged catalog layout.

**Ignored keys.** `catalog.ignoreKeys` in `polystella.config.mjs` lists
regex strings, each compiled as `^(?:pattern)$` against the dotted key
(`compileIgnoreKeys` in `packages/core/src/catalog/flatten.ts`; strings,
not `RegExp`, because generated code embeds them). It is read only from
that file, by the three CLI commands, the main integration's drift check
and `catalogAstro()` (which bakes it into its virtual module); the
`polystella()` schema accepts the key so a shared config validates.
`flattenCatalog` skips a match before checking its type, so ignored
arrays (inlang variant messages) don't throw, and a matched group path
skips its subtree. Because the writers rebuild files from the flattened
keys, both formatters copy ignored entries from the target verbatim
(source position first, target-only ones last), never create them, and
copy only a top-level `$schema` from the source, placed first. Second
runs are byte-identical.

<a id="context-files"></a>

**Context files.** `translate-ui` passes segment context from one file
to `translateUiStringsForLocale`'s `messageContext`: `catalog.contextFile`
(relative to the project root, must exist) or else
`<defaultLocale>.context.json` beside the source (silently optional),
never both (`loadCatalogContext` in `packages/core/src/cli/context-file.ts`).
`flattenCatalog` reads it, so nested and dotted keys match the catalog's,
and a malformed file fails with the file and key before the sync step
(`--sync-only` skips the file).
Keys with no source message are warned about. The file is never a
locale: `sync-ui`, `check-ui` and the drift loader read only declared
`<locale>.json` files, `catalogAstro()` globs exactly those paths (a
`*.json` glob would bundle every sibling JSON as a chunk), and the
`i18nLoader()` default pattern `**/!(*.context).json` skips context files.
A configured file inside the `--base` directory or the default
`src/content/i18n` must be named `*.context.json` for that reason. Changing a hint does not retranslate:
`translate-ui` fills only empty values, and hints are not stored with
translations.

<a id="catalog-messages"></a>

**Message syntax.** Catalog strings are ICU MessageFormat written with
double outer braces: every placeholder opens with `{{` and closes with
`}}`, branch bodies use single braces, nested placeholders use `{{ }}`
again (`{{count, plural, =0 {No roles} one {# role} other {# roles}}}`).
`packages/core/src/catalog/message.ts` converts that dialect to strict
ICU and hands it to `intl-messageformat`. Literal braces in text travel
through the parser as private-use sentinels, not `'{'` quotes, because
a quote followed by an apostrophe (`{'s`) reads as an escaped quote.
Apostrophes follow ICU: `''` directly before `{{`, `}` or a plural `#`.

`catalog.messageSyntax: "icu"` (read like `catalog.ignoreKeys`, plus the
main integration's `polystella:runtime-config` module) skips the
conversion: strings go to the parser as written, with identity offset
maps. Every public parse/format/validate function takes the syntax as an
optional last argument defaulting to `"polystella"`, so a standalone
`formatMessage` call stays on it. EmDash can't read the file (its
factory is synchronous and its routes run in workerd), so it takes the
same block as `options.catalog`, serialized with its other options. The parse
and formatter caches key on the syntax. In icu mode the `{{\w+}}`
fallback and the stray-brace check are off; a source that does not parse
is reported by `check-ui` and never sent to the model by `translate-ui`.

Runtime contract (`buildTranslateFn` in
`packages/core/src/catalog/index.ts`): `t` always formats; missing or
unusable values stay visible as source text; a string that does not
parse falls back to the default locale's string (formatted with the
default locale's rules), then to the key. `t.raw(key)` returns the
template from the same chain and `t.locale` the resolved tag.

**Locale tags.** `localeTags` maps site locale codes to BCP 47 tags on
every config surface. Unmapped codes are used as-is. Startup fails when
a tag is malformed or `Intl.PluralRules.supportedLocalesOf` does not
know it (`jp`, `cz`). Valid-but-wrong codes (`se` = Northern Sami, `kr` =
Kanuri) cannot be detected. Tags feed plural rules, number/date
formatting, validator categories and the language named in prompts;
R2 keys and file names keep the locale code.

**Translation validation.** Validated post-translation by
`validateMessageTranslation`: the output must parse, keep placeholder
names, types and counts, keep `%{name}` and numbered tags (`<0>…</0>`,
`<1/>`, found only in plain text) with the same pairing and enclosing
tag, keep select keys and `=N` branches, add no literal
braces the source lacks (`}}}}` parses as a placeholder plus a visible
`}`), and use exactly
the target locale's plural categories (`#` is not required in every
branch). Counts are per rendering (fewest to most across plural/select
branches, in `packages/core/src/catalog/placeholder-checks.ts`), so extra
target-language branches pass and a branch that drops a placeholder
fails; order is free. Source categories the target never uses and `=N`
branches the translation adds are skipped by both the count and the tag
nesting checks. Sources that are not valid messages fall back to the legacy
`{{\w+}}` set comparison (`validateTokenPreservation`, still used for
EmDash content fields). The prompt gets an ICU rule listing the target
categories only for requests that contain plural/select, the
`{{token}}` rule only for requests whose messages have placeholders
(`%{name}` and numbered tags included) and the apostrophe rule only for
brace placeholders; a retry recomputes them from the messages it resends. Required
categories are those some count from 0 to 1000 selects, plus `other`,
so `many` in fr/es/it (exact millions) and decimal-only categories are
optional. Branches the target never selects (a `one` kept from English
in Japanese) are cut from the model output before validation. Validator
lives _outside_ `translateBatch` (in
`packages/core/src/catalog/translate.ts`) because `translateBatch` doesn't expose
a post-parse hook. The orchestrator runs its own per-request-batch
retry wrapper with `maxRetries: 0` passed to `translateBatch` so the
retry loop is single-layer. Valid translations are kept across
attempts; a retry resends only the failed segments, with a
`CORRECTIONS` block (via `promptInstruction`) quoting each previous
answer and the validator's problem. A token-invalid translation after all
retries leaves the key empty and reports it — a broken `{{year}}`
placeholder breaks the page at runtime, so "obviously untranslated" is
safer than "subtly broken". With `partialResults`, a batch whose
provider call still fails keeps the messages it already accepted and
reports the rest as failed outcomes instead of throwing, and a message
over the [prompt ceiling](#translation-batching) fails alone; the CLI does
not set it, so `translate-ui` behaves as before.

**Parallel locale execution.** `translate-ui` first scans every target
locale JSON and logs skip/queue progress (`[n/total]`). Only queued
locales run in parallel via `runWithConcurrency`, capped by both
`polystella.config.mjs` `concurrency` and a hard UI-locale max of 3.
The pool primitive short-circuits on the first worker rejection
(matches `Promise.all`), which would let one locale's failure kill the
rest. Workers MUST catch every error internally and record it on the
per-locale outcome — never re-throw.

**No R2 caching.** Intentionally not wired into `translate-ui`. The
content-collection cache keys files by SHA-256 of full file body, so
adding a single UI key would invalidate every translation in the
file. A per-string cache (keyed by `sha256(source + glossary + model)`
under a dedicated `i18n-ui/` prefix) is a worthwhile future addition
if translation volume grows materially.

---

## EmDash agent API

<a id="agent-api"></a>

`packages/emdash/src/operations.ts` holds the Zod schemas for every
programmatic operation. Three things are built from them: the MCP tools
(`mcp-tools.ts`, registered through `definePlugin({ mcp })` so EmDash's own
MCP server hosts them), the OpenAPI 3.1 document (`openapi.ts`, also served by
the private `openapi` route and written to `dist/openapi.json` at build), and
the input types of the REST client (`api.ts`).

The MCP tools are deliberately narrower than REST, because a model chooses
their arguments:

- Tools run as `POST` only. EmDash rejects a tool whose route doesn't accept
  `POST`, so the five `GET`-capable read routes (`batch/jobs`, `batch/results`,
  `catalog`, `catalog/export`, `policy`) accept both `GET` and `POST`
  (`batch/check` takes a JSON body and is `POST`-only).
- Tools that start, retry, or save single-entry work go through
  `server/routes/agent.ts`. Starting a new batch job with `publish` or
  `updateExisting`, or calling `translate_entry` with `publish` or
  `updateDraft`, needs two things there: the matching administrator switch
  (`agentsMayPublish` / `agentsMayUpdateExisting`, Translation settings, off by
  default) and a `confirm` value bound to the same user and arguments (for
  `translate_entry`, also to the current target revision and source text).
  Retrying a batch job (`batch_retry` → `agent/batch-retry`) re-checks those
  switches against the original job's `publish` and `updateExisting` flags and
  needs no new `confirm`. The corresponding REST routes need neither control.
  See the [threat model](./.oss-scanner/threat_model.md#agent-confirmation-emdash-mcp).
- Single-entry translation (`translate-entry` over REST, `agent/translate-entry`
  for MCP `polystella__translate_entry`) runs synchronously across up to 4 parts
  (`MAX_SYNC_TRANSLATE_PARTS`) under a 120 s deadline (`SYNC_TRANSLATE_TIMEOUT_MS`),
  saves through EmDash's revision-guarded runtime (`handleContentCreate` /
  `handleContentUpdate` with `_rev`) and publishes with `handleContentPublish`
  when asked. It refuses picked block `_key`s absent from the target draft so
  migrated translations do not accumulate duplicate text. SEO text goes to the
  SEO panel (`seo`, not `data`) and is refused on published or scheduled targets
  because EmDash applies it immediately; MCP `publish` and SEO both need
  `agentsMayPublish`.
- The `confirm` value guards against mistakes, not a hostile agent: the same
  caller can ask for its own plan. The switches and the destructive tool flag
  are the controls. Per-call human approval is not built.
- A batch job's `settings` in the listing (also an MCP output) stays
  `model`, `reasoning`, `maxTokens` and `instructions`. A job's temperature
  and timeouts are accepted over REST (`batch/start`, `batch/retry`,
  `translate-content`) and stored on the job, but not listed, so no MCP tool
  definition changes. MCP tools cannot start a job with settings at all.
- MCP tools cannot change settings, collection policy, the model allowlist,
  providers or locales. `collection_policy` reads whether a collection is
  enabled, its translatable fields and target locales. `translate_text` can
  select a deployment-allowed model for that call.
- EmDash enables a plugin's tools against a snapshot of their names,
  descriptions, routes and schemas. Changing any of them hides the tools on
  every site until an administrator enables them again; say so in the
  changeset.

Keep `mcp-tools.ts`, `REST_OPERATIONS` and the routes consistent: tests
check that every tool and operation maps to a real route, and that read-only
operations accept `GET`.

---

## Mode boundary

<a id="mode-boundary"></a>

`resolved.mode` is `"standalone"` (currently the only shipped mode) or
`"starlight"` (planned). The two differ in:

- Routing — standalone injects its own shims; Starlight defers to its
  own route tree.
- UI strings — standalone installs polystella's `Astro.locals.t`;
  Starlight defers to its i18next-backed `t`.

The mode is exposed through the `polystella:runtime-config` virtual
module so the middleware can branch without re-reading the config.

---

## Heartbeat

<a id="heartbeat"></a>

Astro emits a single "Waiting for integration..." line after 3s, then
goes silent until the hook returns. With `verbose: false`, per-pair
log lines are suppressed, so a cold-cache live run can sit quiet for
tens of seconds.

The heartbeat in `runTranslationPass` is either-or:

- a 15s timer ensures _something_ prints during genuinely slow stretches,
- a 5%-progress threshold short-circuits the timer so a fast burst
  surfaces immediately.

Disabled for trivially small runs (≤10 pairs) and when `verbose: true`
(already one line per pair). The `setInterval` handle is `unref()`'d
so a stalled pool doesn't keep the Node event loop alive — don't
remove the unref.

---

## AbortSignal threading

<a id="abortsignal"></a>

End-to-end signal path:

```
CLI / integration
  → runTranslationPass
  → per-pair worker
  → translateOrLoadFromCache
  → translateBatch (p-retry's signal + inline throwIfAborted)
  → translator.translate → fetch(...)
```

The CLI installs SIGINT/SIGTERM handlers; second Ctrl-C exits with
code 130. Always forward `signal` when adding a new async function
on the hot path; check `signal?.throwIfAborted()` at await
boundaries that could otherwise run indefinitely. A
[deadline](#deadline) adds its own signal beside the caller's: check the
caller's `signal`, not the combined one, to tell a cancellation from
time running out.

---

## Version constant

<a id="version-constant"></a>

`POLYSTELLA_VERSION` lives in `packages/astro/src/version.ts` as a JSON import from
`package.json` (`import pkg from "../package.json" with { type:
"json" }`). Re-exported from `packages/astro/src/index.ts`, consumed directly by
`packages/astro/src/cli.ts`.

Both the CLI (`packages/astro/dist/cli.js`) and the library entries
(`packages/astro/dist/index.js`, `packages/astro/dist/runtime/index.js`, …)
are produced by `tsc -p packages/astro/tsconfig.build.json` (`pnpm build`).
tsc preserves the `with { type: "json" }` import attribute, so
`packages/astro/dist/version.js` resolves
`../package.json` (i.e. the package root) at module-load time inside
the consumer's `node_modules/@cloudflare/polystella-astro/`. No version inlining; one
source of truth.

Changesets versions core, EmDash, and the Astro package independently;
they consume each other through compatible ranges. The Astro manifest is this
constant's source.
The constant is baked into R2 metadata and the build report but is NOT in the
cache key formula, so a version bump doesn't re-translate.
