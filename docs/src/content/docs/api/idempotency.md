---
title: Idempotency and retries
description: Repeat a translation after a lost response and recognise when another call can cost money.
aiGenerated: true
---

Generate a fresh `Idempotency-Key` for each new [translation request](/api/). Use a UUID or another random value of 1–255 printable ASCII characters without spaces. Keep the key and request body together until you receive a result.

If the connection breaks, send the same body and key with the same service account. Rotating its API key is fine. Permissions are checked again. Preserve the order inside `content` and `context.hints`.

## Interpret a repeat

| Response                     | Next step                                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `200` with `replayOf`        | Use the saved result. `replayOf` identifies the original request; this attempt has its own `requestId`. `usage` reflects the original calls. |
| `409 REQUEST_IN_PROGRESS`    | Wait the number of seconds in `Retry-After`, then repeat with the same key.                                                                  |
| `409 IDEMPOTENCY_KEY_REUSED` | Check the body. Use a new key for a different request.                                                                                       |
| `409 ANSWER_NOT_KEPT`        | The original translation incurred charges, but the answer is unavailable. A fresh key translates and charges again.                          |

A saved partial answer stays partial. To complete Bookshop's catalog, send only the failed messages with a new key. Markdown and MDX require the whole page again.

**A repeat can cost money.** Complete failure, cancellation before a result, expiry or a crash while saving can lead to another run. A key protects against duplicate calls when a saved result is available, even with `cache: "bypass"`.

## Storage and privacy

By default, answers are available for one hour after completion and share 100 MB across the installation. Answers over 1.9 MB or beyond the available space cannot be replayed.

The database stores the whole answer, including untranslated document fields and any failed text retained in the result. Expiry ends API access; cleanup and backups can retain data longer. Omit the header when Constellation must not store a replay copy.
