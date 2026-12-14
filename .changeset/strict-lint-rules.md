---
---

Make Oxlint block non-null assertions outside tests and unused variables and imports, and add `pnpm lint:types`, which runs type-aware Oxlint (floating promises, exhaustive switches) over the five package TypeScript projects in CI. Fix the existing findings without changing behaviour, and correct the `RunTranslationOptions.signal` docs to match the cancellation already described for the next Astro release. Tooling only; no package release.
