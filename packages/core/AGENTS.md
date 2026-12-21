# Core contributor guide

Package map for `@cloudflare/polystella-core`. Shared rules, hard invariants and the handoff contract live in the root [`AGENTS.md`](../../AGENTS.md); step-by-step recipes live in the [contributor skill](../../skills/polystella-contributor/SKILL.md).

## Ownership

- **Translation protocol (root entrypoint):** the `Translator` contract, `PermanentProviderError` and `OutputExhaustedError` ([`translator.ts`](./src/translator.ts)), prompts and response parsing ([`prompt.ts`](./src/prompt.ts)), token estimates and batch packing ([`batch.ts`](./src/batch.ts)), one batch with retries and output-exhaustion splits ([`translate-batch.ts`](./src/translate-batch.ts), [`output-exhaustion.ts`](./src/output-exhaustion.ts)), document-level grouping, prompt ceiling and corrective resends ([`translate-segments.ts`](./src/translate-segments.ts)), and per-message outcomes ([`outcomes.ts`](./src/outcomes.ts)).
- **Portable subpaths:** [`adapters/`](./src/adapters/) owns source syntax, [`providers/`](./src/providers/) owns model transport, [`catalog/`](./src/catalog/) owns catalog lookup, message syntax and AI fill.
- **Node-only [`cli/`](./src/cli/):** the shared `check-ui`, `sync-ui` and `translate-ui` commands, `polystella.config.mjs` loading and glossary I/O. Astro and EmDash ship the `polystella` executables and dispatch here.
- **Not Core:** hosts own policy. Astro owns options, cache, R2 and URLs; EmDash owns collections, model allowlist and routes ([#package-boundaries](../../ARCHITECTURE.md#package-boundaries)).
- **Public API:** every entry in [`package.json`](./package.json) `exports` is published; keep exports and behaviour compatible.

## Common changes

- **Prompt or response format:** edit [`prompt.ts`](./src/prompt.ts); test in [`prompt.test.ts`](./tests/prompt.test.ts). The prompt is not in the cache key, so cached pages keep their old output until [a cache-key input changes](../../ARCHITECTURE.md#cache-key).
- **Batching or retries:** packing lives in [`batch.ts`](./src/batch.ts), provider retries in `translateBatch` (p-retry, stops on `PermanentProviderError`, splits on `OutputExhaustedError` within one `maxRetries + 1` call budget), grouping, prompt-ceiling splits and corrective resends (on the same budget) in `translateSegments`. Test in [`batch.test.ts`](./tests/batch.test.ts), [`translate-batch.test.ts`](./tests/translate-batch.test.ts), [`output-exhaustion.test.ts`](./tests/output-exhaustion.test.ts) and [`translate-segments.test.ts`](./tests/translate-segments.test.ts). See [#translation-batching](../../ARCHITECTURE.md#translation-batching).
- **Portable adapter:** follow the [`FileAdapter`](./src/adapters/adapter.ts) contract; [`json.ts`](./src/adapters/json.ts) is the simplest structured reference, tested in [`structured-adapters.test.ts`](./tests/adapters/structured-adapters.test.ts). Markdown and MDX live in [`adapters/markdown/`](./src/adapters/markdown/) with [`markdown.test.ts`](./tests/adapters/markdown.test.ts) and [`mdx.test.ts`](./tests/adapters/mdx.test.ts). `groupSegments` must flatten back to the same segment objects, and markers go inside `applyTranslations` ([root invariants](../../AGENTS.md#invariants) 2 and 3). A new extension also needs an Astro wrapper registered in [`registry.ts`](../astro/src/parsing/registry.ts), so run `pnpm verify astro` too. Recipe: [#add-adapter](../../skills/polystella-contributor/SKILL.md#add-adapter).
- **Provider transport:** [`anthropic.ts`](./src/providers/anthropic.ts) is the smallest reference; [`workers-ai.ts`](./src/providers/workers-ai.ts) covers HTTP and binding transports and picks each model family's request format by model id (replies are read by shape; test in [`workers-ai-formats.test.ts`](./tests/providers/workers-ai-formats.test.ts)), and collects DeepSeek and GLM streams under deadlines in [`workers-ai-stream.ts`](./src/providers/workers-ai-stream.ts) (test in [`workers-ai-stream.test.ts`](./tests/providers/workers-ai-stream.test.ts)); [`http-error.ts`](./src/providers/http-error.ts) classifies permanent statuses; a reply stopped at the output token limit throws `OutputExhaustedError` from the provider's stop field, never from error text. Test in [`providers.test.ts`](./tests/providers/providers.test.ts) with an injected `fetchImpl` or a fake binding. Host mappings: [`cli/provider.ts`](./src/cli/provider.ts) ([test](./tests/cli/provider.test.ts)), [Astro](../astro/src/translation/provider.ts), [EmDash](../emdash/src/server/routes/provider.ts). Recipe: [#add-provider](../../skills/polystella-contributor/SKILL.md#add-provider).
- **Catalog messages and ICU:** syntax and formatting in [`catalog/message.ts`](./src/catalog/message.ts), plural categories in [`catalog/locale-tags.ts`](./src/catalog/locale-tags.ts), AI fill and validation in [`catalog/translate.ts`](./src/catalog/translate.ts). Catalog fill keeps its own retry with corrections and calls `translateBatch` with `maxRetries: 0`; its corrective retries and output-exhaustion splits share one budget. Test in [`catalog-message.test.ts`](./tests/catalog-message.test.ts), [`catalog-icu-syntax.test.ts`](./tests/catalog-icu-syntax.test.ts) and [`catalog-translate.test.ts`](./tests/catalog-translate.test.ts). See [#ui-strings](../../ARCHITECTURE.md#ui-strings) and [#catalog-messages](../../ARCHITECTURE.md#catalog-messages).
- **Shared catalog command:** model it on [`check-ui.ts`](./src/cli/check-ui.ts) and register it once in `CATALOG_COMMANDS` in [`run-command.ts`](./src/cli/run-command.ts); both host CLIs read names, help and dispatch from there. Test in [`run-command.test.ts`](./tests/cli/run-command.test.ts) and [`run-command-lazy.test.ts`](./tests/cli/run-command-lazy.test.ts), and add the verb to the packed-host parity list in [`check-cli-hosts.mjs`](../../scripts/check-cli-hosts.mjs). Recipe: [#add-cli-subcommand](../../skills/polystella-contributor/SKILL.md#add-cli-subcommand).
- **Catalog config (`polystella.config.mjs`):** parse and validate in [`cli/config.ts`](./src/cli/config.ts); test in [`config.test.ts`](./tests/cli/config.test.ts). Astro reuses this loader, so also run `pnpm verify astro`.

## Local rules

- Root, `catalog`, `adapters` and `providers` use standard Web APIs only; Node imports belong under `src/cli/`. [`reusable-packages.test.ts`](../../tests/boundaries/reusable-packages.test.ts) and the [workerd fixture](../../tests/workerd/) enforce it.
- Keep `run-command.ts` light: handlers load on first use, which the lazy-loading test checks.
- Forward `signal` and call `signal?.throwIfAborted()` at unbounded awaits, as the providers do ([#abortsignal](../../ARCHITECTURE.md#abortsignal)).
- Tests stay offline: fake `Translator`s, injected `fetchImpl` or fake bindings, never live AI or R2.
- Ask first before changing a hard invariant, a new export or subpath (also update [`check-packages.mjs`](../../scripts/check-packages.mjs) and [`exports.md`](../../docs/src/content/docs/reference/exports.md)), a new adapter extension, a new runtime dependency, or widening permanent HTTP statuses.
- Changes that affect published behaviour need a `@cloudflare/polystella-core` changeset (`pnpm changeset`).

## Verification

Run from the workspace root after `pnpm install --frozen-lockfile`:

- `pnpm verify core`: Oxfmt, Oxlint, generated-context check, Core tests and typecheck. Core needs no build first.
- One file: `pnpm --filter @cloudflare/polystella-core test tests/cli/run-command.test.ts`.
- Portability: `pnpm test:workerd` and `pnpm test:boundaries` build what they need.
- Host consumers: `pnpm verify astro` and `pnpm verify emdash` build Core first, then test the hosts against it.
- Packed CLI parity: `pnpm check:packages` builds, packs and installs every package into a clean consumer, then runs [`check-cli-hosts.mjs`](../../scripts/check-cli-hosts.mjs) against both CLIs.
- Before pushing: `pnpm verify` (the full gate in [CONTRIBUTING.md#commands](../../CONTRIBUTING.md#commands)).
