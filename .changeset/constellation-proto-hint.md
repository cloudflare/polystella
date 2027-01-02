---
---

Keep a Constellation translation request's hint for the key `__proto__`. It was left out without a word; now it reaches the model like any other hint. This also corrects what was accepted by mistake: a `__proto__` hint that names no text is refused with `INVALID_HINTS`, and one that isn't a text with `INVALID_REQUEST`. The same `Idempotency-Key` with another `__proto__` hint now gets `IDEMPOTENCY_KEY_REUSED`.
