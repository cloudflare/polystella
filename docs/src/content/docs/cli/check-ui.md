---
title: polystella check-ui
description: "polystella check-ui — offline drift detection over UI-string JSONs."
aiGenerated: true
---

Pure drift detection over your project's UI-string JSON files.
Reads `astro.config.mjs` for the locale set, then runs the same
`loadAndCheckDrift` logic the integration uses, against
`src/content/i18n/` (or a custom base via `--base`).

No AI, no network, no writes. Safe for pre-commit hooks.

Both flat (string→string) and nested catalogs are supported. The
format is auto-detected per file; nested groups are flattened to
dotted keys for comparison, and an optional `i18n_group_title` key
per group is metadata for tooling — never a drift surface.

## Usage

```bash
polystella check-ui [flags]
```

## Flags

| Flag            | Purpose                                                          |
| --------------- | ---------------------------------------------------------------- |
| `--base <path>` | Override the dictionary directory (default: `src/content/i18n`). |
| `--help`        | Show flag help.                                                  |

## What counts as drift

Three failure modes:

1. **Missing keys.** A key exists in the default-locale file but
   not in some other locale's file.
2. **Extra keys.** A key exists in a non-default locale file but
   not in the default.
3. **Empty-placeholder values.** A non-default locale file has
   `""` where the default has a non-empty string. This means a key
   was synced (`sync-ui`) but never filled in by `translate-ui` or
   a human.

Intentional blanks are supported: if the source value is `""`, the
locale value being `""` is accepted as deliberate (probably a key
that doesn't apply to that locale).

## Message checks

`check-ui` also validates every string as a
[catalog message](/concepts/catalog-messages/):

- invalid syntax, with the offset of the problem;
- an apostrophe that hides a placeholder (`l'{{company}}`; write `l''{{company}}`);
- a translation whose placeholders, types, select keys or `=N` branches
  differ from the default-locale string, including a placeholder written a
  different number of times, a lost or added `%{name}` or numbered tag
  (`<0>…</0>`, `<1/>`), and numbered tags paired or nested differently;
- plural branches the locale never uses, and, in translations, missing ones.

The default-locale file is checked on its own, for syntax and unused
plural branches. Locale codes are mapped through `localeTags` from
`polystella.config.mjs` when that file exists, and keys matching its
[`catalog.ignoreKeys`](/configuration/#catalog-options) are neither
compared nor validated. With `catalog.messageSyntax: "icu"`, strings are
checked as [standard ICU](/concepts/catalog-messages/#standard-icu-syntax)
(`{name}`), and a default-locale string that isn't valid ICU is reported
while its translations are not checked.

## Pre-commit hook

A typical pre-commit hook runs `polystella check-ui` when files
under `src/content/i18n/` are staged, failing the commit on drift.
The hook prints actionable next-step commands so the operator
knows what to run:

```text
[polystella check-ui] drift detected
  - missing keys in pt-BR.json: nav.about
Suggested fix:
  pnpm i18n:sync       # add missing keys as ""
  pnpm i18n:translate  # AI-fill them
```

## Exit codes

- `0` — no drift; every non-default locale's key set matches the
  default.
- `1` — drift or message problems detected, a config error, or a
  missing default-locale file.
