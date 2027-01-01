# Contributing to PolyStella

Thanks for the interest. PolyStella is pre-1.0 and changes land
quickly. Contributions, issues, and proposals are welcome.

PolyStella is maintained by a small team. We cannot guarantee that
issues, discussions, or pull requests will be reviewed promptly, or
reviewed at all. The guidance below is meant to make contributions
easier to evaluate when maintainer time is available.

## Repository overview

PolyStella is a pnpm workspace with three public packages and one private
package under `packages/`:

- `packages/astro/` — `@cloudflare/polystella-astro` ([guide](./packages/astro/AGENTS.md)).
- `packages/core/` — platform-neutral translation orchestration, portable
  format adapters (`src/adapters/`), AI provider transports
  (`src/providers/`), and shared catalog CLI commands (`src/cli/`)
  ([guide](./packages/core/AGENTS.md)).
- `packages/emdash/` — native EmDash integration and catalog override policy
  ([guide](./packages/emdash/AGENTS.md)).
- `packages/constellation/` — `@cloudflare/polystella-constellation` (private),
  central glossary manager with portable server, Workers/Node adapters, and
  prebuilt web UI ([guide](./packages/constellation/AGENTS.md)).

The private root coordinates those packages, the `docs/` site, and the
`playgrounds/` fixtures.

The agent-facing context lives in [`AGENTS.md`](./AGENTS.md). The
package map lives in [`PACKAGE_ARCHITECTURE.md`](./PACKAGE_ARCHITECTURE.md), the
system-level design rationale lives in [`ARCHITECTURE.md`](./ARCHITECTURE.md),
the shared vocabulary lives in [`UBIQUITOUS_LANGUAGE.md`](./UBIQUITOUS_LANGUAGE.md),
and the security design lives in
[`.oss-scanner/threat_model.md`](./.oss-scanner/threat_model.md). Read those
before working on anything non-trivial; they save a lot of back-and-forth.

## Development setup

```bash
git clone https://github.com/cloudflare/polystella
cd polystella
pnpm install
```

Required:

- Node 22.23.4+ (24 recommended).
- pnpm 9+ (the lockfile is `pnpm-lock.yaml`).

## Commands

| Command                               | Purpose                                                                       |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| `pnpm verify`                         | Run every pre-push check with one build (see below).                          |
| `pnpm verify <package>`               | Focused checks for `core`, `emdash`, `astro` or `constellation`.              |
| `pnpm test`                           | Run package, Astro, workerd, and boundary tests.                              |
| `pnpm typecheck`                      | Build and typecheck all four packages (three public + private Constellation). |
| `pnpm build`                          | Build all four packages (three public + private Constellation).               |
| `pnpm format` / `pnpm format:check`   | Apply or check Oxfmt formatting across the workspace.                         |
| `pnpm lint`                           | Run Oxlint over the workspace.                                                |
| `pnpm lint:types`                     | Run type-aware Oxlint on the six package TypeScript projects.                 |
| `pnpm build:llms`                     | Regenerate `llms-full.txt` from canonical agent docs.                         |
| `pnpm check:context`                  | Fail if `llms-full.txt` is stale, without writing it.                         |
| `pnpm --filter polystella-docs dev`   | Run the Nimbus docs site locally.                                             |
| `pnpm --filter polystella-docs build` | Build the docs site (includes auto-generated config reference).               |
| `pnpm --filter polystella-docs check` | Astro check over docs content.                                                |

`pnpm verify` runs Oxfmt, `pnpm lint`, `pnpm check:context`, one
full `pnpm build`, every `:prebuilt` test suite, `pnpm typecheck:packages`,
`pnpm lint:types:prebuilt` and `pnpm check:packages --skip-build`, in that
order. It stops at the first failure, names the step and prints the command
to rerun it alone, and fails if a tracked or untracked file that Git sees
changes during a step (ignored outputs such as `dist/` are not checked).
`pnpm verify core|emdash|astro|constellation` runs only the formatting, lint
and context checks plus that package's build prerequisites, tests and
typecheck.

Standalone test commands without `:prebuilt` (for example `pnpm test` or
`pnpm test:node`) build their prerequisites first. CI builds once per job
instead: `pnpm build:test-deps` (Core, EmDash, Constellation library)
covers the `:prebuilt` test scripts (for example `pnpm test:prebuilt`),
`pnpm typecheck:packages` and `pnpm lint:types:prebuilt`;
`pnpm check:packages --skip-build` and `pnpm check:baseline --skip-build`
need a full `pnpm build` first. Use them only right after that build in the
same checkout.

