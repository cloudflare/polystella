---
title: polystella translate-ui
description: "polystella translate-ui — sync followed by AI-fill of empty placeholders."
aiGenerated: true
---

Sync (key add/remove) followed by AI-fill of empty values. Queued
locale catalogs are split into small provider request batches. Uses
the same provider stack as the markdown pipeline. Token placeholders
(`{{name}}`) are validated post-translation; failures retry the
affected batch and, if persistent, leave the key empty for manual
fix-up.

## Usage

```bash
polystella translate-ui [flags]
```

## Flags

| Flag              | Purpose                                                          |
| ----------------- | ---------------------------------------------------------------- |
| `--base <path>`   | Override the dictionary directory (default: `src/content/i18n`). |
| `--locale <code>` | Run for one locale only.                                         |
| `--sync-only`     | Skip the AI step entirely (equivalent to `polystella sync-ui`).  |
| `--help`          | Show flag help.                                                  |

## How it works

1. Run `sync-ui` semantics first — reconcile keys across locales,
   add missing as empty placeholders.
2. For each non-default locale, collect every key whose value is
   `""` (and whose source value is non-empty — intentional blanks
   stay blank). Locale JSONs with no empty placeholders are skipped
   before provider setup.
3. Split each queued locale into request batches capped by
   `provider.batchInputTokenBudget` and 25 UI strings per request.
   Batches for a locale run sequentially.
4. Validate every translation against its source
   [message](/concepts/catalog-messages/): it must parse, keep every
   placeholder as many times as the source (in any order), keep `%{name}`
   and numbered tags (`<0>…</0>`, `<1/>`) paired and nested as in the
   source, keep select keys and `=N` branches, add no stray `{` or `}`
   (a doubled `}}}}` would show on the page), and write the target
   language's plural categories, which the prompt lists. Categories only
   exact millions select (`many` in French, Spanish, Italian) are
   optional, and branches the language never uses (`one` in Japanese)
   are removed automatically. A mismatch retries only the failed keys,
   and the retry prompt quotes each previous answer and what was wrong.
