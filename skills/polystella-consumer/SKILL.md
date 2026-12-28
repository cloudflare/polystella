---
name: polystella-consumer
description: Add or maintain PolyStella in an existing Astro project. Use when integrating AI-driven build-time content localization, configuring R2 caching, wiring locale-prefixed routes, or debugging an existing PolyStella setup in a downstream project.
---

# polystella-consumer

You are working in an Astro project that consumes the `@cloudflare/polystella-astro`
package. This skill covers integration, configuration, common
pitfalls, and the debug flow.

If you are working on the `polystella` package source itself (adding
adapters, editing translators, modifying the cache layer), STOP and
load `polystella-contributor` instead.

## What PolyStella does

Build-time content localization for Astro:

- **Translates** content collections (`.md`, `.mdx`, `.toml`, `.json`, `.yaml`) into additional locales using AI (Workers AI or Anthropic).
- **Caches** translations in Cloudflare R2, content-addressed by source bytes + glossary + model. Unchanged content costs zero on rebuild.
- **Injects routes** under `/[lang]/...` for each non-default locale.
- **Provides runtime APIs** on `Astro.locals` (`t`, `lhref`, `getLocalizedEntry`, `getLocalizedCollection`) and React hooks (`useTranslations`, `useLocalizedHref`).
- **Maintains UI strings** via per-locale JSON dicts with drift detection, sync, and AI-fill subcommands.

Visitors get static bytes — no runtime AI calls.

## Installation

Install from npm:

```bash
pnpm add @cloudflare/polystella-astro
```

The standalone CLI binary is still named `polystella`.

Peer dependency: `astro ^7.0.10`.

## Four-file integration

Set up these four files. The locale set lives in `astro.config.mjs`
ONLY — everything else derives from it.

### 1. `astro.config.mjs`

```js
import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";
import polystella, { astroSitemapI18n } from "@cloudflare/polystella-astro";
import polystellaConfig from "./polystella.config.mjs";

// Hoist `i18n` so the same object feeds Astro routing, PolyStella
// translation, AND the sitemap helper. One source of truth.
const i18n = {
  defaultLocale: "en-US",
  locales: ["en-US", "pt-BR", "ja-JP"],
  routing: { prefixDefaultLocale: false },
};

export default defineConfig({
  i18n,
  integrations: [sitemap(astroSitemapI18n(i18n, { hreflang: { en: "en-US" } })), polystella(polystellaConfig)],
});
```

### 2. `polystella.config.mjs`

Where provider, glossary, R2, format-specific keys live. The schema source
of truth is `packages/astro/src/config/options.ts` in the repository;
everything is zod-validated at the boundary.

Skeleton:

```js
import "dotenv/config";

export default {
  // R2 config (branch-dispatched — see "Branch-isolated cache" below)
  r2: {
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucket: "your-bucket-name",
    prefix: "i18n/",
    // readOnly: derived from environment; see below
  },
  provider: {
    kind: "workers-ai",
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: process.env.CLOUDFLARE_API_TOKEN,
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    // maxTokens: 8192,  // DON'T LOWER — see Pitfall #3
  },
  // Per-locale model override (optional):
  // model: { default: "@cf/meta/...", "ja-JP": "@cf/qwen/..." },

  glossary: { file: "./i18n/glossary/{locale}.yaml" }, // or http, r2, inline, bundle
  overridesDir: "i18n/overrides", // <locale>/<mirrored-path>

  // Translatable frontmatter keys per source glob:
  frontmatter: {
    "content/publications/**/*.md": ["title", "description"],
    "content/people/**/*.md": ["position", "bio"],
  },

  // Per-batch document-context framing (improves cross-section consistency):
  markdown: {
    contextKeys: {
      "content/publications/**/*.md": ["title", "excerpt"],
    },
  },

  // Locale-prefixed routes — list any pages that need shimming:
  routes: [
    "src/pages/index.astro",
    "src/pages/[slug].astro",
    // { source: "src/pages/[slug].astro", imports: ["./src/styles/publication.css"] },
  ],

  // CSS imports for shims (see Pitfall #5):
  routesImports: ["./src/styles/global.css"],
};
```

### 3. `src/content.config.ts`

