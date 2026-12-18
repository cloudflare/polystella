---
title: Public exports
description: "Every export path across the three public packages, with ownership and import examples."
aiGenerated: true
---

PolyStella ships thirty-three public import paths across three packages.

| Owner  | Path                                               | Purpose                                                                                                   | Example                                                                                                 |
| ------ | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Core   | `@cloudflare/polystella-core`                      | `Segment`, glossary and translator contracts, prompts, batching, parsing provider responses, and retries. | `import { translateSegments } from "@cloudflare/polystella-core";`                                      |
| Core   | `@cloudflare/polystella-core/catalog`              | Dependency-free catalog lookup, fallback, and interpolation.                                              | `import { buildTranslateFn } from "@cloudflare/polystella-core/catalog";`                               |
| Core   | `@cloudflare/polystella-core/catalog/translate`    | Selected-entry catalog AI translation and `{{token}}` validation.                                         | `import { translateCatalogEntries } from "@cloudflare/polystella-core/catalog/translate";`              |
| Core   | `@cloudflare/polystella-core/adapters`             | Portable Markdown, MDX, JSON, YAML, and TOML adapters plus parser and key-path helpers.                   | `import { jsonAdapter } from "@cloudflare/polystella-core/adapters";`                                   |
| Core   | `@cloudflare/polystella-core/providers`            | All provider factories from one entrypoint.                                                               | `import { createWorkersAIBindingTranslator } from "@cloudflare/polystella-core/providers";`             |
| Core   | `@cloudflare/polystella-core/providers/workers-ai` | Workers AI HTTP and binding factories plus their structural input types.                                  | `import { createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers/workers-ai";`     |
| Core   | `@cloudflare/polystella-core/providers/anthropic`  | Anthropic HTTP factory.                                                                                   | `import { createAnthropicTranslator } from "@cloudflare/polystella-core/providers/anthropic";`          |
| Core   | `@cloudflare/polystella-core/cli`                  | Shared Node.js catalog commands and filesystem utilities.                                                 | `import { runCheckUi } from "@cloudflare/polystella-core/cli";`                                         |
| Core   | `@cloudflare/polystella-core/cli/check-ui`         | Catalog drift command parser and handler.                                                                 | `import { runCheckUi } from "@cloudflare/polystella-core/cli/check-ui";`                                |
| Core   | `@cloudflare/polystella-core/cli/config`           | Narrow config loader used by catalog commands.                                                            | `import { loadPolystellaConfig } from "@cloudflare/polystella-core/cli/config";`                        |
| Core   | `@cloudflare/polystella-core/cli/drift`            | Catalog drift detection and formatting.                                                                   | `import { loadAndCheckDrift } from "@cloudflare/polystella-core/cli/drift";`                            |
| Core   | `@cloudflare/polystella-core/cli/glossary`         | Node.js glossary loading from YAML files, HTTP, R2, or a bundle.                                          | `import { loadGlossaries, loadGlossariesWithSources } from "@cloudflare/polystella-core/cli/glossary";` |
| Core   | `@cloudflare/polystella-core/cli/run-command`      | Shared dispatch for catalog CLI hosts.                                                                    | `import { runCatalogCommand } from "@cloudflare/polystella-core/cli/run-command";`                      |
| Core   | `@cloudflare/polystella-core/cli/sync`             | Catalog key reconciliation and layout-aware writing.                                                      | `import { syncLocaleDict } from "@cloudflare/polystella-core/cli/sync";`                                |
| Core   | `@cloudflare/polystella-core/cli/sync-ui`          | Catalog sync command parser and handler.                                                                  | `import { runSyncUi } from "@cloudflare/polystella-core/cli/sync-ui";`                                  |
| Core   | `@cloudflare/polystella-core/cli/translate-ui`     | Catalog AI translation command parser and handler.                                                        | `import { runTranslateUi } from "@cloudflare/polystella-core/cli/translate-ui";`                        |
| EmDash | `@cloudflare/polystella-emdash`                    | Native EmDash descriptor, routes, administrator policy, catalog override helpers, and the event sink.     | `import { polystellaEmdash } from "@cloudflare/polystella-emdash";`                                     |
| EmDash | `@cloudflare/polystella-emdash/admin`              | Native React catalog, settings, and content-editor panel entry consumed by EmDash.                        | `import { contentEditorPanels } from "@cloudflare/polystella-emdash/admin";`                            |
| EmDash | `@cloudflare/polystella-emdash/api`                | Typed REST client for the plugin's routes, for CI, scripts and other Workers.                             | `import { createPolystellaClient } from "@cloudflare/polystella-emdash/api";`                           |
| EmDash | `@cloudflare/polystella-emdash/astro`              | Companion Astro integration for runtime catalog locals and enabled overrides.                             | `import { polystellaEmdashAstro } from "@cloudflare/polystella-emdash/astro";`                          |
| EmDash | `@cloudflare/polystella-emdash/client`             | Astro locals augmentation and the runtime `TranslateFn` type.                                             | `/// <reference types="@cloudflare/polystella-emdash/client" />`                                        |
| EmDash | `@cloudflare/polystella-emdash/config`             | Deployment-time glossary loading from YAML files, HTTP, R2, or a bundle.                                  | `import { loadGlossaryDefaults } from "@cloudflare/polystella-emdash/config";`                          |
| EmDash | `@cloudflare/polystella-emdash/content`            | EmDash content getters that add `entry.polystella` (the AI-translated flag).                              | `import { getEnrichedEntry } from "@cloudflare/polystella-emdash/content";`                             |
| EmDash | `@cloudflare/polystella-emdash/openapi`            | Builds the OpenAPI 3.1 document of the REST routes.                                                       | `import { createOpenApiDocument } from "@cloudflare/polystella-emdash/openapi";`                        |
| EmDash | `@cloudflare/polystella-emdash/openapi.json`       | The same OpenAPI 3.1 document, written at build time.                                                     | `import openapi from "@cloudflare/polystella-emdash/openapi.json" with { type: "json" };`               |
| EmDash | `@cloudflare/polystella-emdash/queue`              | Cloudflare Queues consumer for server-side batch translation jobs.                                        | `import { handlePolystellaBatchQueue } from "@cloudflare/polystella-emdash/queue";`                     |
| Astro  | `@cloudflare/polystella-astro`                     | Default export: the Astro integration factory and Astro-owned host utilities.                             | `import polystella from "@cloudflare/polystella-astro";`                                                |
| Astro  | `@cloudflare/polystella-astro/content`             | Content-config helpers: `polystellaCollections`, `file`, `polystellaLoader`.                              | `import { polystellaCollections } from "@cloudflare/polystella-astro/content";`                         |
| Astro  | `@cloudflare/polystella-astro/runtime`             | Runtime API: `getLocalizedEntry`, `getLocalizedCollection`, `localizedHref`, `polystellaMiddleware`.      | `import { localizedHref } from "@cloudflare/polystella-astro/runtime";`                                 |
| Astro  | `@cloudflare/polystella-astro/runtime/middleware`  | Direct middleware entrypoint used by the integration. Rarely imported by consumers.                       | `import { polystellaMiddleware } from "@cloudflare/polystella-astro/runtime/middleware";`               |
| Astro  | `@cloudflare/polystella-astro/i18n`                | UI-string glue: `i18nLoader`, `i18nSchema`, `getTranslations`, `getDictionary`, drift helpers.            | `import { getDictionary } from "@cloudflare/polystella-astro/i18n";`                                    |
| Astro  | `@cloudflare/polystella-astro/catalog`             | Pure catalog helpers for JSON UI-string dictionaries.                                                     | `import { buildTranslateFn } from "@cloudflare/polystella-astro/catalog";`                              |
| Astro  | `@cloudflare/polystella-astro/catalog/middleware`  | Catalog-only middleware that binds `Astro.locals.t` and `Astro.locals.lhref`.                             | `import { catalogMiddleware } from "@cloudflare/polystella-astro/catalog/middleware";`                  |
| Astro  | `@cloudflare/polystella-astro/catalog/astro`       | Catalog-only Astro integration factory.                                                                   | `import catalogAstro from "@cloudflare/polystella-astro/catalog/astro";`                                |
| Astro  | `@cloudflare/polystella-astro/react`               | React hooks: `useTranslations`, `useLocalizedHref` for islands.                                           | `import { useTranslations } from "@cloudflare/polystella-astro/react";`                                 |
| Astro  | `@cloudflare/polystella-astro/recipes`             | MDX recipe helpers and built-in recipes.                                                                  | `import { defineMdxRecipe } from "@cloudflare/polystella-astro/recipes";`                               |
| Astro  | `@cloudflare/polystella-astro/recipes/starlight`   | Conservative Starlight MDX recipe.                                                                        | `import { starlightRecipe } from "@cloudflare/polystella-astro/recipes/starlight";`                     |
| Astro  | `@cloudflare/polystella-astro/client`              | Types only. Reference from `src/env.d.ts` for virtual-module types. No runtime import.                    | `/// <reference types="@cloudflare/polystella-astro/client" />`                                         |

