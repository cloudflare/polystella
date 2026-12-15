---
---

Remove duplicated private helpers and literals in the Astro package: MDX rule hashing reuses the cache-key JSON canonicaliser, the integration and the CLI share build-report and R2 client construction, and defaults such as the R2 key prefix, staging directory, catalog directory and report filename come from one constant each. Pin the cache-key and MDX policy hash bytes in tests, and point code comments at ARCHITECTURE.md slug anchors. Internal refactor; no package release.
