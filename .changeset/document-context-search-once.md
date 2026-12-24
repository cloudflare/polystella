---
"@cloudflare/polystella-core": patch
---

Prepare prompts faster when a call has `documentContext`. The note was searched for glossary terms again for every message; now once per request. With a long note full of glossary terms, a catalog of 5,000 messages took 5.9 seconds to prepare and now takes 2.7. Prompts, checks and cache keys stay the same.
