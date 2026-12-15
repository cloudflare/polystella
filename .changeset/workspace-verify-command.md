---
---

Add `pnpm verify`, which runs formatting, both Oxlint modes, a non-writing `llms-full.txt` freshness check, one full build, every test suite, the package typechecks and the packed-consumer check, stopping at the first failing step; `pnpm verify <package>` runs focused checks for one package. CI runs the same `pnpm check:context` step. Tooling only; no package release.