`pnpm lint` checks every JavaScript, TypeScript and Astro file without type
information; its unused-variable rule skips `.astro` and `.d.ts` files.
`pnpm lint:types` adds the type-aware rules and Oxlint's type check, but only
for files the Core, EmDash, Astro, Constellation, Constellation UI and
Constellation workspace `tsconfig.json` files include. It does not cover `.astro` files, docs,
playgrounds, root scripts, the root `tests/` directory, or the Constellation
template. A `default:` does not make a switch over a finite union exhaustive:
list the remaining cases instead.

## Pull request workflow

1. **Open a Discussion first** for features, refactors, and
   performance work. PolyStella has tight coupling between adapters /
   providers / the cache layer; a 5-minute up-front discussion saves
   a rebase later. Bug fixes and docs-only changes can go straight to
   a PR if the scope is clear.
2. **Branch from `main`**. Branch names like
   `<type>/<short-slug>` are nice but not enforced.
3. **Add a changeset** for any change affecting published packages, documented
   behaviour, or release-facing contributor guidance. Run `pnpm changeset` from
   the repo root and follow the prompts (use `pnpm changeset add --empty` only
   when the change intentionally does not require a package release, such as
   docs-only or CI-only maintenance). Let Changesets version `core`, `emdash`,
   and `astro` independently; never bump manifests by hand.
4. **Run `pnpm verify`** locally before pushing, plus the docs build if
   docs or public APIs changed. CI runs the same steps but local-first
   saves round-trips.
5. **Reference the issue or Discussion** in the PR description if you
   opened one.

## Coding conventions

- **TypeScript strict mode**, including `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `noImplicitReturns`,
  `noFallthroughCasesInSwitch`. Tooling configured in
  `tsconfig.base.json` and each package's local config.
- **No `any`, no `!`.** Use `unknown` + type guards; use
  destructure-and-check instead of non-null assertions. Exception: files
  copied from the Nimbus component registry into `docs/src/components/ui/`
  may keep their `!`. See [`AGENTS.md`](./AGENTS.md) for the rationale.
- **`.describe()` every public schema field.** The docs site
  auto-generates the configuration reference; missing `.describe()`
  calls produce empty cells in the table.
- **Comments document the "why", not the "what".** Long-form
  rationale belongs in `ARCHITECTURE.md`. Inline comments are for
  non-obvious decisions and known footguns.
- **Tests are integration-heavy.** Package tests live under each
  `packages/*/tests/` directory. Astro tests under `packages/astro/tests/`
  mirror `packages/astro/src/` and include an end-to-end smoke suite.
  External glossary sources (`http`, `r2`, `bundle`) are tested with
  injected `fetch` mocks in `packages/core/tests/cli/glossary.test.ts`.

## Adding new APIs

Before adding to the public surface:

- **Is it covered by an existing export path?** Check the `exports` field in
  the owning `packages/*/package.json`; avoid adding a namespace when an
  existing entry already fits.
- **Does it have a documentation page?** `pnpm
  --filter polystella-docs check-exports` asserts every
  `exports` path is mentioned on `docs/src/content/docs/reference/exports.md`.
  CI fails if not.
- **Does the schema reference need updating?** The
  `docs/scripts/generate-config-ref.ts` script auto-walks
  `packages/astro/src/config/options.ts` zod schema. If your change adds a new
  config field, regenerate the page locally with
  `pnpm --filter polystella-docs prebuild` and verify the
  output reads cleanly.

## Adding a new adapter

Portable adapters implement `FileAdapter` in
`packages/core/src/adapters/adapter.ts`; Astro policy wrappers implement
`FileTypeAdapter` in `packages/astro/src/parsing/adapter.ts` and register via
`packages/astro/src/parsing/registry.ts`.
See [`ARCHITECTURE.md`](./ARCHITECTURE.md) `#adapter-contract` for
the full contract. The Markdown adapter is the reference
implementation.

## Adding a new provider

Providers implement the `Translator` interface in
`packages/core/src/translator.ts` and expose transports from
`packages/core/src/providers/`. Throw `PermanentProviderError` on
4xx HTTP responses that retries can't fix (400/401/403/404/422); throw
`OutputExhaustedError` when the provider's stop field says the reply hit
the output token limit; throw plain `Error` on anything retriable. See [`ARCHITECTURE.md`](./ARCHITECTURE.md)
`#translator-contract` for the detail.

## Reporting bugs

Bug reports against PolyStella are most useful when they include:

- Minimum reproducible config (the `polystella.config.mjs` slice
  that exhibits the issue).
- Source file(s) that trigger the issue (or a synthetic example
  with the same shape).
- The `i18n-r2-report.json` build report, if relevant.
- The PolyStella version (visible in the report; or `polystella --version`).

## License

By contributing, you agree that your contributions are licensed
under the MIT License — same as the project.
