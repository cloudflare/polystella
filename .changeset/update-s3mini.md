---
"@cloudflare/polystella-core": patch
"@cloudflare/polystella-astro": patch
---

Update `s3mini` to 1.0.3 for R2 cache and glossary access. Reads, writes, listing, and deletes behave as before, and R2 failures now surface as `S3ServiceError` instead of a minified class name. `s3mini` 1 is ESM-only and, under Bun 1.4+, serves some reads through `Bun.S3Client` unless a custom `fetch` is passed.