```ts
import { defineCollection } from "astro:content";
import { polystellaCollections } from "@cloudflare/polystella-astro/content";
import { i18nLoader, i18nSchema } from "@cloudflare/polystella-astro/i18n";

import { publications, people } from "./content-schemas";

export const collections = {
  ...polystellaCollections({
    source: { publications, people },
  }),
  // Hand-authored UI-strings collection, drift-detected at build:
  i18n: defineCollection({ loader: i18nLoader(), schema: i18nSchema() }),
};
```

### 4. `src/env.d.ts`

```ts
/// <reference types="@cloudflare/polystella-astro/client" />
```

Picks up types for PolyStella's virtual modules (`polystella:runtime-config`).

## Direct package use

Use the lower-level packages when Astro should not own the operation:

```text
source/record -> adapter -> core -> provider -> core -> adapter -> output
```

- Import translation contracts, glossaries, prompts, batching, and
  `PermanentProviderError` from `@cloudflare/polystella-core`.
- Import portable format adapters from
  `@cloudflare/polystella-core/adapters`.
- Import Workers AI and Anthropic factories from
  `@cloudflare/polystella-core/providers` or its provider subpaths.

These packages use standard Web APIs and run in Workers without
`nodejs_compat`; enabling `nodejs_compat` is also supported. The Astro
package has no compatibility shims for low-level imports that moved to
these owners.

## UI strings

Chrome text (nav, footer, accessibility strings) lives in
`src/content/i18n/<locale>.json` as flat key→string dicts. The
default-locale file is the single source of truth; non-default
locales must match its key set.

Workflow:

1. Edit `src/content/i18n/en-US.json` — add, remove, or change keys.
2. Run `polystella translate-ui` to propagate changes through other locales.
3. Spot-check translations; hand-edit any keys where you want exact wording. The AI step only fills _empty_ values, so a hand-written value stays untouched on subsequent runs.
4. Commit. The pre-commit hook should run `polystella check-ui` automatically when `src/content/i18n/` is staged.

Strings are ICU messages with double outer braces. Every placeholder
opens with `{{` and closes with `}}`; branch bodies use single braces:

```json
{
  "jobs.count": "{{count, plural, =0 {No roles} one {# role} other {# roles}}}",
  "jobs.showing": "Showing {{visible}} of {{total, plural, one {# role} other {# roles}}}",
  "jobs.team": "l''équipe {{company}}"
}
```

`t("jobs.count", { count: 3 })` picks the branch with the locale's plural
rules, so do not hand-roll `interpolateLabel` or `.replace("{{x}}")`
helpers. Write `''` for an apostrophe directly before `{{`, `}` or a
plural `#`. For islands, pass the locale: `useTranslations(dict, locale)`.
Locale codes that are not BCP 47 tags (`jp`, `es-la`) need
`localeTags: { jp: "ja", "es-la": "es-419" }` in `polystella.config.mjs`;
the build fails until every code resolves to a tag `Intl` knows.

Wire the pre-commit hook (`.githooks/pre-commit`):

```sh
if printf '%s\n' "$STAGED" | grep -qE '^src/content/i18n/'; then
  pnpm exec polystella check-ui
fi
```

## Catalog-Only Adoption

<a id="catalog-only-adoption"></a>

Use this path when a project wants PolyStella's JSON catalog flow but
already owns content localization, routing, or collection lookups. It
does not register translated content collections, route shims, R2 cache
clients, or localized collection APIs.

Astro integration:

```ts
import { defineConfig } from "astro/config";
import catalogAstro from "@cloudflare/polystella-astro/catalog/astro";

export default defineConfig({
  i18n: {
    defaultLocale: "en-US",
    locales: ["en-US", "pt-BR", "ja-JP"],
  },
  integrations: [
    catalogAstro({
      baseDir: "./src/i18n",
      middleware: true,
      driftCheck: true,
    }),
  ],
});
```

Manual middleware with explicit dictionaries:

```ts
import { catalogMiddleware } from "@cloudflare/polystella-astro/catalog/middleware";

export const onRequest = catalogMiddleware({
  defaultLocale: "en-US",
  locales: ["en-US", "pt-BR"],
  getDictionary: async (locale) => {
    if (locale === "en-US") return (await import("./i18n/en-US.json")).default;
    if (locale === "pt-BR") return (await import("./i18n/pt-BR.json")).default;
    return undefined;
  },
});
```

The catalog middleware binds only `Astro.locals.t` and
`Astro.locals.lhref`. The CLI commands still apply; use `--base` if the
catalog directory is not `./src/content/i18n`:

