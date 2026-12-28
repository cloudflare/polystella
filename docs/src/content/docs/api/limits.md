---
title: Translation limits
description: Size batches by target count, selected text and the time available for translation.
aiGenerated: true
---

Each installation can set `translationLimits`. These defaults apply to one [translation request](/api/):

| Limit                                                    | Default       |
| -------------------------------------------------------- | ------------- |
| JSON request body                                        | 250,000 bytes |
| Target locales                                           | 30            |
| Paragraphs, messages or selected strings                 | 1,000         |
| Texts × target locales                                   | 1,000         |
| Selected text bytes × target locales, excluding catalogs | 50,000        |
| Estimated prompt tokens across targets before retries    | 250,000       |
| Structured values, including arrays and objects          | 25,000        |
| Nesting depth                                            | 32            |
| Time to return a response                                | 50 seconds    |

For example, 600 English book descriptions fit the translation count for `pt-PT`. Adding a second target brings the count to 1,200. Send one locale at a time or split the descriptions into smaller batches. Check the byte limit separately. Each request can select up to 50 field paths.

## When a request is too large or slow

- `REQUEST_TOO_LARGE`: read `error` to identify the limit. Reduce the number of targets or texts.
- `SEGMENT_TOO_LARGE`: split a long paragraph at a blank line or shorten the context and instructions sent with every call.
- `DEADLINE_EXCEEDED`: put priority locales first and reduce the batch size. Calls stop five seconds before the deadline so the server can return completed work. Signing in and reading the glossary count toward the same time. A `504` without `results` ended before any call, so nothing was paid: send it again later.

Set client and proxy timeouts above the server's deadline. These limits apply per request, as does the maximum of four model calls at once. They do not cap a service account's total spend.
