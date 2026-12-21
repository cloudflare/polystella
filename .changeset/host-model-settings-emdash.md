---
"@cloudflare/polystella-emdash": minor
---

Administrators can set the sampling temperature and the reply, first-token and idle timeouts, beside max output tokens, in Translation settings and for a single run, within upper bounds the deployment sets. This is where to set the temperature now that `models.params` can't.

- `provider.temperature` sets a deployment default (0 to 2, not sent unless set). `provider.limits` caps what administrators and runs may set: `maxTokens`, `temperature`, `timeoutMs`, `firstTokenTimeoutMs` and `idleTimeoutMs`. Each limit defaults to PolyStella's own ceiling (`maxTokens` keeps its 256 to 131,072 range), and a `provider` default can't be above its limit.
- The server refuses a setting above its limit, and ignores a saved one that a later, lower limit excludes. A run's settings win over Translation settings, which win over `provider`.
- A temperature for a model that rejects it (Claude 4.7 and later) is refused when the options load, or when settings are saved or a run starts, naming the model.
- A run's temperature and timeouts are accepted by `batch/start`, `batch/retry` and `translate-content`, stored on the job, and left out of the job listing, so no MCP tool definition changes. A retry from the job list doesn't carry them over.
- None of these settings is part of the cache key.