```sh
polystella check-ui --base ./src/i18n
polystella sync-ui --base ./src/i18n
polystella translate-ui --base ./src/i18n
```

Entries that are not messages (inlang's `$schema`, variant-message
arrays) go in `catalog.ignoreKeys` in `polystella.config.mjs`, never in
the `catalogAstro()` or `polystella()` options. Patterns are regex
strings matched against the whole dotted key:
`catalog: { ignoreKeys: ["\\$schema"] }`. The CLI, the drift checks and
`catalogAstro()` skip them and leave them untouched in locale files.

Catalogs written in standard single-brace ICU (`{name}`, inlang's ICU
plugin) need `catalog: { messageSyntax: "icu" }` in the same file; the
default `"polystella"` reads `{{name}}`. EmDash can't read that file:
pass the same block as `catalog` in the `polystellaEmdash()` /
`polystellaEmdashAstro()` options (`catalog: polystellaConfig.catalog`).

When one source string needs different translations ("Post" as a button
verb vs. a list noun), give `translate-ui` hints in a context file:
`<defaultLocale>.context.json` beside the source catalog, or the file
named by `catalog.contextFile` (relative to the project root; it must
exist, and the two are never merged). It mirrors the catalog's keys,
nested or dotted, with a string hint per key; list only keys that need
one. A malformed file stops `translate-ui` (exit 1); hints for keys not
in the source are warned about. The file is never a locale: not synced,
checked, translated or shipped. Editing a hint keeps filled translations;
clear a target value and rerun `translate-ui` to translate it again.

Catalog files accept two formats, auto-detected per file (all locale
files must use the same format):

- Flat — `{ "site.title": "Cloudflare Blog" }`.
- Nested — groups flattened to the same dotted keys, so `t("site.title")`
  works identically in both formats:

  ```json
  {
    "site": {
      "i18n_group_title": "Site",
      "title": "Cloudflare Blog"
    }
  }
  ```

`i18n_group_title` is optional per-group metadata for tooling that
reads the JSON; it is excluded from `t()` keys, drift checks, and AI
translation.

## Runtime APIs

In `.astro` files:

```astro
---
const { t, lhref, getLocalizedEntry, getLocalizedCollection } = Astro.locals;

const { slug } = Astro.params;
const entry = await getLocalizedEntry("publications", slug);

const activePeople = await getLocalizedCollection("people", ({ data }) => data.type === "active");
---

<a href={lhref("/foo")}>{t("nav.foo")}</a>
```

Outside `.astro` (utility scripts, getStaticPaths, React islands):

```ts
import { getLocalizedEntry, getLocalizedCollection, localizedHref } from "@cloudflare/polystella-astro/runtime";

import { useTranslations, useLocalizedHref } from "@cloudflare/polystella-astro/react";
import { getDictionary } from "@cloudflare/polystella-astro/i18n";
```

## Branch-isolated R2 cache

Three modes, dispatched automatically by `polystella.config.mjs`:

| Mode               | Env signals                          | r2.prefix                            | Writes?                   |
| :----------------- | :----------------------------------- | :----------------------------------- | :------------------------ |
| Local build        | neither var set                      | `i18n/` (read-only against main)     | NO                        |
| CI build (main)    | `WORKERS_CI_BRANCH=main`             | `i18n/`                              | YES                       |
| CI build (preview) | `WORKERS_CI_BRANCH=<other>`          | `previews/<branch>/i18n/` + fallback | YES (preview prefix only) |
| Explicit CLI       | `POLYSTELLA_CLI=1` (set by `cli.ts`) | per resolved branch                  | YES                       |

**Key mental model:** a developer's local `pnpm build` can NEVER overwrite production. To populate R2 from outside CI, use the explicit `polystella translate` CLI.

Configure a lifecycle rule on the R2 bucket to expire `previews/*` after 30 days. The package only prunes within its configured prefix, so cross-build cleanup of orphan preview prefixes needs the lifecycle rule.

## Override files (hand translations)

Drop a file at `i18n/overrides/{locale}/<mirrored-path>` and it wins over AI output verbatim. Overrides go through the URL rewriter (idempotent) but are NOT written to R2 — they live in your repo, not in the cache.

Use overrides for content you want to control exactly (legal copy, brand names, marketing taglines).

## Glossary

