---
"@cloudflare/polystella-core": minor
---

Keep finished translations when time runs out.

- `translateSegments`, `translateCatalogEntries` and `translateUiStringsForLocale` take `deadline`: the time to stop, in epoch milliseconds like `Date.now()`. Several calls can share one value. When it passes, no provider call starts, running ones are cancelled, and with `partialResults` you get every finished translation. Without `partialResults` the call throws if work was left.
- Segments and messages that were not finished fail with the new code `DEADLINE_EXCEEDED`, beside the codes of a check they had already failed. It is never treated as a model's fault, so no retry, fallback model or smaller request follows.
- A provider that ignores its signal, such as the Workers AI binding, can't hold the call past the deadline. A cancelled call counts once in `attempts`, and in `usage` as one of the `unreportedCalls`, whose cost is unknown.
- Replies that arrived in time still go through every check. Your `validator` may start or finish after the deadline and gets only your `signal`, so a slow one needs its own limit.
- Cancelling through `signal` and permanent provider errors throw as before. Without `deadline` nothing changes.
