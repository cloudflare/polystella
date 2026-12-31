---
title: Batching
description: How Core groups segments into model requests and how to tune batch size in Astro.
aiGenerated: true
---

[Core's `translateSegments`](/core/documents/) groups text into model
requests. Pass `inputTokenBudget` to Core or set `provider.batchInputTokenBudget`
in Astro. The configuration and cache examples below use Astro.
Astro defaults to `maxRetries: 2`; direct Core calls default to `0`.

## Why batch

Two reasons split is preferable to "one giant call":

1. **Output truncation.** Models have a per-call output token cap.
   A 50-page document with all segments in one call exceeds the
   cap; the model truncates and PolyStella has to throw away the
   partial output.
2. **Retry granularity.** If one segment fails (token-preservation
   mismatch, hallucinated id), the retry budget is per-batch.
   Splitting limits the blast radius.

## How batches are formed

Segments arrive from the adapter's `extractSegments` step in
document order. The pipeline:

1. Groups segments by structural boundary. For Markdown, the
   grouping is **heading-anchored** — a heading starts a new
   group, so a "natural section" of body text translates together
   even if the file is long.
2. Walks groups in order, packing them into batches under the
   `batchInputTokenBudget` ceiling.
3. Each batch carries its own **document-context block** — the
   source-language values of `markdown.contextKeys` (typically
   `title`, `excerpt`). This keeps wording consistent across
   batches even when the file is split.
4. Each Markdown body segment carries its **section headings**, so
   a section split across batches keeps them on every part (see
   [Section headings](#section-headings)).

The token count is approximated by `text.length / 4`; this is rough
but conservative enough that real-world batches don't exceed the
provider's cap.

## Tuning `batchInputTokenBudget`

Default: 4000.

- **Smaller** (e.g. 2000): more, smaller batches. Better retry
  granularity. Marginally higher per-build cost (more LLM calls).
  More LLM round-trips → slightly slower builds.
- **Larger** (e.g. 8000): fewer, larger batches. Less retry
  granularity (a token-mismatch error blows away a bigger chunk
  of work). Marginally cheaper builds.

The default 4000 is a deliberate compromise. Tune it if profiling
shows a specific bottleneck; the value isn't sacred.

## Glossary terms and the prompt ceiling

Each batch's prompt carries only the glossary terms its segments or
document context use, and an entry only some of its segments use is
marked as applying to those segments alone (see
[Which entries each message gets](/concepts/glossaries/#which-entries-each-message-gets)). Matching needs the term's exact
capitalisation and needs it to start and end at a word boundary, so
`Access` matches "Cloudflare Access" but not "Accessibility" or "access",
and `API` doesn't match "rapid". Entries with `ignoreCase: true` match any
capitalisation. Notes and style rules without `when` are always sent; a
rule with `when` is sent only when its condition matches a segment or the
document context (see
[Glossaries](/concepts/glossaries/#conditional-style-rules)). Entries with
`inflections: true` also match their other forms (`policy` matches
"policies" on an English source); see
[Inflections](/concepts/glossaries/#inflections) for the built-in English
rule and `glossary.inflectionRules` for other words and languages. Set
`glossary.matchInflections: true` to let any letters follow every term
(`Access` then matches "Accessibility"), mainly for non-English sources.

After a batch comes back, each segment is
[checked](/concepts/glossaries/#checking-the-translation) for the
preferred translations and do-not-translate terms its source uses. A miss
on an entry that isn't warn-only (by default, one without `inflections`)
is sent back alone with what was wrong, in the same resend as any markup
problems, and fails the file if it still misses; a warn-only miss, or one
the check can't be sure of (a loose `matchInflections` match, or an
inflected entry for a target language without inflection rules), is kept
and logged. The other segments of the batch are kept. Resends count
toward the batch's `maxRetries + 1` calls, so Astro's default `maxRetries: 2`
allows up to two rounds of corrections and `maxRetries: 0` allows none.
They happen only on cache misses.

`provider.maxPromptTokens` (default `8000`) caps a whole prompt: the
instructions, matched terms, style rules, notes, document context, caller
instructions, section headings and segments. A batch over it is split
until it fits, and each part is measured with its own instructions. A
single segment that is still over it fails with "prompt for segment … is about N tokens, over
maxPromptTokens"; shorten the style rules, the notes or the other
texts the error names, or raise the ceiling.
Callers of Core that pass `partialResults: true` get that segment back as
a failed outcome with the code `SEGMENT_TOO_LARGE`, and every other
segment, the rest of its section included, is still translated.

None of these settings changes the cache key.

## Send the batches yourself

A background job can call Core's `translateSegments` once for each batch,
so that it can [stop and go on](/providers/permanent-errors/#stop-and-continue-later)
with a small checkpoint. Core chooses the glossary for a whole section, and
a batch can hold the end of one section and the start of the next. Pass
those sections whole as `glossaryContext`, and each batch gets the prompt it
would have in one call for the whole document with its sections as `groups`:

```ts
import { translateSegments } from "@cloudflare/polystella-core";

const ids = new Set(batch.map(({ id }) => id));
const { translations } = await translateSegments({
  ...options,
  segments: batch,
  glossaryContext: sections.filter((section) => section.some(({ id }) => ids.has(id))),
});
```

Without it, the glossary is chosen from the segments you send. Every
segment must be in one of the sections. The option is part of a
checkpoint's input, so pass the same sections to go on.

## When the model runs out of output tokens

A reply that stops at the provider's output token limit (`maxTokens`)
is incomplete, so PolyStella drops it. Sending the same request again
would stop at the same place, so it sends each half of the batch
instead, in order, and halves again if needed. Each batch may make
`maxRetries + 1` calls in total: the first call, retries, these
smaller requests and resends with corrections all count, and the count
never restarts for a half.
Each half gets only the instructions its own text needs.
For example, with `maxRetries: 2`, a batch of four
segments that runs out can still succeed as two requests of two.

The translation fails when there are no calls left for both halves,
or when one segment runs out on its own: "model ran out of output
tokens on segment … alone". Raise `maxTokens` or `maxRetries`, lower
`batchInputTokenBudget`, or use a model without long reasoning.

Callers of Core can also pass a fallback chain (`fallbackTranslators`).
Its models share the same `maxRetries + 1` calls per batch, never more,
and take only the work still unresolved, a half that is still missing
included. See [Fallback models](/providers/permanent-errors/#fallback-models).

## Cache implications

Batching is invisible to the cache. The cache key is over the whole
source file. A file translated in three batches produces the same
R2 entry as a file translated in one batch — the batch boundaries
are a runtime concern, not a content-addressing one.

This also means **changing `batchInputTokenBudget` doesn't
invalidate the cache**. The next build re-batches but every cache
key matches.

## Document context

The per-batch context block is built from
`markdown.contextKeys[<glob>]`'s values:

```js
markdown: {
  keys: { "publications/**": ["title", "abstract"] },
  contextKeys: { "publications/**": ["title", "abstract"] },
}
```

With this config, every batch translating a `publications/*` file
gets a system-prompt block like:

```text
DOCUMENT CONTEXT (for guidance only; do not translate this block):
Title: Quantum advantage in shallow circuits
Abstract: We demonstrate a separation between...
```

`contextKeys` is **NOT** in the cache hash. Adding or removing a
`contextKeys` entry doesn't invalidate existing translations; they
keep using their original (or no) context until natural body-edit
turnover re-translates them. The trade-off is intentional —
context tuning shouldn't cost a full retranslation.

Callers of Core set the block themselves with `documentContext`, on
`translateSegments` and on the catalog calls (`translateCatalogEntries`,
`translateUiStringsForLocale`). It also decides which glossary entries
and conditional style rules apply.

## Section headings

Markdown body segments are sent with the headings of the section they
belong to, broadest first, as plain text (link URLs are left out). Each
batch lists each section once, after the document context:

```text
SECTION HEADINGS (JSON list; each entry gives the headings of the section its segments belong to, broadest first; use them only to choose the right meaning, never translate them or include them in your output):
[
  {"headings":["Install","Linux > Debian"],"segments":["body:3","body:4"]}
]
```

The block is left out when no segment in the batch is under a heading,
for example in JSON, YAML or TOML files, whose segment ids already show
each field's key path. An explicit segment context hint wins over the
headings when they disagree. Headings are not in the cache key, and a
glossary term that appears only in a heading doesn't pull its preferred
translation into the prompt.

## Caller instructions

Callers of Core can direct the tone and wording of one call with
`callerInstructions`, for segments and catalogs alike:

```ts
import { translateCatalogEntries } from "@cloudflare/polystella-core/catalog/translate";

const { translations } = await translateCatalogEntries({
  ...options,
  documentContext: "Labels on a bookshop checkout page.",
  callerInstructions: "Address the reader informally.",
});
```

Every request of that call carries them, retries and fallback models
included. When they conflict with something else in the prompt:

| They win over              | They never win over                               |
| -------------------------- | ------------------------------------------------- |
| The project context        | The output format                                 |
| The glossary's style rules | Markup, placeholder and plural rules              |
| The glossary's notes       | Preferred translations and do-not-translate terms |
|                            | Corrections of a failed answer                    |

The checks on each translation stay the same whatever the instructions
say: if they ask the model to drop a catalog message's placeholder or a
segment's inline markup and it does, that text still fails. Core doesn't
check tokens such as `{{name}}` in plain segment text, with or without
instructions, so pass a `validator` if your segments have them.

The instructions are sent as one quoted line, so their text can't pass
for another part of the prompt, and they never bring in glossary entries.

Neither text is in a cache key, so add both to your own key if you store
results. The Astro integration, the EmDash plugin and the CLIs have no
setting for caller instructions.

## Instructions per request

Each request gets only the instructions its own text needs: the rule
for inline-markup placeholders only when it has some, correction notes
only when it resends a failed segment, and for UI strings the
placeholder and plural rules only when its messages use them. Your
glossary's notes and style rules without `when`, the project context,
the document context, the caller instructions and the output format are
always sent.

See [context and instructions](/concepts/guidance/) and the
[batching implementation notes](https://github.com/cloudflare/polystella/blob/main/ARCHITECTURE.md#translation-batching).
