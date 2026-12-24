---
"@cloudflare/polystella-core": patch
---

Prepare prompts faster when a call has `documentContext`. The note was searched for glossary terms again for every message; now once per call, and messages that use nothing else share the result. With a long note that has 200 glossary terms, a catalog of 5,000 messages took 6.4 seconds to prepare and now takes 0.6. Prompts, checks and cache keys stay the same.