5. If a key still fails after retries, leave it empty. The next
   `check-ui` run will surface it as drift; the operator either
   fixes it by hand or re-runs `translate-ui` after editing the
   source. A sentence that comes back in the source language fails too;
   if that is right, see [When a text should stay the
   same](/concepts/glossaries/#when-a-text-should-stay-the-same).

Queued locales run in parallel up to `polystella.config.mjs`'s
`concurrency` cap, with a hard UI-locale maximum of 3. Output includes
`[n/total]` progress markers during the scan and translation phases so
large locale sets show how many catalogs are being handled.

Both flat and nested catalogs are supported. Nested groups are
flattened to dotted keys so `t("site.title")` works identically in
either format; an optional `i18n_group_title` key per group is
metadata and is never translated. Keys matching
[`catalog.ignoreKeys`](/configuration/#catalog-options) are never sent
to the model and stay as they are in every locale file.

With `catalog.messageSyntax: "icu"`, prompts and checks use
[standard ICU](/concepts/catalog-messages/#standard-icu-syntax) (`{name}`).
A default-locale string that isn't valid ICU is not sent to the model; it
is listed as a failure (exit 2) with a hint to fix it or ignore its key.

After the model calls, the command logs one `usage —` line: calls, input
and output tokens, and an **estimated** cost: tokens × list price. See
[Cost estimates](/providers/workers-ai/#cost-estimates) for where the
price comes from and `provider.prices`.

## Context files

One word can need different translations. "Post" can be a verb on a
button or a noun in a list. A context file tells the model what each
message means. It mirrors the source catalog's keys, nested or dotted,
with a short hint as each value. List only the keys that need one:

```json title="src/content/i18n/en-US.context.json"
{
  "editor": { "post": "Button: publish the draft now" },
  "list.post": "Noun: one blog article"
}
```

- **Where it lives:** `translate-ui` reads `<defaultLocale>.context.json`
  beside the source catalog when it exists. Set
  [`catalog.contextFile`](/configuration/#catalog-options) to use another
  file, relative to the project root. A configured file is the only one
  read: the two are never merged.
- **Errors:** a configured file that doesn't exist, invalid JSON, or a
  value that isn't a string or an object of strings stops the command
  (exit 1) before it syncs or translates anything. The message names the
  file, and the key when one value is wrong. `--sync-only` doesn't read
  the file.
- **Stale hints:** a hint whose key has no source message is reported as
  a warning and otherwise ignored.
- **Never a locale:** the context file is never translated, synced,
  checked or shipped. `sync-ui` and `check-ui` don't read it,
  `catalogAstro()` bundles only declared locale files, and the default
  `i18nLoader()` pattern skips `*.context.json`. Keep a file set with
  `catalog.contextFile` outside the catalog directory, or name it
  `*.context.json`.

Changing a hint does not touch existing translations: `translate-ui`
fills only empty values. To translate a message again with its new hint,
clear just that value in each target locale file and run the command:

```json title="src/content/i18n/pt-BR.json"
{ "editor": { "post": "" } }
```

```bash
pnpm i18n:translate
```

## Workers AI thinking and params

With `provider.kind: "workers-ai"`, `polystella.config.mjs` takes the
same settings as the EmDash plugin's
[`models`](/emdash/configuration/#thinking): a `provider.model` entry
can be `{ model, enable_thinking }`, and `provider.params` holds extra
input per model id. For example, think only for Japanese:

```js
provider: {
  kind: "workers-ai",
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
  apiToken: process.env.CLOUDFLARE_API_TOKEN,
  model: {
    default: { model: TRANSLATION_MODEL, enable_thinking: false },
    "ja-JP": { model: TRANSLATION_MODEL, enable_thinking: true },
  },
},
```

Astro's `provider.model` takes only model ids, so don't share this
`provider` object with `astro.config.mjs`. Astro ignores
`provider.params`.

## Temperature and timeouts

`provider` also takes `temperature`, `timeoutMs`, `firstTokenTimeoutMs`
and `idleTimeoutMs`, the same options Astro's `provider` takes
([reference](/configuration/reference/)). Unset, no temperature is sent
and replies keep their provider's default deadlines. A temperature for a
model that rejects it, such as Claude 4.7 and later, fails when the
config loads, naming the model. Workers AI `provider.params` can't set
`temperature`; use this option. None of them changes cached results.

## Why no R2 caching

The markdown pipeline caches translations in R2 because they're
expensive to recompute. UI-string translation isn't:

- Volume is tiny (~hundreds of strings × N locales).
- The cache-key design (per-file sha256) would force a full
  re-translation every time _any_ key in the file changes — a
  worse user experience than just re-translating the few changed
  keys.

If UI-string translation volume ever grows materially, a dedicated
per-string R2 cache could be added under an `i18n-ui/` prefix. For
now it's deliberately uncached.

## `dryRun` does NOT gate this command

The `dryRun` flag in `polystella.config.mjs` governs the markdown
pipeline — R2 writes, paid provider calls, branch dispatch — where
a preview-only run is genuinely useful. UI-string translation is
local-file-only and small-scale; the right "skip AI" mode is
`--sync-only`.

## Hand-translation always wins

If you don't want AI output for a specific key, write the value
directly in the locale JSON. `translate-ui` only fills _empty_
placeholders; an existing value (even one you typed five seconds
ago) is preserved.

## Example

```bash
pnpm i18n:translate                       # sync + AI-fill all locales
pnpm i18n:translate -- --locale pt-BR     # pt-BR only
pnpm i18n:translate -- --sync-only        # same as `pnpm i18n:sync`
```

## Exit codes

- `0` — every key was either translated cleanly or intentionally
  left empty.
- `1` — configuration error, including a missing or malformed context
  file.
- `2` — at least one key failed validation after its retries: its
  placeholders or message structure, or a glossary entry that isn't
  warn-only (see
  [Checking the translation](/concepts/glossaries/#checking-the-translation)).
  The key stays empty, and the output lists which key in which locale.
  Warn-only glossary misses, and misses the check can't be sure of (a
  loose `matchInflections` match, or an inflected entry for a target
  language without inflection rules), fill the key, print a warning and
  don't change the exit code.
