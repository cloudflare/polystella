---
"@cloudflare/polystella-core": patch
"@cloudflare/polystella-astro": patch
---

Define the catalog command names, help and dispatch once in Core, so the Astro and EmDash CLIs list and route the same commands. Core loads each catalog handler only when it runs. The Astro top-level help embeds Core's catalog help block.
