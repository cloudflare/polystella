---
---

Let Constellation's translation requests take their AI calls from the shared capacity, so background jobs can never use up the calls that waiting people need. With the new, optional `capacity`, a request waits at most a fifth of its time limit for its first slot, and for models that have a fallback. When no call could start, it answers `503` `CAPACITY_UNAVAILABLE` with `Retry-After`, and nothing was paid. What is already translated is always kept, and `retryAfterSeconds` says when the rest may get its turn. A mistake in the limits answers `MODEL_SETTINGS_INVALID` before anything is sent, and `/ready` fails until it is fixed. Without `capacity` nothing changes.