## Direct package flow

Low-level consumers run directly in-process, with no hosted service or
extra network hop:

```text
source/record -> adapter -> core -> provider -> core -> adapter -> output
```

For example, extract a JSON field, translate it through core, and apply
the returned map through the same adapter:

```ts
import { EMPTY_GLOSSARY, translateSegments } from "@cloudflare/polystella-core";
import { jsonAdapter } from "@cloudflare/polystella-core/adapters";
import { createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers/workers-ai";

const source = JSON.stringify({ title: "Hello" });
const parsed = jsonAdapter.parse(source, "record.json");
const segments = jsonAdapter.extractSegments(parsed, source, {
  sourcePath: "record.json",
  translatableKeys: { "record.json": ["title"] },
});
const translator = createWorkersAIHttpTranslator({
  accountId: "your-account-id",
  apiToken: "your-api-token",
  modelId: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  maxTokens: 8192,
});
const { translations } = await translateSegments({
  translator,
  segments,
  glossary: EMPTY_GLOSSARY,
  sourceLocale: "en-US",
  targetLocale: "pt-BR",
});
const output = jsonAdapter.applyTranslations(parsed, source, translations);
```

The [JSON adapter page](/adapters/json/) covers field selection,
including `**` and quoted keys, and how to keep a failed field's
source text.

