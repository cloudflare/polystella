---
title: Permanent errors
description: PermanentProviderError vs retriable failures — how the retry loop decides.
aiGenerated: true
---

When a provider call fails, PolyStella has to decide: retry, or
give up? The `PermanentProviderError` class encodes that decision.

## The class

Owned by the platform-neutral core package:

```ts
import { PermanentProviderError, type Translator } from "@cloudflare/polystella-core";
```

Both built-in providers (`workers-ai`, `anthropic`) throw it from
their `translate(...)` method on specific HTTP statuses.

## Which statuses are "permanent"

| HTTP status | Classification | Reasoning                                                                          |
| ----------- | -------------- | ---------------------------------------------------------------------------------- |
| 400         | Permanent      | The request is invalid. Retries with the same body will fail.                      |
| 401         | Permanent      | Auth failure. Retries with the same credentials will fail the same way.            |
| 403         | Permanent      | Forbidden — wrong account, wrong model permission, gated feature. Retry won't fix. |
| 404         | Permanent      | Model id is wrong (or revoked). Retry against the same id will fail.               |
| 422         | Permanent      | Request shape rejected at validation. Retries with the same body will fail.        |
| 408         | Retriable      | Timeout. Backoff before retry.                                                     |
| 425, 429    | Retriable      | Rate-limited / too-early. Backoff before retry.                                    |
| 5xx         | Retriable      | Server-side error. Backoff before retry.                                           |
| Other 4xx   | Retriable      | Default. The built-in permanent set is deliberately narrow.                        |

## What the retry loop does

PolyStella uses `p-retry` for the translator retry loop:

```ts
import pRetry from "p-retry";
import { isOutputExhaustedError, isPermanentProviderError, parseResponse } from "@cloudflare/polystella-core";

const translations = await pRetry(
  async () => {
    signal?.throwIfAborted();
    const rawText = await translator.translate(systemPrompt, userPrompt, signal);
    return parseResponse(rawText, expectedIds);
  },
  {
    retries: callsLeftInBudget - 1,
    factor: 2,
    randomize: true,
    shouldRetry: ({ error }) => !isPermanentProviderError(error) && !isOutputExhaustedError(error),
  },
);
```

If `translator.translate(...)` throws a `PermanentProviderError`,
the retry loop short-circuits and propagates the error. The build
fails fast.

