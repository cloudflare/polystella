# AGENTS.md

PolyStella — an Astro integration that translates content into
additional locales at build time using AI, caches translations in
Cloudflare R2, and injects locale-prefixed routes.

This file is the entry point for coding agents working **on the
PolyStella package itself**. Five companion docs:

- [`PACKAGE_ARCHITECTURE.md`](./PACKAGE_ARCHITECTURE.md) — post-migration
  package ownership, dependency direction, key files, and boundary checks.

- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — system design, invariants,
  glossary, per-subsystem reference. The "why" answers.
- [`skills/polystella-contributor/SKILL.md`](./skills/polystella-contributor/SKILL.md)
  — step-by-step recipes for common contributor tasks (add an
  adapter, add a CLI subcommand, debug a translation, etc.).
- [`skills/polystella-consumer/SKILL.md`](./skills/polystella-consumer/SKILL.md)
  — for agents working in a **downstream Astro project** that
  depends on this package.
- [`skills/polystella-emdash-agent/SKILL.md`](./skills/polystella-emdash-agent/SKILL.md)
  — for agents driving a **running EmDash site** through the MCP tools
  or REST API. The EmDash build copies it into `dist/skills/`.

All cross-references use stable slug anchors (`#cache-key`), not
section numbers. Inserting new sections never breaks links.

---

## Commands

