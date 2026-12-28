---
title: Errors and request IDs
description: Trace an API call, diagnose failed segments and decide when to retry a translation.
aiGenerated: true
---

Save the `X-Request-Id` response header with the HTTP status. Constellation generates a new ID for every attempt, even if you supply one. Translation responses and JSON errors include the same value as `requestId`. Give the operator that ID to find the matching log entry. Keep credentials and customer text out of support messages.

## Diagnose a response

Read the JSON `error` message and `code` when present. Even a failed request can include `results`. For an HTTP `200`, check [each locale's status](/api/#read-the-response) for partial failures.

| HTTP  | Example code or cause                                                 | Action                                                                                            |
| ----- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `400` | `INVALID_CONTENT`, `FIELDS_REQUIRED`, `UNKNOWN_OPTION`                | Check the [request format](/api/translate/) and field names.                                      |
| `401` | Missing or invalid credential, disabled account                       | Check the service account and key expiry.                                                         |
| `403` | `SOURCE_NOT_AVAILABLE`, `TARGET_NOT_AVAILABLE`, `MODEL_NOT_AVAILABLE` | Check IDs, grants for every target and allowed models.                                            |
| `409` | Idempotency conflict                                                  | [Check the replay code](/api/idempotency/) before resending.                                      |
| `413` | `REQUEST_TOO_LARGE`, `SEGMENT_TOO_LARGE`, `OUTPUT_TOO_LONG`           | [Reduce the request](/api/limits/) or split the named text.                                       |
| `499` | `CANCELLED`                                                           | The caller disconnected. Check client timeouts.                                                   |
| `500` | `MODEL_SETTINGS_INVALID`, `GLOSSARY_UNAVAILABLE`                      | Ask the operator to check the model chain or glossary storage.                                    |
| `500` | `TRANSLATION_FAILED`                                                  | No locale returned usable text. Inspect the segment errors.                                       |
| `501` | `TRANSLATION_OFF`                                                     | Ask the operator to [enable translation](/constellation/models/).                                 |
| `504` | `DEADLINE_EXCEEDED`                                                   | Send less content, or wait if the message says to try later. Without `results`, nothing was paid. |

## Find the failed text

`results["pt-PT"].errors` lists problems by `code` and `message`. When present, `segment` identifies a paragraph (`"1"`), catalog key (`"basket.empty"`), path (`"books[0].title"`) or Markdown body text (`"body:0"`).

If every error is `PROVIDER_ERROR`, pause before retrying. For `PLACEHOLDER_MISMATCH` or `GLOSSARY_MISMATCH`, inspect the affected text and rules first. Repeating a fully failed request can incur charges again.