Configure one per-locale YAML source using `glossary.file`,
`glossary.http`, `glossary.r2`, or `glossary.inline`. File paths, HTTP
URLs, and R2 keys use `{locale}`; PolyStella loads one object per target
locale. See the glossary concept guide for the YAML shape and private
repository examples.

`glossary.bundle: { url, headers }` instead fetches one JSON document
with every locale under `locales` (for example from Constellation). A
configured locale missing from the bundle logs a warning and translates
without a glossary.

Each message or group gets only the terms its own text (or the document
context) uses; in a shared request, an entry only some messages use is
marked `[only: …]` with their ids (`[except: …]` when most use it). A style rule with `when: { terms: [...] }`
or `when: { pattern: "<regex>" }` is sent only when a segment or the document context matches. `doNotTranslate` and
`preferredTranslations` entries match their exact capitalisation; use
`{ term | translation, ignoreCase: true }` to match any. Entries match only as
written; `inflections: true` also matches other forms (`policy` → "policies"
with the built-in English suffixes). `glossary.inflectionRules` adds rules per
source language: `suffixes` as `[ending, replacement]` pairs and `words` as
groups of forms (`{ es: { suffixes: [["", "s"], ["z", "ces"]] }, en: { words: [["child", "children"]] } }`).
A preferred `translation` can be a list of equally approved wordings.
Translations are checked for each term their source uses: a miss is sent
back once and then fails that file (`polystella translate` exits 2), unless
the entry sets `warnOnly: true` (the default with `inflections: true`), which
keeps the translation and logs a warning. A sentence that comes back in the
source language ("model returned the source text") is resent and fails the
same way; if it should stay the same, put its words, without the closing
punctuation, on `doNotTranslate`. Checks run only on cache misses.

Editing a glossary changes that locale's glossary hash and re-translates
the whole corpus for that locale.

## Build report

After every translation pass, `astro build` (and `polystella translate`) writes `dist/i18n-r2-report.json` with per-pair outcomes: cache hits, AI translations, overrides, errors, locally-skipped pairs, prune actions. Check it when something looks wrong.

## Common pitfalls (top 10)