If it throws an `OutputExhaustedError`, the same request is not sent
again: PolyStella sends smaller requests instead, from the same
attempt budget (see [Output exhaustion](#output-exhaustion)).

For any other error (network drop, 5xx, malformed model output that
the parser rejects), the retry loop backs off and tries again. The
backoff is exponential with jitter to avoid thundering-herd against
the provider.

## When you'd write your own

If you implement a custom provider (rare; the two built-in
providers cover the common cases), throw `PermanentProviderError`
for any failure that retries can't fix:

```ts
const translator: Translator = {
  modelId: "example-model",
  async translate(systemPrompt, userPrompt, signal) {
    signal?.throwIfAborted();
    const response = await fetch(endpoint, {
      method: "POST",
      body: JSON.stringify({ systemPrompt, userPrompt }),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (response.status === 401) throw new PermanentProviderError("authentication failed");
    if (!response.ok) throw new Error(`provider error ${response.status}: ${await response.text()}`);
    return response.text();
  },
};
```

The retry loop sees `PermanentProviderError` and stops. Anything
else gets retried, except output exhaustion.

Before the package split this class was a low-level named export from
`@cloudflare/polystella`. Import it from core now; no compatibility shim
is provided by the Astro package.

## Output exhaustion

`OutputExhaustedError` means the model stopped at its output token
limit, so the reply is incomplete. It is neither permanent nor
retried as is: PolyStella sends smaller requests instead (see
[Batching](/providers/batching/#when-the-model-runs-out-of-output-tokens)).
The built-in providers throw it from the provider's own stop field
(Workers AI `finish_reason: "length"`, or
a Responses-style `incomplete_details.reason: "max_output_tokens"`; Anthropic
`stop_reason: "max_tokens"`), never from error text. A custom
provider should do the same, and report usage through `onResponse`
first:

```ts
import { OutputExhaustedError, isOutputExhaustedError, translateBatch } from "@cloudflare/polystella-core";

// Inside `translate(...)`, after reporting usage through `onResponse`:
if (data.stop_reason === "max_tokens") throw new OutputExhaustedError({ modelId: "example-model", maxTokens: 4096 });

// Callers recognise it by type, not by message. `segmentId` names a segment that ran out on its own.
try {
  await translateBatch(batchOptions);
} catch (error) {
  if (isOutputExhaustedError(error)) console.warn(error.modelId, error.segmentId);
  throw error;
}
```

## Why a call failed and how long to wait

`providerErrorInfo(error)` tells a program what happened, so it never has
to read the message. It works on whatever `translateBatch`,
`translateSegments` or a translator throws. With `partialResults`, a
failed outcome has the same data as `providerError`.

```ts
import { providerErrorInfo, translateBatch } from "@cloudflare/polystella-core";

try {
  await translateBatch(batchOptions);
} catch (error) {
  const info = providerErrorInfo(error);
  if (info === undefined || info.kind === "refused") throw error;
  // `busy` or `down`: try again later. Cap the wait, which is passed on as the provider sent it.
  await tryAgainIn(Math.min(info.retryAfterMs ?? 30_000, 600_000));
}
```

| Field          | What it holds                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`         | `busy`, `down` or `refused`                                                                                                           |
| `status`       | The HTTP status; 200 for an error reported inside a reply. Absent without an answer, and when the Workers AI binding rejects the call |
| `code`         | The provider's own code: a Workers AI error number such as `"3036"`, or an Anthropic error type such as `"overloaded_error"`          |
| `retryAfterMs` | The wait from `Retry-After`, sent as seconds or as a date, in milliseconds. The Workers AI binding never passes it on                 |

| Kind      | Meaning                                   | Examples                                                                                                      |
| --------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `busy`    | Too many requests, or no capacity         | 425, 429, 529; Workers AI 3021 (requests per minute), 3036 (free daily allowance used up), 3040 (no capacity) |
| `down`    | An outage, a timeout or a lost connection | 408, 409, 5xx, `ProviderTimeoutError`, a failed `fetch`                                                       |
| `refused` | The same request will fail again          | Every other 4xx, such as a wrong key or an unknown model                                                      |

- A known provider code decides the kind before the status does.
- `busy` can last: Workers AI 3036 ends when the daily allowance renews,
  and an Anthropic 429 can also be a monthly spend cap.
- The kind doesn't change what PolyStella retries. Only the permanent
  statuses above stop the retries, so a 413 is `refused` but still
  retried.
- The data never holds the key, the request or the provider's text. The
  error's `message` can still quote the provider's answer.
- It is `undefined` for cancellation, output exhaustion and a reply that
  can't be used.

A custom translator gives the same data by setting `providerError` on
what it throws. A field with an unusable value, such as a `status` that
isn't a number from 100 to 599, is left out. Without the data, a
`PermanentProviderError` is `refused` and a `ProviderTimeoutError` is
`down`.

```ts
import type { ProviderErrorInfo } from "@cloudflare/polystella-core";

const providerError: ProviderErrorInfo = { kind: "busy", status: 429, retryAfterMs: 20_000 };
throw Object.assign(new Error("provider is busy"), { providerError });
```

## Fallback models

Core's translate calls (`translateBatch`, `translateSegments`,
`translateCatalogEntries`, `translateUiStringsForLocale`) take an
optional `fallbackTranslators` list: the models to try after
`translator`, in order. Together they form the fallback chain. Without
it, nothing on this page changes. With it, the chain shares the batch's
`maxRetries + 1` calls: each model with another after it gets its first
call and one retry, and only the work still unresolved moves on. With
`maxRetries: 4` and models A, B and C, a batch that keeps failing calls
A, A, B, B, then C. The Astro integration and EmDash don't pass a
chain yet.

```ts
import { translateSegments } from "@cloudflare/polystella-core";

const result = await translateSegments({
  translator: mainModel,
  fallbackTranslators: [secondModel, thirdModel],
  segments,
  glossary,
  sourceLocale: "en",
  targetLocale: "pt-PT",
  maxRetries: 4,
});
// Each outcome names the model whose reply was kept; usage is summed per model.
for (const [id, outcome] of result.outcomes ?? []) console.log(id, outcome.modelId, outcome.attempts);
```

A model moves on at once, skipping its retry, when the provider
confirms the model itself can't serve the request. `ModelUnavailableError`
says so. The built-in providers set it as the `cause` of the error they
throw, so a `PermanentProviderError` stays one and a call without a
chain still stops on it:

| Provider   | Confirmed by                                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers AI | Error code 5007 (no such model), 3042 (invalid model id), 5018 or 3041 (not allowed for the account), 5016 (terms not accepted), 5035 (needs a paid plan), 5028 (deprecated), 3040 (out of capacity) |
| Anthropic  | `not_found_error` (unknown model) or `overloaded_error`                                                                                                                                              |

A Workers AI binding error never confirms it, because its code is only
in the message text. A rate limit is retried with backoff while the
batch has calls left, as before; with a chain, it moves on after that
model's two calls. Any other
`PermanentProviderError`, such as bad credentials, and cancellation
stop the whole call even with a chain. A single segment that runs out
of output tokens on its own also moves to the next model.

A custom provider can confirm it the same way:

```ts
import { ModelUnavailableError, PermanentProviderError } from "@cloudflare/polystella-core";

if (response.status === 404) throw new PermanentProviderError("model not found", { cause: new ModelUnavailableError(modelId) });
if (response.status === 529) throw new ModelUnavailableError(modelId);
```

## Failure codes

Core's `translateSegments`, `translateCatalogEntries` and
`translateUiStringsForLocale` return one entry per segment or message in
`outcomes`. A failed one has `reasons`, text for a person, and `codes`,
fixed names a program can act on. One segment can have several codes,
each listed once.

| Code                     | What went wrong                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLACEHOLDER_MISMATCH`   | Catalog: `{{name}}`, `%{name}` or a numbered tag was lost, added, repeated or changed                                                             |
| `MARKUP_MISMATCH`        | Segments: inline markup was lost, repeated, reordered or emptied                                                                                  |
| `INVALID_MESSAGE`        | Catalog: the translation isn't a valid message, or its plural or select branches are wrong                                                        |
| `INVALID_SOURCE_MESSAGE` | Catalog: the source isn't a valid ICU message, so it was never sent. Fix the source                                                               |
| `GLOSSARY_MISMATCH`      | A preferred translation or do-not-translate term was missed                                                                                       |
| `UNTRANSLATED`           | A whole sentence came back in the source language. See [When a text should stay the same](/concepts/glossaries/#when-a-text-should-stay-the-same) |
| `BLOCKED_BY_VALIDATOR`   | Your `validator` returned a blocking finding; see `findings`                                                                                      |
| `INCOMPLETE_REPLY`       | The model's reply left out a translation or held an empty one, so the whole reply was dropped                                                     |
| `OUTPUT_TOO_LONG`        | The model ran out of output tokens                                                                                                                |
| `SEGMENT_TOO_LARGE`      | The prompt for this text alone is over the prompt ceiling, so it, or its resend with corrections, wasn't sent                                     |
| `DEADLINE_EXCEEDED`      | The call's [deadline](#deadline-for-a-whole-call) passed before this text was finished                                                            |
| `PROVIDER_ERROR`         | The provider call failed for any other reason                                                                                                     |

```ts
import { translateSegments, type TranslationFailureCode } from "@cloudflare/polystella-core";

const { outcomes } = await translateSegments({ ...options, partialResults: true });
const failed = new Map<string, TranslationFailureCode[]>();
for (const [id, outcome] of outcomes ?? []) if (outcome.status === "failed") failed.set(id, outcome.codes);
```

- Without `partialResults`, `translateSegments` throws instead, and a
  catalog fill throws when a provider call fails. Permanent errors and
  cancellation throw either way.
- `INCOMPLETE_REPLY`, `OUTPUT_TOO_LONG` and `PROVIDER_ERROR` are about a
  request, so every segment still waiting on it gets the code.
- `reasons` and `warnings` can quote the text and the glossary. Codes
  never do, so pass on only the codes to someone who may not read the
  glossary.
- A kept translation has no codes: glossary problems are in `warnings`
  and your validator's in `findings`.
- `maxPromptTokens` sets the prompt ceiling, 8,000 tokens by default. A
  catalog fill applies that default only with `partialResults`; without
  it, it has a ceiling only when you set one, and a message over it
  throws `PromptTooLargeError`. Catalog retries with corrections aren't
  measured.
- Later releases can add codes, so handle one you don't know.

## Deadline for a whole call

`translateSegments`, `translateCatalogEntries` and
`translateUiStringsForLocale` take a `deadline`: the time to stop, in
epoch milliseconds like `Date.now()`. Pass the same value to several
calls to give them one shared limit.

```ts
import { translateSegments } from "@cloudflare/polystella-core";

const deadline = Date.now() + 25_000;
const { translations, outcomes } = await translateSegments({ ...options, partialResults: true, deadline });
```

When it passes, no new provider call starts and running ones are
cancelled. You get every translation that was finished, and the rest
fails with `DEADLINE_EXCEEDED`.

- Without `partialResults`, the call throws if any work was left. The
  error's `name` is `"DeadlineExceededError"`.
- A provider that ignores its signal, such as the Workers AI binding,
  can't hold the call. Its request may keep running, and its cost is
  unknown: `usage` counts it in `unreportedCalls`.
- Replies that came in time are still checked. Your `validator` may
  start or finish after the deadline and gets only your `signal`, so
  give a slow one its own limit.
- A segment that failed a check and had no time for its resend has both
  codes. If its calls were already used up, it has only its own.
- When a provider error is waiting for its retry, the segment gets
  `DEADLINE_EXCEEDED` alone. `onBatchAttempt` reported the error.
- Cancelling through `signal` still throws, and so do permanent errors.

`timeoutMs` on a provider is different: it limits one request, which is
then retried.

## Stop and continue later

A background job can stop a translation between two provider calls and go
on later, also in another process. `translateSegments`,
`translateCatalogEntries` and `translateUiStringsForLocale` give you a
**checkpoint** before each call and after each answer, and wait until you
saved it. To stop, throw from `onCheckpoint`. To go on, pass the last
saved checkpoint as `continueFrom`, with the same input and options.

This example makes at most five calls each time it runs. `store` is your
own storage.

```ts
import { translateSegments } from "@cloudflare/polystella-core";

const pause = new Error("paused");
const saved = await store.load();
let answers = 0;

try {
  const { outcomes } = await translateSegments({
    ...options,
    partialResults: true,
    ...(saved === undefined ? {} : { continueFrom: saved }),
    onCheckpoint: async (checkpoint) => {
      if (checkpoint.unanswered !== undefined && answers === 5) {
        await store.save({ ...checkpoint, unanswered: undefined });
        throw pause;
      }
      await store.save(checkpoint);
      if (checkpoint.unanswered === undefined) answers += 1;
    },
  });
  await store.finish(outcomes);
} catch (error) {
  if (error !== pause) throw error;
}
```

What follows is the same as without the stop: accepted segments are never
sent again, rejected ones are resent with their corrections, and each
batch keeps its place in the fallback chain and its limit of
`maxRetries + 1` calls.

- **Stopping is immediate.** No other call starts and no retry delay is
  waited for. The translation throws what you threw, also with
  `partialResults`.
- **To stop before a call, save the checkpoint without `unanswered`.** A
  checkpoint given before a call names that call there. If you save it as
  it is and then stop, the call looks like one whose answer was lost.
- **Lost answers.** A saved checkpoint with `unanswered` means that the
  call was about to start and its answer was never saved: the process
  ended, or `deadline` or `signal` cut the call off. By default that call
  counts toward the limit, so with `maxRetries` at 0, its default, that
  batch fails when you go on. If a deadline ends your turns, raise
  `maxRetries` or pass `countLostAnswer: false` to make the call again
  without counting it; the outcomes and `usage` then leave the lost call
  out.
  Either way it stays in `calls`, with `lost` set to `"counted"` or
  `"not-counted"`, so you can see whether you made that exception before.
- **What must stay the same:** the input, the languages, the models and
  their order, `maxRetries`, the glossary, contexts and instructions, and
  the limits on batches and prompts. Keep the glossary's terms in the
  same order, because the prompt lists them that way. Set
  `partialResults` from the start too: it gives a catalog a default
  prompt limit, which can split a large one another way. `deadline`,
  `signal`, `logger`, retry delays, callbacks and `countLostAnswer` may
  change.
- **Your `validator` can't be compared**, because it is a function. If
  you change, add or leave it out, saved findings stay and the new one
  judges only the answers still to come. A validator that you add after
  the last answer of a run without one also judges that answer. Findings
  are in the checkpoint before the next call, and in one last checkpoint
  at the end. An answer is judged again only when the process ended
  before that save, or when it was judged after the `deadline` had
  passed.
- **A checkpoint that doesn't fit throws `CheckpointError`** before any
  provider call: a damaged one, one of an unknown version or of other
  input, or one that leads to other calls after an upgrade. You can still
  count its calls: `calls`, plus `unanswered` when it is set.
- **To get what is finished without another call**, pass a `deadline` that
  has already passed, with `partialResults`. You get every accepted
  translation, and the rest fails with `DEADLINE_EXCEEDED`. This also
  works after a permanent error, which continuing otherwise throws again.
- **Callbacks don't repeat.** `onBatchAttempt` and `onRetry` report only
  new calls. `outcomes` and `usage` cover all of them, each once.
- `translateSegments` needs `concurrency` at 1, its default.

A checkpoint is plain JSON. It holds translated text, rejected answers
included, and your validator's findings, so store it as carefully as the
translations. Core trusts what it says: whoever can change a stored
checkpoint can change the translation. It never holds a key, a prompt or
a provider's error text.
That is why, with checkpoints, a provider failure's `reasons` are in
Core's own words, such as "the provider call failed (busy, status 429)".
Its codes and `providerError` stay the same. Without `partialResults`, a
`PermanentProviderError` and an `OutputExhaustedError` are thrown as
such, and any other provider failure as a plain `Error`.

## AbortSignal

Independently of the permanent/retriable distinction, every
translator call respects an `AbortSignal`. Hitting Ctrl-C during a
build aborts in-flight provider calls cleanly. See ARCHITECTURE.md
`#abortsignal` for the threading model.
