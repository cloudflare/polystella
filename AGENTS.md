# AGENTS.md

Start here when changing PolyStella. For a downstream Astro project, use
[`skills/polystella-consumer/SKILL.md`](./skills/polystella-consumer/SKILL.md);
for a running EmDash site, use
[`skills/polystella-emdash-agent/SKILL.md`](./skills/polystella-emdash-agent/SKILL.md).
All cross-references use stable slug anchors (`#cache-key`), never section
numbers.

## Package ownership

The workspace root is private. Dependencies point inward: `astro -> core`,
`emdash -> core`, and `constellation -> core` (Core's root, `/adapters`, `/catalog/translate` and `/providers` only). Each package's
`package.json` `exports` field and the source/tests behind it are authoritative.

- **Core** ([`packages/core/`](./packages/core/), [guide](./packages/core/AGENTS.md), [details](./PACKAGE_ARCHITECTURE.md#core)) — translation contracts, prompts, batching, catalogs, portable adapters, AI transports, and shared catalog CLI commands. Start at [`index.ts`](./packages/core/src/index.ts), [`translator.ts`](./packages/core/src/translator.ts), [`adapters/adapter.ts`](./packages/core/src/adapters/adapter.ts), and [`cli/run-command.ts`](./packages/core/src/cli/run-command.ts). Standard Web APIs only (workerd without `nodejs_compat`); Node imports allowed only under `src/cli/`.
- **Astro** ([`packages/astro/`](./packages/astro/), [guide](./packages/astro/AGENTS.md), [details](./PACKAGE_ARCHITECTURE.md#astro)) — Astro integration, option schema, translation orchestration, R2/local cache, format policy wrappers, content collections, runtime bridge, route shims, catalog-only surface, and standalone CLI. Start at [`index.ts`](./packages/astro/src/index.ts), [`translation/run.ts`](./packages/astro/src/translation/run.ts), [`storage/cache.ts`](./packages/astro/src/storage/cache.ts), and [`cli.ts`](./packages/astro/src/cli.ts). Node/Astro host; no compatibility shims for APIs owned by Core.
- **EmDash** ([`packages/emdash/`](./packages/emdash/), [guide](./packages/emdash/AGENTS.md), [details](./PACKAGE_ARCHITECTURE.md#emdash)) — native EmDash plugin, admin UI, server-owned collection/model policy, content translation, catalog overrides, MCP/REST agent API, and catalog-only CLI host. Start at [`index.ts`](./packages/emdash/src/index.ts), [`server/routes/routes.ts`](./packages/emdash/src/server/routes/routes.ts), [`operations.ts`](./packages/emdash/src/operations.ts), and [`cli.ts`](./packages/emdash/src/cli.ts). Host owns provider, locales, model allowlist, and collection policy.
- **Constellation (private)** ([`packages/constellation/`](./packages/constellation/), [guide](./packages/constellation/AGENTS.md), [README](./packages/constellation/README.md)) — standalone central glossary manager: layered model, drafts, approvals, releases, project bundles, portable HTTP API/passkeys, deployment adapters, and prebuilt web UI. Start at [`index.ts`](./packages/constellation/src/index.ts), [`releases.ts`](./packages/constellation/src/releases.ts), [`server/handler.ts`](./packages/constellation/src/server/handler.ts), and [`node/cli.ts`](./packages/constellation/src/node/cli.ts). Root, `/server`, `/cloudflare`, and `/cloudflare/jobs` run in workerd without `nodejs_compat`; Node imports allowed only under `src/node/`. Keep private.

## Authoritative docs

- [`PACKAGE_ARCHITECTURE.md`](./PACKAGE_ARCHITECTURE.md) — package graph, subpaths, task-to-package map, executable boundary checks.
- [`UBIQUITOUS_LANGUAGE.md`](./UBIQUITOUS_LANGUAGE.md) — shared product and domain vocabulary; use its terms in code, docs and messages. It names planned concepts too, so it is not a feature list.
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — system design, implementation terms, per-subsystem contracts and footguns (`.mdx` vs `.md`, Workers AI `maxTokens: 8192`, single-layer `{{token}}` retry outside `translateBatch`, `translate-ui` workers catching errors internally, UI sync writer layout, overrides, bulk pre-list, `unref()`'d heartbeat).
- [`.oss-scanner/threat_model.md`](./.oss-scanner/threat_model.md) — security design, policy ownership, assumptions, linked tests; report vulnerabilities via [`SECURITY.md`](./SECURITY.md).
- [`skills/polystella-contributor/SKILL.md`](./skills/polystella-contributor/SKILL.md) — step-by-step recipes (add adapter, CLI verb, provider, change cache contract, debug translation, UI strings, runtime API, testing).
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — setup, commands, PR/changeset workflow, docs/schema checks. Retrieval index: [`llms.txt`](./llms.txt).

## Invariants

Hard contracts — link back to `ARCHITECTURE.md` whenever code touches one.

1. **Cache key formula** — `sha256(body + selectedFrontmatterValues + glossaryHash + modelId + optionalExtractionPolicyHash)`. Any change is a cache-wide invalidation. [→ #cache-key](./ARCHITECTURE.md#cache-key)
2. **Group flattening** — `flat(adapter.groupSegments(...)) === segments` (reference-equal, order-preserved), asserted at runtime. [→ #translation-batching](./ARCHITECTURE.md#translation-batching)
3. **Apply before PUT** — `applyTranslations` produces the exact bytes PUT to R2; AI markers are woven inside `apply`, never after. [→ #cache-write-order](./ARCHITECTURE.md#cache-write-order)
4. **Local cache index write isolation** — workers read `localCacheIndex` only and write `nextLocalCacheIndex` only. [→ #local-staging-index](./ARCHITECTURE.md#local-staging-index)
5. **Bridge timing** — translation runs in `astro:config:setup`, not `build:start`. [→ #hook-timing](./ARCHITECTURE.md#hook-timing)
6. **URL-rewrite idempotence** — both layers are safe to apply twice. [→ #url-rewriting](./ARCHITECTURE.md#url-rewriting)
7. **Path separators** — R2 keys use `/`; local filesystem paths use `path.sep`.
8. **Permanent vs retriable provider errors** — only `PermanentProviderError` short-circuits retries. Output exhaustion (`OutputExhaustedError`) is its own class: never resent as is, but split into smaller requests within the batch's one attempt budget. Sole exception: with a caller-supplied fallback chain and a later model left, an error about the current model alone (`ModelUnavailableError`, or one segment out of output tokens) moves the batch to the next model within the same budget. [→ #translator-contract](./ARCHITECTURE.md#translator-contract)
9. **Strict TypeScript** — no `any`, no `!` outside tests; use `unknown` + type guards; declare callable-`undefined` optionals as `foo?: T | undefined`. Exception: files copied from the Nimbus component registry into `docs/src/components/ui/` may keep their `!`; our own code in the docs follows the rule.

## Boundaries & operational rules

- **Ask first** before adding a runtime dependency, adding a file-format adapter (new extension), widening `PermanentProviderError` statuses (`400`, `401`, `403`, `404`, `422`), changing any hard invariant, adding a public entrypoint, or changing EmDash MCP tool definitions (which hides tools on sites until an admin re-enables them; [#agent-api](./ARCHITECTURE.md#agent-api)).
- **Markers & cache:** Never widen the AI-translation marker contract without bumping the cache key formula — cache hits return cached bytes verbatim ([#cache-write-order](./ARCHITECTURE.md#cache-write-order), [#cache-key](./ARCHITECTURE.md#cache-key)).
- **Host vs Core:** Hosts own policy. Never push host policy into Core, require `nodejs_compat` in portable entrypoints (consumers may still enable it), or add Astro compatibility shims for moved Core exports.
- **Secrets:** Never commit live R2 credentials or AI API keys to fixtures, logs or docs ([`SECURITY.md`](./SECURITY.md)).
- **Versioning & releases:** Let Changesets version `core`, `emdash`, and `astro` independently; never bump manifests by hand (`POLYSTELLA_VERSION` in `packages/astro/src/version.ts` reads the Astro manifest at load time; [#version-constant](./ARCHITECTURE.md#version-constant)). Add a Changesets entry (`pnpm changeset`) for changes affecting published packages, documented behaviour, or release-facing contributor guidance; use `pnpm changeset add --empty` only when deliberately no package release is needed.
- **EmDash upgrades:** Whenever the `emdash` devDependency in `packages/emdash/package.json` changes, follow the block-type audit checklist in [`PACKAGE_ARCHITECTURE.md#emdash`](./PACKAGE_ARCHITECTURE.md#emdash) (enforced by `packages/emdash/tests/translate-content.test.ts`).
- **Cancellation & comments:** Forward `signal: AbortSignal` and call `signal?.throwIfAborted()` at unbounded hot-path awaits ([#abortsignal](./ARCHITECTURE.md#abortsignal)). Keep inline comments tight ("why" only); long-form design belongs in [`ARCHITECTURE.md`](./ARCHITECTURE.md).
- **No unsolicited publishing:** Do not commit, push, publish, open a PR, change remote settings or delete user work without explicit permission.

## Fast checks & completion contract

- **Fast package loop:** `pnpm verify core|emdash|astro|constellation` (Oxfmt, Oxlint, `pnpm check:context`, build prerequisites, package tests, typecheck; skips workerd, boundaries, typed lint and packed consumer).
- **Pre-push gate:** `pnpm verify` (Oxfmt, `pnpm lint`, `pnpm check:context`, one full `pnpm build` across all four packages, Node/workerd/boundary tests, `pnpm typecheck:packages` across all four packages, `pnpm lint:types:prebuilt`, and `pnpm check:packages --skip-build` across all four packages — three public + private Constellation; fails if any Git-visible file mutates). See [`CONTRIBUTING.md#commands`](./CONTRIBUTING.md#commands).
- **Docs checks** (when docs, config options, or public `exports` change): `pnpm --filter polystella-docs build`, `check-exports`, and `check-examples`. Network/release checks (`pnpm audit:prod`, changeset validation, `pnpm check:baseline`) run in dedicated CI jobs.
- **Dry-run & CLI checks** (use fixtures/fakes, never live AI or R2 writes): in a consumer repo, `polystella translate --dry-run` skips provider calls and R2 writes and prints summary counts (configured remote glossaries still load); add `LOG_LEVEL=debug` (e.g. `LOG_LEVEL=debug polystella translate --dry-run --file '<path>'`) to parse sources and print planned R2 keys. In this repo's local fixture: `LOG_LEVEL=debug pnpm playground:mdx-jsx:translate:dry-run`. Offline UI catalog checks: `polystella check-ui` (read-only), `polystella sync-ui --check` (read-only), `polystella translate-ui --sync-only` (mutates JSONs).
- **Handoff contract:** Keep changes in the lowest owning package with `exports` parity; update affected docs and run `pnpm build:llms` when any `llms-full.txt` source changes; add the appropriate changeset; format and run `pnpm verify` (plus docs checks when relevant); run independent review (and focused tests for non-trivial logic); report changed files, compatibility, checks run or skipped, and remaining risk.