Core's root, catalog, adapters, and providers entrypoints use standard Web
APIs and work in Workers without `nodejs_compat`. Only core's `/cli` subpath
is Node.js-only.

## Which import goes where

### Direct core, adapter, and provider use

```ts
import { translateSegments, type Translator } from "@cloudflare/polystella-core";
import { markdownAdapter, type FileAdapter } from "@cloudflare/polystella-core/adapters";
import { createAnthropicTranslator } from "@cloudflare/polystella-core/providers/anthropic";
```

### `astro.config.mjs`

```js
import polystella from "@cloudflare/polystella-astro";
```

### `polystella.config.mjs`

Usually no imports are needed — it's a plain config object. If you
use MDX recipes, import them here:

```js
import { starlightRecipe } from "@cloudflare/polystella-astro/recipes/starlight";
```

### `src/content.config.ts`

```ts
import { polystellaCollections } from "@cloudflare/polystella-astro/content";
import { i18nLoader, i18nSchema } from "@cloudflare/polystella-astro/i18n";
```

### `src/env.d.ts`

```ts
/// <reference types="@cloudflare/polystella-astro/client" />
```

### `.astro` page templates

Use `Astro.locals` for the locale-bound runtime — no explicit import
required. The middleware populates these automatically.

For explicit imports (uncommon — `getStaticPaths` and similar):

```ts
import { getLocalizedEntry, getLocalizedCollection, localizedHref } from "@cloudflare/polystella-astro/runtime";
```

### React islands

```tsx
import { useTranslations, useLocalizedHref } from "@cloudflare/polystella-astro/react";
```

### Locale switcher

PolyStella doesn't ship a built-in component. See the
[locale-picker cookbook recipe](/cookbook/locale-picker/) for a
copy-paste starting point you can drop into your project.

## What's NOT public

Anything not in the table above is implementation detail and may move
between minor versions. Each package's `package.json` `exports` field is
the source of truth.

Low-level names formerly exported from the retired `@cloudflare/polystella` package moved to
their owners: `Segment`, `Glossary`, `Translator`,
`PermanentProviderError`, prompt helpers, and batching are in
`@cloudflare/polystella-core`; portable parsing and application helpers
are in `@cloudflare/polystella-core/adapters`; concrete transports are in
`@cloudflare/polystella-core/providers`. The old low-level imports have no
compatibility shims.