| Command               | What it does                                                                                                                                           |
| :-------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm verify`         | Run every pre-push check after one build; stops at the first failing step and names it. See [Verification](#verification).                             |
| `pnpm test`           | Run all package, Astro, workerd, and boundary tests.                                                                                                   |
| `pnpm test:watch`     | Run the Astro package tests in watch mode.                                                                                                             |
| `pnpm build`          | Build all three public packages. Astro and EmDash emit standalone CLI entries.                                                                         |
| `pnpm typecheck`      | Build all three packages, then typecheck every public package against its package-local `tsconfig.json`.                                               |
| `pnpm check:packages` | Pack all three public packages and exercise every export from a clean temporary consumer.                                                              |
| `pnpm lint`           | Run Oxlint without types: blocks explicit `any`, unused variables and imports, `!` outside tests, and blanket disables. Prettier owns formatting.      |
| `pnpm lint:types`     | Build Core and the Constellation library, then run type-aware Oxlint (floating promises, exhaustive switches) on the five package TypeScript projects. |
| `pnpm changeset`      | Add a Changesets entry for package-affecting work. Use `pnpm changeset add --empty` only for changes that intentionally do not need a package release. |

> Test counts age. The authoritative count is `pnpm test`'s output;
> the number here is a snapshot pinned by [`packages/astro/tests/docs.test.ts`](./packages/astro/tests/docs.test.ts).

---

## Where do I make changes?

Task → entry-point file(s) → key contract → deep-dive link.

| Task                                                   | Entry point                                                                                                          | Contract                                                                                                              | See                                                                                                                                                 |
| :----------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a file-format adapter                              | `packages/core/src/adapters/<name>.ts`; wrap/register in `packages/astro/src/parsing/`                               | `FileAdapter` in `packages/core/src/adapters/adapter.ts`                                                              | [#adapter-contract](./ARCHITECTURE.md#adapter-contract); recipe in [contributor SKILL](./skills/polystella-contributor/SKILL.md#add-adapter)        |
| Add a shared catalog CLI subcommand                    | Handler in `packages/core/src/cli/<name>.ts`; register in `packages/core/src/cli/run-command.ts`                     | Argv parser + `run<Name>(args, deps)`                                                                                 | Recipe in [contributor SKILL](./skills/polystella-contributor/SKILL.md#add-cli-subcommand)                                                          |
| Add a translation provider                             | Factory in `packages/core/src/providers/`; map config in `packages/astro/src/translation/provider.ts`                | `Translator` in `packages/core/src/translator.ts`                                                                     | [#translator-contract](./ARCHITECTURE.md#translator-contract); recipe in [contributor SKILL](./skills/polystella-contributor/SKILL.md#add-provider) |
| Change cache key formula                               | `packages/astro/src/storage/hash.ts`                                                                                 | **Invariant 1** — cache-wide invalidation                                                                             | [#cache-key](./ARCHITECTURE.md#cache-key)                                                                                                           |
| Edit translation batching                              | `packages/core/src/{batch,translate-segments}.ts`                                                                    | **Invariant 2** — `flat(groups) === segments`                                                                         | [#translation-batching](./ARCHITECTURE.md#translation-batching)                                                                                     |
| Modify cache/storage behaviour                         | `packages/astro/src/storage/{cache,r2,prune,local-cache,report}.ts`                                                  | Apply-before-PUT (**Invariant 3**); index isolation (**Invariant 4**)                                                 | [#cache-write-order](./ARCHITECTURE.md#cache-write-order), [#local-staging-index](./ARCHITECTURE.md#local-staging-index)                            |
| Modify runtime APIs (entry/collection/href/middleware) | `packages/astro/src/runtime/*`                                                                                       | Bridge timing (**Invariant 5**); per-locale closures                                                                  | [#runtime-bridge](./ARCHITECTURE.md#runtime-bridge)                                                                                                 |
| Modify routing shims                                   | `packages/astro/src/routing/{shim,expand-routes,walk-pages}.ts`                                                      | Stale shims nuked per build; CSS via `routesImports`                                                                  | [#routing-shims](./ARCHITECTURE.md#routing-shims)                                                                                                   |
| Edit UI-string handling                                | `packages/core/src/catalog/{message,locale-tags,translate}.ts`, `packages/core/src/cli/{drift,sync,translate-ui}.ts` | Three drift modes; layout-aware writer; ICU message validation; `localeTags`                                          | [#ui-strings](./ARCHITECTURE.md#ui-strings), [#catalog-messages](./ARCHITECTURE.md#catalog-messages)                                                |
| Edit catalog-only adoption                             | `packages/core/src/catalog/index.ts`, `packages/astro/src/catalog/*`                                                 | Pure imports; middleware binds only `t` + `lhref`                                                                     | [#ui-strings](./ARCHITECTURE.md#ui-strings); [consumer SKILL](./skills/polystella-consumer/SKILL.md#catalog-only-adoption)                          |
| Modify the EmDash plugin                               | `packages/emdash/src/*`                                                                                              | Provider/locale/model bounds stay server-owned; collection policy is administrator-owned; Git catalogs stay canonical | [#package-boundaries](./ARCHITECTURE.md#package-boundaries)                                                                                         |
| Modify the agent API (MCP tools, REST client, OpenAPI) | `packages/emdash/src/{operations,mcp-tools,api,openapi}.ts`; `packages/emdash/src/server/routes/agent.ts`            | Tools narrower than REST; publish/overwrite need admin switches + `confirm`                                           | [#agent-api](./ARCHITECTURE.md#agent-api)                                                                                                           |
| Modify Constellation (central glossary manager)        | `packages/constellation/src/*`; web UI in `packages/constellation/ui/`                                               | Root, `/server` and `/cloudflare` stay portable; only `src/node/` may use Node. Release versions move per language    | [PACKAGE_ARCHITECTURE](./PACKAGE_ARCHITECTURE.md); [package README](./packages/constellation/README.md)                                             |
| Edit content-collection wiring                         | `packages/astro/src/content/*`                                                                                       | Sibling collections; custom-loader wrapper; bridge timing                                                             | [#runtime-bridge](./ARCHITECTURE.md#runtime-bridge)                                                                                                 |
| Debug a translation that's wrong                       | Start: `pnpm translate --dry-run` to inspect planned R2 keys; `LOG_LEVEL=debug` for batch detail                     | —                                                                                                                     | Recipe in [contributor SKILL](./skills/polystella-contributor/SKILL.md#debug-translation)                                                           |
| Tune cold-cache build performance                      | `r2.bulkListOnStart`, `concurrency`, `batchInputTokenBudget` knobs                                                   | —                                                                                                                     | [#bulk-prelist](./ARCHITECTURE.md#bulk-prelist), [#translation-batching](./ARCHITECTURE.md#translation-batching)                                    |

If your task isn't on this list, the answer is in `packages/astro/src/<area>/`
matching one of the subsystem sections in
[ARCHITECTURE.md](./ARCHITECTURE.md).

The root is private. Reusable package code uses standard Web APIs and must
work without `nodejs_compat`, although consumers may enable it. Import
low-level contracts from core, formats from the `@cloudflare/polystella-core/adapters`
subpath, and transports from the `@cloudflare/polystella-core/providers`
subpaths; do not add compatibility shims to the Astro package.

---

## Invariants

Hard contracts. Don't violate without thinking carefully — link back
to the explanatory section when adding code that touches one.

1. **Cache key formula** — `sha256(body + selectedFrontmatterValues + glossaryHash + modelId + optionalExtractionPolicyHash)`. Changing any input is a cache-wide invalidation. [→ #cache-key](./ARCHITECTURE.md#cache-key)
2. **Group flattening** — `flat(adapter.groupSegments(...)) === segments` (reference-equal, order-preserved). Asserted at runtime. [→ #translation-batching](./ARCHITECTURE.md#translation-batching)
3. **Apply before PUT** — `applyTranslations` produces the exact bytes PUT to R2; markers woven inside `apply`, never after. [→ #cache-write-order](./ARCHITECTURE.md#cache-write-order)
4. **Local cache index write isolation** — workers write to `nextLocalCacheIndex` only; read only from `localCacheIndex`. [→ #local-staging-index](./ARCHITECTURE.md#local-staging-index)
5. **Bridge timing** — translation runs in `astro:config:setup`, NOT `build:start`. [→ #hook-timing](./ARCHITECTURE.md#hook-timing)
6. **URL-rewrite idempotence** — both layers safe to apply twice. [→ #url-rewriting](./ARCHITECTURE.md#url-rewriting)
7. **Path separators** — R2 keys use `/`, local paths use `path.sep`.
8. **Permanent vs retriable provider errors** — only `PermanentProviderError` short-circuits the retry loop. [→ #translator-contract](./ARCHITECTURE.md#translator-contract)
9. **Strict tsconfig** — no `any`, no `!` outside tests; use `unknown` + type guards; declare callable-`undefined` optionals as `foo?: T | undefined`.

---

## Boundaries

### Always

- Run `pnpm verify` before pushing. Every check must stay green.
- Add a Changesets entry for every change that affects the published
  package, its documented behaviour, or release-facing contributor
  guidance. Use `pnpm changeset` for release notes; use
  `pnpm changeset add --empty` only when the change deliberately does
  not require a package release (for example, docs-site-only or CI-only
  maintenance).
- When the tested EmDash version changes (the `emdash` devDependency in
  `packages/emdash/package.json`), re-check `EMDASH_BLOCK_FIELDS` and
  `EMDASH_UNTRANSLATED_BLOCK_TYPES` in
  `packages/emdash/src/server/translate-content.ts` against EmDash's
  `src/content/converters` and `src/components` for new or changed block
  types. A test in `packages/emdash/tests/translate-content.test.ts` fails
  until you update the version it was checked against.
- Let Changesets version core, EmDash, and Astro independently; do not
  manually bump individual manifests. `POLYSTELLA_VERSION` in
  `packages/astro/src/version.ts` reads the Astro manifest at module-load time
  and flows to `packages/astro/dist/version.js` after `pnpm build`.
  [→ #version-constant](./ARCHITECTURE.md#version-constant)
- Mirror filesystem path semantics across OS: forward slashes for R2
  keys, `path.sep` for local I/O.
- Forward `signal: AbortSignal` when adding a new async function on
  the hot path; `signal?.throwIfAborted()` at await boundaries that
  could otherwise run indefinitely. [→ #abortsignal](./ARCHITECTURE.md#abortsignal)

### Ask first

- Adding a new runtime dependency.
- Adding a new adapter (introduces a new file extension).
- Widening the permanent-provider-error set (HTTP status → `PermanentProviderError`).

### Never

- Re-introduce long-form design comments that were removed; they
  live in [`ARCHITECTURE.md`](./ARCHITECTURE.md) now. In-code
  comments stay tight ("why" only).
- Commit R2 credentials or live API keys to fixtures.
- Widen the AI-translation marker contract without bumping the cache
  key formula. Cache hits return the marker verbatim, so an existing
  cache must remain interpretable.
- Use `any`. Use `unknown` and narrow with type guards.
- Use `!` non-null assertions outside test code.

---

## Footguns by severity

Tiered so you can scan the ones that matter for your change.

### Will break production data or correctness

- **Cache-key formula stability** ([#cache-key](./ARCHITECTURE.md#cache-key)). Any change is a cache-wide invalidation; coordinate via changelog.
- **Apply-before-PUT** ([#cache-write-order](./ARCHITECTURE.md#cache-write-order)). The marker MUST be woven inside `apply`. Doing it after the PUT lets cache hits return marker-less bytes.
- **Bridge timing** ([#hook-timing](./ARCHITECTURE.md#hook-timing)). Moving translation to `build:start` makes sibling collections see empty staging dirs at content-sync time.
- **Workers AI default `maxTokens` is too low** ([#translator-contract](./ARCHITECTURE.md#translator-contract)). Default in our schema is `8192`. Lowering it truncates multi-segment translations into invalid JSON.
- **`{{token}}` validation runs outside `translateBatch`** ([#ui-strings](./ARCHITECTURE.md#ui-strings)). The orchestrator's retry wrapper sets `maxRetries: 0` on `translateBatch` so the retry loop is single-layer. Don't add a second retry layer.

### Will produce confusing failures

- **Override files at `i18n/overrides/{locale}/<path>`** win over AI output verbatim. They run through the URL rewriter (idempotent) but are NOT written to R2. Cache key changes don't affect overrides.
- **MDX vs MD** — `.mdx` uses MDX syntax rules (imports/exports, JSX, expressions); `.md` stays plain Markdown. Route by extension; never apply MDX rules to `.md`.
- **Drift check fails on empty placeholders** ([#ui-strings](./ARCHITECTURE.md#ui-strings)). `pnpm i18n:sync` alone leaves the tree non-shippable until `pnpm i18n:translate` (or a hand-edit) fills the placeholders. Intentionally-blank labels are supported via matching `""` in the source dict.
- **UI-string sync writer is layout-aware** ([#ui-strings](./ARCHITECTURE.md#ui-strings)). Running `prettier --write` on a synced file collapses the blank-line section breaks. The pre-commit hook only runs `prettier --check`, so it doesn't trip — but a manual `pnpm format` will churn diffs.
- **`translate-ui` pre-scans, then runs queued locales in parallel** ([#ui-strings](./ARCHITECTURE.md#ui-strings)). Complete locale JSONs are skipped before provider setup. Queued locales are capped at 3 concurrent workers; each locale is internally split into small sequential request batches. Workers MUST catch every error internally and record it on the per-locale outcome — never re-throw. Re-throwing kills the rest of the run.
- **`adapter.parse` is called once per source per live run** ([#dry-run-vs-live](./ARCHITECTURE.md#dry-run-vs-live)). Adapter `parse` should still be idempotent — calling it twice during debugging or in tests must not produce different output.

### Performance tuning, not correctness

- **R2 bulk pre-list** ([#bulk-prelist](./ARCHITECTURE.md#bulk-prelist)). Disable via `r2.bulkListOnStart: false` for caches with >10k keys per locale.
- **Vitest `singleThread: true`** is faster than multi-worker at current scale (~1.5s vs ~1.6s; per-worker startup dominates). Revisit when the suite outgrows the overhead.
- **Heartbeat `setInterval` is `unref()`'d** ([#heartbeat](./ARCHITECTURE.md#heartbeat)) so a stalled pool doesn't block process exit. Don't remove the unref.

---

## Verification

Before pushing, `pnpm verify` must pass. It runs the same root scripts
CI runs, in order: Prettier, `pnpm lint` and `pnpm check:context`
(`llms-full.txt` matches its sources; never writes), then one full
build, every test suite, `pnpm typecheck:packages`,
`pnpm lint:types:prebuilt` and `pnpm check:packages --skip-build`. It
fails if a tracked or untracked file that Git sees changes during a
step; ignored outputs such as `dist/` are not checked. Network checks (`pnpm audit:prod`), changeset
validation, `pnpm check:baseline` and the docs site build stay in their own CI and
release jobs.

While iterating on one package, `pnpm verify core|emdash|astro|constellation`
runs Prettier, Oxlint, the context check, that package's build
prerequisites, its tests and its typecheck. It skips the workerd,
boundary, type-aware lint and packed-consumer checks, so run the full
`pnpm verify` before pushing.

Also, for specific changes:

- For changes to the translation pipeline, run end-to-end against a
  real consumer's fixtures: `polystella translate --dry-run` walks
  the full pipeline without hitting AI/R2.
- For changes to UI-string sync / translate: `polystella check-ui`
  (read-only), `polystella sync-ui --check` (read-only),
  `polystella translate-ui --sync-only` (offline, mutates JSONs).

---

## Resources

- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — system design and rationale.
- [`README.md`](./README.md) — user-facing introduction.
- [`skills/polystella-contributor/SKILL.md`](./skills/polystella-contributor/SKILL.md) — recipes for contributor tasks.
- [`skills/polystella-consumer/SKILL.md`](./skills/polystella-consumer/SKILL.md) — for agents in downstream consumer repos.
- [`llms.txt`](./llms.txt) — index for retrieval-time discovery.
