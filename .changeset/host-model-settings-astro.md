---
"@cloudflare/polystella-astro": minor
---

`provider` takes `temperature`, `timeoutMs`, `firstTokenTimeoutMs` and `idleTimeoutMs` for Workers AI and Anthropic, beside `maxTokens`. Unset, requests and deadlines are exactly as before, and none of these options is part of the cache key, so changing them keeps cached translations valid. A temperature for a model that rejects it (Claude 4.7 and later) fails the build when the options load, naming the model. The config reference lists the new options.
