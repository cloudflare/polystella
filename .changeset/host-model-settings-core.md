---
"@cloudflare/polystella-core": minor
---

The catalog commands' `provider` block in `polystella.config.mjs` takes `temperature`, `timeoutMs`, `firstTokenTimeoutMs` and `idleTimeoutMs` for Workers AI and Anthropic, beside `maxTokens`. Unset, requests are unchanged, and none of them is part of the cache key. A temperature for a model that rejects it (Claude 4.7 and later), or outside the provider's range, fails when the config loads, naming the model. This replaces setting `temperature` through Workers AI `provider.params`, which is rejected.
