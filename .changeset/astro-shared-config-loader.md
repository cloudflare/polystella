---
"@cloudflare/polystella-astro": patch
---

`polystella translate` and `polystella audit-mdx` now load `polystella.config.mjs` the way the catalog commands do, so a config that imports a TypeScript-only package loads through Astro's Vite instead of failing under Node.
