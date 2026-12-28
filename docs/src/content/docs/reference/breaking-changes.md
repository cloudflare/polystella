---
title: Breaking changes
description: Pre-1.0 breaking-change log.
aiGenerated: true
---

PolyStella is in pre-1.0 development. Breaking changes happen.
The log below tracks them so consumers can update incrementally.

Each public package's `CHANGELOG.md` is authoritative; this page mirrors
the breaking entries.

## Unreleased (v0.x)

### A sentence still in the source language fails

A whole sentence that the model returns unchanged is sent back while its
batch has calls left. If it still comes back unchanged, it now fails that
page's translation (`polystella translate` exits with code 2), fails the
EmDash entry's translation, or leaves the catalog key empty
(`translate-ui` exits with code 2). Until now it counted as translated.

If the sentence is right as it is, put its words on the do-not-translate
list. See [When a text should stay the
same](/concepts/glossaries/#when-a-text-should-stay-the-same) for this and
for the texts and languages that are never checked. Pages already in the
cache aren't checked again.

### `**` in key paths selects every string

In `keys` and `urls` rules, a `**` segment now means every string at
every depth (see [JSON adapter](/adapters/json/)) and must be the last
segment. It used to name a key called `**`. To select such a key, quote
it: `["**"]`. A rule such as `*.x` over a document with a key named
`**` now fails with `"**" must be the last segment`.

### Corrective resends count toward `maxRetries`

A segment that fails a check (inline markup, placeholders, a strict
glossary entry or a blocking validator finding) is resent with what was
wrong only while its batch has calls left. Resends now count toward the
batch's `maxRetries + 1` provider calls, together with retries and the
smaller requests sent after output exhaustion.

- Core's `translateSegments` with its default `maxRetries: 0` no longer
  resends a failed segment. Pass `maxRetries: 1` to keep one resend.
- Astro's default `maxRetries: 2` means at most 3 calls per batch, with
  up to 2 rounds of corrections. An `.mdx` page whose MDX placeholders
  don't come back is still translated again as a whole, as before.
- EmDash content translation keeps one retry or resend per batch.

### Translations must use the glossary's plain entries

Each translation is now checked against the glossary entries its source
uses. A plain preferred translation or do-not-translate term that the
translation still misses after its resends fails that page's translation
(`polystella translate` exits with code 2), fails the EmDash entry's
translation, or leaves the catalog key empty (`translate-ui` exits with
code 2). There are two fixes per entry:

- `inflections: true`: a miss only warns by default, and word forms of
  a preferred translation count when the target language has inflection
  rules.
- `warnOnly: true`: a miss only warns, and the entry still matches only
  as written.

In German, a plain `edge: Rand` rejects "am Ende des Randes". Use
`edge: { translation: Rand, inflections: true }` with
`glossary.inflectionRules: { de: { suffixes: [["", "es"]] } }`. See
[Checking the translation](/concepts/glossaries/#checking-the-translation).

### Catalog strings are ICU messages

UI-string catalogs now use ICU MessageFormat with double outer braces
(see [Catalog messages](/concepts/catalog-messages/)). Plain strings and
`{{name}}` placeholders keep working. Three things change:

- `TranslateFn` is an interface with required `raw(key)` and `locale`
  members. Replace hand-written `(key) => key` translators with
  `createPassthroughTranslateFn()` from `@cloudflare/polystella-core/catalog`.
- `{{user.name}}` and `{{first-name}}` are invalid messages; rename the
  placeholders. `t()` falls back to the default-locale string for them.
- A single apostrophe directly before `{{` quotes the placeholder away.
  Write `''` instead (`l''{{company}}`); `check-ui` reports the old form.

Every locale must resolve to a BCP 47 tag `Intl` recognises. Map codes
such as `jp` with `localeTags: { jp: "ja" }`.

### Low-level packages merged into core

The `@cloudflare/polystella-adapters`, `@cloudflare/polystella-providers`,
and `@cloudflare/polystella-cli` packages are removed. Their contents moved
into `@cloudflare/polystella-core` as namespaced subpaths:

- `@cloudflare/polystella-core/adapters` — portable formats.
- `@cloudflare/polystella-core/providers`, `.../workers-ai`, `.../anthropic` — provider transports.
- `@cloudflare/polystella-core/cli` and `@cloudflare/polystella-core/cli/*` — shared catalog commands.

No compatibility wrapper packages are published for the old names. Rewrite
imports to the new subpaths. Core's root, catalog, adapters, and providers
entrypoints remain Workerd-portable; Node imports exist only under `/cli`.

### Low-level APIs moved to owning packages

Translation contracts and orchestration now come from
`@cloudflare/polystella-core`, portable formats from
`@cloudflare/polystella-core/adapters`, and provider transports from
`@cloudflare/polystella-core/providers`. `@cloudflare/polystella-astro` owns the
Astro integration and host-owned APIs. No compatibility shims preserve the
old low-level root imports.

### `r2.bulkListOnStart` defaults to `true`

Issues one `r2.list()` per locale at the start of the live phase
to populate an in-memory key set, turning per-pair cache checks
into O(1) lookups.

Consumers with caches >10k keys per locale (rare) may want
`bulkListOnStart: false` if the list cost dominates. Most
consumers see strictly faster builds.

### `provider.batchInputTokenBudget` added

Soft cap on per-batch input tokens during translation. Default 4000. Affects how the translator splits large files into batches;
doesn't affect the cache (the cache key is per-file).

Existing consumers see no behaviour change unless they set the
value explicitly.

### Nested catalog format support

UI-string JSON dictionaries now support a nested format, with
`i18n_group_title` keys grouping related entries. The format is
auto-detected per file; `i18n_group_title` values are excluded from
keys, drift detection, and translation.

All locale files must match the default locale's format. A locale
file that mixes or diverges from the default's nested vs flat
structure fails validation.

### Catalog CLI commands extracted to `@cloudflare/polystella-core/cli`

The catalog subcommands (`check-ui`, `sync-ui`, `translate-ui`) and
their shared filesystem utilities now live in the
`@cloudflare/polystella-core/cli` subpath, shared by both the Astro and
EmDash hosts. Import the commands from the new subpath instead of
the old host-local paths.

### Catalog-only mode entrypoints

A catalog-only adoption path is now available via
`@cloudflare/polystella-astro/catalog/*` (integration, middleware,
and pure helpers). It binds only `Astro.locals.t` and
`Astro.locals.lhref` over JSON UI-string dictionaries, with no
content translation, routing shims, or R2 cache.

## How we track breaking changes

- Every breaking change gets an entry under "Breaking changes" in
  the relevant version's changelog block.
- Before 1.0, minor bumps (`0.x` → `0.y`) may contain breaking changes;
  read their entries before upgrading.
- Patch bumps (`0.x.y` → `0.x.z`) do not intentionally break public APIs.
- After 1.0, breaking changes require a major bump.

Package changelogs follow the [Keep a Changelog](https://keepachangelog.com/)
format.
