---
title: CLI overview
description: The polystella binary and its verb-style subcommands.
aiGenerated: true
sidebar:
  label: Overview
---

The package exposes a single `polystella` binary with verb-style
subcommands:

| Command                   | Purpose                                           | Network          |
| ------------------------- | ------------------------------------------------- | ---------------- |
| `polystella translate`    | Markdown pipeline outside `astro build`           | AI provider + R2 |
| `polystella audit-mdx`    | Warn about likely missed MDX translation surfaces | None (offline)   |
| `polystella check-ui`     | Drift detection over UI-string JSONs              | None (offline)   |
| `polystella sync-ui`      | Mechanical key reconciliation (no AI)             | None (offline)   |
| `polystella translate-ui` | Sync + AI-fill of empty UI-string placeholders    | AI provider only |

Run `polystella --help` for the top-level menu, or
`polystella <subcommand> --help` for per-subcommand flags.

## How the subcommands fit together

`translate` and the `*-ui` subcommands address two distinct surfaces
in a localised Astro site:

- **`translate`** handles **content** — markdown files, MDX,
  structured TOML/JSON/YAML. The AI translates body prose and
  configured frontmatter / structured-data fields. Output lands in
  the R2 cache and the staging directory; Astro picks it up at
  build time.
- **`check-ui`** / **`sync-ui`** / **`translate-ui`** handle
  **chrome text** — nav labels, CTAs, error messages — which lives
  in per-locale JSON files (`src/content/i18n/<locale>.json`) and
  is consumed via `Astro.locals.t`. These don't go through R2;
  they're tiny, hand-curated, and edits to the source locale need
  to propagate to the others without re-translating everything.

You typically run `translate` infrequently (build-time, in CI) and
`check-ui` / `sync-ui` / `translate-ui` as you edit UI strings
locally. Wire `check-ui` into a pre-commit hook so the build never
fails on drift.

Run `audit-mdx` while onboarding an MDX-heavy project or adding a
new component recipe. It is warn-only and does not need provider or
R2 credentials.

## How the Astro config is loaded

Every subcommand reads the locale set from the project's
`astro.config.{mjs,js,ts,mts}`, loaded the same way Astro loads it:
a plain Node import first, then — if that fails — through the Vite
installed with the project's `astro`. Configs that import
TypeScript-only packages therefore work without workarounds.

## Exit codes

Across all subcommands:

- `0` — success.
- `1` — configuration error (missing/bad `astro.config.mjs` or
  `polystella.config.mjs`).
- `2` — work failed: a `(file, locale)` pair failed in `translate`,
  drift detected in `check-ui`, pending changes in
  `sync-ui --check`, or token-preservation never converged in
  `translate-ui`.

CI scripts should check for `0` vs anything else; the `1` vs `2`
distinction is mostly for human operators triaging a failure.

## Where the CLI lives

The commands are split across two packages:

- **`translate` and `audit-mdx`** are owned by the Astro package
  (`@cloudflare/polystella-astro`) and shipped in its `polystella`
  binary. `translate` is a thin layer over the same
  `runTranslationPass` orchestrator the Astro integration uses —
  there's nothing it does that the integration doesn't; it just
  exposes the entry point outside of `astro build`.
- **`check-ui` / `sync-ui` / `translate-ui`** live in the shared
  `@cloudflare/polystella-core/cli` subpath: Node.js tooling with no
  standalone binary. Two hosts dispatch the exported command
  handlers — the `polystella` binary from
  `@cloudflare/polystella-astro` and the EmDash CLI host in
  `@cloudflare/polystella-emdash`.

The translate command matters for two scenarios:

- **One-off re-translations.** `polystella translate --file
  "blog/hello.md"` retranslates one file without rebuilding the
  rest of the site.
- **CI dispatch.** Workers Builds runs the integration during the
  normal build, but if you want a separate "translate now" job
  (e.g. nightly), the CLI is what it invokes.

See the subcommand pages for flag-level detail.