1. **Locale set drift** — `astro.config.mjs`'s `i18n.locales` is the only source of truth. Don't duplicate it in `polystella.config.mjs`. The `astroSitemapI18n(i18n, ...)` helper takes the same `i18n` block. Sitemap config that doesn't match Astro's `i18n` ships locale-prefixed URLs with no `hreflang` annotations — search engines treat them as duplicate content.
2. **Empty preview cache panic** — A PR preview's R2 prefix is `previews/<branch>/i18n/`, initially empty. The fallback to `i18n/` means cache hits still come from main; new translations write to the preview prefix. This is correct behaviour.
3. **Workers AI `maxTokens` default** — The schema default is `8192`. Lowering it truncates multi-segment translations into invalid JSON. Keep it at `8192` unless you've measured single-segment files and know what you're doing.
4. **`pnpm i18n:sync` alone is not enough** — Sync only reconciles keys; it leaves new keys as `""` placeholders. The build's drift check fails on `""` in a non-default locale when the source value is non-empty. Run `pnpm i18n:translate` (or hand-edit) to fill placeholders before committing.
5. **CSS missing on translated routes** — Translated pages render via shims; Astro's per-route stylesheet injection doesn't follow CSS through child `<SourcePage />` components. List your global CSS in `routesImports` (or per-route via the object form) so shims emit the import directly.
6. **Keep UI catalog formatting checks read-only** — The UI-string sync writer preserves blank-line section breaks between key groups. Use your formatter's check mode in pre-commit hooks so it cannot rewrite that layout.
7. **Placeholders or plural branches broken by AI** — Validated post-translation (names, select keys, `=N` branches, the target's plural categories); after all retries the key is left empty for manual fix-up. `check-ui` flags the same problems in hand edits, including `l'{{company}}` (write `l''{{company}}`).
8. **Override files don't get cache-invalidated** — Edits to overrides aren't reflected in the cache (overrides aren't cached). The override is read fresh every build.
9. **MDX vs MD** — `.mdx` uses MDX syntax rules (imports/exports, JSX, expressions); `.md` stays plain Markdown. If your `.md` files use Markdown-only constructs, don't accidentally rename them to `.mdx`.
10. **R2 credentials in repo** — Never commit credentials. Use `.env` (gitignored) + `dotenv/config` at the top of `polystella.config.mjs`. Workers Builds inject credentials via env vars; local development reads from `.env`.

## CLI quick reference

```bash
polystella translate                          # translate for current git branch
polystella translate --branch main            # target main's R2 prefix explicitly
polystella translate --locale pt-BR           # one locale only
polystella translate --file 'foo.md'          # one file
polystella translate --dry-run                # plan summary (skip provider calls and R2 writes); add LOG_LEVEL=debug to print planned R2 keys
polystella translate --prefix 'custom/i18n/'  # direct r2.prefix override

polystella check-ui                           # drift detection (offline)
polystella sync-ui                            # reconcile key sets (offline)
polystella sync-ui --check                    # dry-run sync, exits non-zero if work pending
polystella translate-ui                       # sync + AI-fill empty placeholders
polystella translate-ui --locale pt-BR        # one locale only
polystella translate-ui --sync-only           # same as `sync-ui`
```

Exit codes: `0` clean, `1` config error, `2` translation/sync work failed.

Typical host-project package.json wrappers:

```json
{
  "scripts": {
    "translate": "polystella translate",
    "translate:dry": "polystella translate --dry-run",
    "i18n:check": "polystella check-ui",
    "i18n:sync": "polystella sync-ui",
    "i18n:translate": "polystella translate-ui"
  }
}
```

## Debug flow

When a translation is wrong:

1. Run `LOG_LEVEL=debug polystella translate --dry-run --file '<source-path>'` to parse the file and print the planned R2 key (plain `--dry-run` prints summary counts rather than individual R2 keys). Verify the key is what you expect.
2. Inspect the staged file at `<root>/.astro/i18n-staging/<locale>/<source-path>`. Did the AI output land there? Is the marker (`aiTranslated: true`) in the frontmatter?
3. Check the build report (`dist/i18n-r2-report.json`) — check `outcome` (`cache-hit`, `ai-translated`, `override`, `skipped-no-translate`, `local-skipped`, or `error`).
4. If a glossary entry should have applied: open the configured `glossary` source for that locale (for example `i18n/glossary/<locale>.yaml`, or the bundle's `locales.<locale>`) and confirm the term is listed. `polystella translate --dry-run` logs which source each locale loaded from.
5. If an override should have applied: confirm the path `i18n/overrides/<locale>/<exact-mirror-of-source>` exists.
6. Re-run with `LOG_LEVEL=debug polystella translate --file '...'` for batch-level detail (segment count, batch count, oversize warnings).
7. To force a fresh translation safely, reproduce in an isolated temporary fixture with a fresh staging directory, translation cache disabled (omit `r2`, or use an isolated disposable `r2.prefix` with no `readFallbackPrefixes`), no matching override file or `noTranslate: true`, and a fake provider for tests. For real content updates, changing a [cache-key input](../../ARCHITECTURE.md#cache-key) misses both caches automatically. Clearing only `<root>/.astro/i18n-staging/.polystella-index.json` still hits R2 (including any `r2.readFallbackPrefixes`), and clearing only one cache layer leaves the other layers in play; never delete shared or fallback R2 objects.

## What never to do

- Commit R2 credentials, Workers AI API tokens, or Anthropic API keys.
- Run `pnpm i18n:sync` and commit without `pnpm i18n:translate` — the build will fail on empty placeholders.
- Manually write to R2 from outside CI without setting `POLYSTELLA_CLI=1` (the CLI does this automatically; this is a warning if you're scripting against the R2 client directly).
- Move translation out of `astro:config:setup` — sibling collections will see empty staging dirs.
- Hardcode locale lists in multiple places. The `astro.config.mjs` `i18n` block is the single source of truth.

## Where to look

| You want to           | Look at                                                               |
| :-------------------- | :-------------------------------------------------------------------- |
| Understand the system | `https://github.com/cloudflare/polystella/blob/main/ARCHITECTURE.md`  |
| See config schema     | `node_modules/@cloudflare/polystella-astro/src/config/options.ts`     |
| See available exports | Each installed `@cloudflare/polystella*` package manifest             |
| See CLI flags         | `polystella --help`, `polystella <subcommand> --help`                 |
| Debug a translation   | `dist/i18n-r2-report.json`, `<root>/.astro/i18n-staging/<locale>/...` |
| File an issue         | `https://github.com/cloudflare/polystella/issues`                     |
