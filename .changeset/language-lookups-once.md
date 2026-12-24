---
"@cloudflare/polystella-core": patch
---

Prepare prompts faster when a catalog needs many calls. The names and plural forms of a language were looked up again for every call; a catalog of 9,000 messages in ten languages took 2.1 seconds to prepare and now takes 0.9. Prompts, checks and cache keys stay the same.
