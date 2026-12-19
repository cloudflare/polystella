# @cloudflare/polystella-core

## 0.10.0

### Minor Changes

- [#180](https://github.com/cloudflare/polystella/pull/180) [`21db81b`](https://github.com/cloudflare/polystella/commit/21db81b5305ad720d15ef385f096512366f5426b) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - `translate-ui` reads context files: hints that tell the model what a catalog message means, for example `{ "editor": { "post": "Button: publish the draft now" } }`.

  - The hints come from `catalog.contextFile` in `polystella.config.mjs` (relative to the project root; it must exist) or else from `<defaultLocale>.context.json` beside the source catalog, when present. The two are never merged. Keys are nested or dotted, like the catalog, and only keys that need a hint are listed.
  - A missing configured file, invalid JSON or a non-string value stops `translate-ui` with exit 1 before it changes any file or calls the model, naming the file and the key. Hints for keys with no source message are warned about.
  - Editing a hint keeps every filled translation. Clear a target value and rerun `translate-ui` to translate it again with the new hint.
  - A context file is never a locale. `catalogAstro()` now bundles only the declared `<locale>.json` files instead of every JSON file in the catalog directory, and the default `i18nLoader()` pattern (`DEFAULT_CATALOG_PATTERN`) is now `**/!(*.context).json`, so `*.context.json` files are not loaded as entries.
  - `polystella()` and `polystellaEmdash()` accept `catalog.contextFile` and ignore it, so a shared `catalog` block still validates.

- [#127](https://github.com/cloudflare/polystella/pull/127) [`de7a9f7`](https://github.com/cloudflare/polystella/commit/de7a9f76e093b69bbadad35ddf4fe151fa1fce08) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Add a `glossary.bundle: { url, headers }` source that fetches one JSON document with every locale's glossary in a single HTTPS request, such as a Constellation release bundle authenticated with Cloudflare Access service-token headers. Each locale under `locales` is validated and hashed like a YAML glossary file, so a change to one locale re-translates only that locale. The optional `site` and `release` fields appear in one log line, and a configured locale missing from the bundle logs a warning and translates without a glossary. It works in Astro builds, `translate-ui`, and EmDash's `loadGlossaryDefaults`. Core now exports `GlossaryBundle`, `parseGlossaryBundle`, and `validateGlossary` from its portable root, so bundle producers can share the schema without Node.js. Bundle entries use the same fields as YAML glossaries (`ignoreCase`, `inflections`, lists of wordings); inflection rules and `matchInflections` stay in the site config.

- [#176](https://github.com/cloudflare/polystella/pull/176) [`52f2c39`](https://github.com/cloudflare/polystella/commit/52f2c392e58a121c7a5a9ee65fb1faf7a3742497) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Glossary terms now match their exact capitalisation, and a preferred translation can list several approved wordings.

  - Matching is case-sensitive by default: `Edge` no longer matches "edge", and `API` no longer matches "api". Add `ignoreCase: true` to an entry to match any capitalisation, for example `{ term: "Workers", ignoreCase: true }`. This changes which entries a batch's prompt carries; check glossaries whose terms are written in a different case from the source text.
  - The prompt asks the model to use each preferred rendering exactly as written and to keep each do-not-translate term exactly as written in the source text, including capitalisation. Renderings without flags are not inflected; add `inflections: true` to let the model inflect one (plural, grammatical case, gender), and `ignoreCase: true` to let it adapt the capitalisation to the sentence.
  - A preferred translation's `translation` can be a non-empty list of equally approved wordings, for example `Enabled: { translation: [ativado, ativada] }`; the model picks the one that fits. A single string still works, an empty list is rejected, repeats are dropped and a list of one is the same as the string.
  - Cache: glossaries made only of plain strings keep their hash, so cached translations stay valid and pick up the new matching when their source or glossary changes. Entries with a flag or a list of wordings hash differently from the plain string; the hash ignores key order and drops flags set to their default.

- [#181](https://github.com/cloudflare/polystella/pull/181) [`7072fc3`](https://github.com/cloudflare/polystella/commit/7072fc38425ca2a2d47563bd589a5e77e3df3df9) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Translations are now checked for the glossary's preferred translations and do-not-translate terms. This ships in the same release as the `ignoreCase` and `inflections` flags.

  **Upgrade note (breaking):** after upgrading, a plain preferred translation or do-not-translate term that the translation still misses after one resend fails that file's translation (`polystella translate` exits with code 2), fails the EmDash entry's translation, or leaves the catalog key empty (`translate-ui` exits with code 2). There are two fixes per entry:

  - `inflections: true`: a miss only warns by default, and word forms count when the target language has inflection rules.
  - `warnOnly: true`: a miss only warns, and the entry still matches only as written.

  Languages that change a word's ending need this most. In German, a plain `edge: Rand` rejects "am Ende des Randes", because "Randes" isn't "Rand". Use `edge: { translation: Rand, inflections: true }`, and add `inflectionRules: { de: { suffixes: [["", "es"]] } }` so that "Randes" counts.

  - Each segment's translation must contain one of the approved wordings for every preferred translation its source uses (with `inflections: true`, a form from the target language's inflection rules also counts), and every do-not-translate term in the spelling the source used.
  - A new `warnOnly` entry flag decides what happens on a miss. `false` sends the segment back to the model once, together with any markup corrections, and fails that file's translation like any other translation error (or leaves the catalog key unfilled) if it still misses. `true` keeps the translation and logs a warning. It defaults to the entry's `inflections`, so plain entries are sent back and inflected ones warn. A miss also only warns when the target language has no inflection rules for an inflected entry, or when the term was found only through `matchInflections`.
  - Japanese, Chinese, Thai, Khmer, Lao, Burmese, Arabic and Hebrew translations are searched as plain text, Korean ones need the term to start a word, and other languages need a whole word.
  - Warnings reach the Astro build log, the `translate-ui` output and the EmDash server log and debug trace. `translateSegments` results gain an optional `warnings` map by segment id, and `translateCatalogEntries` and `translateUiStringsForLocale` results gain one by key.
  - Checks run only when the model translates; pages already in the cache aren't rechecked. A glossary that doesn't set `warnOnly`, or sets it to its default, keeps its hash.

- [#187](https://github.com/cloudflare/polystella/pull/187) [`8e05490`](https://github.com/cloudflare/polystella/commit/8e0549096e4f9c6be07f2bf2b85917c17e198b72) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Glossary guidance is now chosen for each message or group, not once per request, so a rule for one label is no longer given to the label next to it.

  - Each message or group (such as a Markdown heading and its paragraphs, or one catalog key) gets the entries its own text or the document context uses. A segment's `context` hint and section headings never count. When one request carries several, the prompt lists each entry once and marks the ones only some of them use with their segment ids (`[only: "save"]`, or `[except: "close"]` when most use it). Style rules without `when` and notes still apply to every message.
  - A group split across several requests keeps its entries in each one.
  - A style rule's `when: { pattern }` is now tested against each segment and the document context on their own, so `^` and `$` match the start and end of one segment rather than of the whole request.
  - New `selectApplicableGlossary(glossary, segments, options)` returns the `ApplicableGlossary` for one message or group. It depends only on that text, the document context and the entries they use, so message order, entries that don't match and the glossary's `version` never change it.
  - `buildPrompt` is unchanged: it still applies its whole glossary to every segment. The cache key is unchanged.

- [#128](https://github.com/cloudflare/polystella/pull/128) [`0c2248a`](https://github.com/cloudflare/polystella/commit/0c2248abd66583b824a7308e07992bd13e22fe33) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Glossary entries can now match their other forms, so "data centers" picks up a `data center` preferred translation tagged `inflections: true`.

  - Both object forms accept `inflections: true`, for example `{ term: "Tunnel", inflections: true }` or `policy: { translation: "politique", inflections: true }`. It is off by default for both lists, so entries match only as written unless tagged. `inflections: false` is the same as leaving it out and keeps the glossary hash.
  - English has built-in suffix rules: `s` or `es` added, or a final `y` swapped for `ies`, on terms ending in a letter.
  - `glossary.inflectionRules` (Astro and the catalog CLI) and `glossaryInflectionRules` (EmDash) set rules by source language. `suffixes` are `[ending, replacement]` pairs applied to the term's end; `words` are groups of forms of one word, matched as whole words at the term's last word, so `[["man", "men"]]` never turns `human` into "humen". For example `{ es: { suffixes: [["", "s"], ["z", "ces"]] }, en: { words: [["child", "children"]] }, pl: { words: [["nowy", "nowa", "nowe"]] } }`. Each array a language sets replaces its built-in one; `en: { suffixes: [] }` turns the English suffixes off. Other languages match exactly.
  - The prompt tells the model to inflect the rendering of preferred translations tagged `inflections: true` to fit the sentence.
  - `matchInflections` / `glossaryMatchInflections` are unchanged: they let any letters follow every term, whatever its `inflections` flag, and are documented as loose matching for inflected non-English sources.
  - Core exports `DEFAULT_GLOSSARY_INFLECTION_RULES`, `GlossaryInflectionRules` and `glossaryInflectionRulesProblem`; `GlossaryMatchOptions` gains `sourceLocale` and `inflectionRules`, and `TranslateBatchOptions` gains `inflectionRules`.

- [#126](https://github.com/cloudflare/polystella/pull/126) [`f751876`](https://github.com/cloudflare/polystella/commit/f751876c18a51a6df9abaa8438ee0ff0470c8738) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Glossaries can now send style rules only when a batch needs them, and entries can use an object form with per-entry flags.

  - Style rules accept `when: { terms: [...] }` (whole words in any capitalisation, the same word boundaries as glossary terms) or `when: { pattern: "<regex>" }` (a JS regex tested against the batch text). Invalid patterns fail when the glossary loads. Rules without `when` are always sent, as before.
  - `doNotTranslate` entries accept `{ term, ...flags }` and `preferredTranslations` values accept `{ translation, ...flags }`, with the `ignoreCase` and `inflections` flags. An object without flags is the same as the plain string.
  - `GlossaryStats` adds `totalRules` and `sentRules`; the EmDash debug view shows how many style rules each batch sent, and the code-defined glossary page shows entry flags and rule conditions.
  - `Glossary["doNotTranslate"]` and `Glossary["preferredTranslations"]` now allow object entries. Use `doNotTranslateTerm` and `preferredTranslationTexts` to read their text, and `entryFlag(entry, "ignoreCase")` to read a flag (`GLOSSARY_ENTRY_FLAGS` lists them).
  - Glossaries that use none of these fields keep their exact hash.

- [#185](https://github.com/cloudflare/polystella/pull/185) [`e5ebec2`](https://github.com/cloudflare/polystella/commit/e5ebec289b5829fed3f241b3265f0d2e35f87112) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - JSON documents can now be translated field by field, with two additions to the key-path syntax that every structured adapter shares.

  - `**` as the last segment selects every string value at every depth, through objects and arrays: `"**"` for the whole document, `"sections.**"` for one branch. Keys, numbers, booleans and null are never sent, and fields under `__proto__`, `prototype` or `constructor` are skipped. On a document that is one string, `**` selects it under the root path `.` (JSON and YAML).
  - A quoted key, `["shipping.note"]`, selects a key that contains a dot; unquoted, `shipping.note` still reads `note` inside `shipping`. The quote is a JSON string, so it can hold any key except the reserved names `__proto__`, `prototype` and `constructor`.
  - `*` and `[*]` keep their one-level meaning and produce the same concrete paths as before, so cache keys don't change. Before this release `**` was read as a key named `**`, and `.` was an invalid path. **Breaking:** a rule that reached a key literally named `**` through `*`, such as `*.x`, now fails with `"**" must be the last segment`; quote that key instead (`["**"].x`).
  - `jsonAdapter.extractSegments` rejects a JSON document with no field selection, before any model call. Catalogs need none. The Astro integration still skips a `.json` file that no `json.keys` rule selects.
  - `InlineMarkupError` now carries `translations`: every segment that passed its checks. A JSON caller can apply them and keep the failed field's source text; the failed fields are listed in `corrections` by segment id, which for JSON is the field's key path. A field that still misses a strict glossary entry after the resend is handled the same way: the error is then named `GlossaryMismatchError`, which extends `InlineMarkupError`, and `corrections` list every field still failing, of either kind. With a `validator`, resent segments it has not rechecked are left out of `translations` too. The field is temporary: a later release replaces it with per-message results on the normal result, so don't build long-term code on it.

- [#179](https://github.com/cloudflare/polystella/pull/179) [`082c82b`](https://github.com/cloudflare/polystella/commit/082c82bb5934fe8d1007e8d7a2485a2cf9c4fcfb) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Recover when a model runs out of output tokens. Instead of resending the same request and failing again, PolyStella now sends smaller requests.

  - Core exports `OutputExhaustedError` and `isOutputExhaustedError`. The Workers AI (HTTP and binding) and Anthropic translators throw it when the provider's own stop field says the reply hit the output token limit (`finish_reason: "length"`, `stop_reason: "max_tokens"`), after reporting usage. The message is unchanged.
  - `translateBatch` never resends a cut-off request. It sends each half of the batch instead, in order, and halves again if needed. A batch may make `maxRetries + 1` provider calls in total: the first call, retries and these smaller requests share that budget, and it never restarts for a half. With the default `maxRetries: 2` in Astro and the catalog CLI, four segments that run out together can succeed as two requests of two.
  - One segment that runs out on its own stops at once with "model ran out of output tokens on segment … alone", and `error.segmentId` names it; catalog fill names the catalog key. A spent budget stops with the original error.
  - Catalog fill (the `translate-ui` CLI and the EmDash catalog page) counts its corrective retries and its smaller requests on the same per-batch budget. Each smaller request carries only its own corrections, and a retry after a failed smaller request resends only the messages still missing.
  - `onRetry` also fires before smaller requests are sent, and attempt numbers count every call of the batch. `batchCount` still counts planned batches, not the extra requests.
  - EmDash recognises output exhaustion by its error type rather than its message, for the `truncated` provider-call event and the message shown to editors. EmDash content translation sets no retries, so it still stops after the first cut-off reply.
  - No cache key or prompt change.

- [#184](https://github.com/cloudflare/polystella/pull/184) [`8a63f31`](https://github.com/cloudflare/polystella/commit/8a63f319e507a9d88c792dfec6095f40169e5660) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Each model request now explains only what its own text contains, and Markdown text is sent with the headings of its section.

  - Instructions are chosen per request, after batching, prompt-ceiling splits and retries: the inline-markup placeholder rule only when the request has placeholders, correction notes (markup problems or blocking validator findings) only on a resend and only for its own segments, and for catalog messages the `{{token}}` rule only when its messages have placeholders (`%{name}` and numbered tags included), the apostrophe rule only for brace placeholders and the ICU rule only when they branch. A catalog retry recomputes these from the messages it resends. `withMessageRules` no longer adds the `{{token}}` rule for sources without placeholders. The project context, `promptInstruction`, glossary notes, style rules without `when` and the output format are always sent.
  - `Segment` gains an optional `headingPath`: the headings of the section the text belongs to, broadest first; a heading inside a blockquote, list item or JSX block applies only within it. The Markdown adapter and `splitMarkdownText` set it on body segments, so it also appears in their output and in `onBatchAttempt` event segments: code that deep-compares those segments needs updating. Astro Markdown pages and EmDash Markdown fields send the headings through this Core change. A `SECTION HEADINGS` block lists each path once with its segment ids, between the document context and the segment context, and is left out when no segment has one. Paths stay with their segments through masking, batching, splits and retries, count toward the batch budget and `maxPromptTokens`, are never translated or returned, and never pull in a preferred translation on their own. When a request has both, one line tells the model a segment context hint wins over the headings.
  - The prompt ceiling now measures each split part from the exact prompt it sends.
  - The cache key and the response marker format are unchanged. Prompts are not part of the cache key, so cached pages keep their current translations until a cache-key input changes.

- [#177](https://github.com/cloudflare/polystella/pull/177) [`7767c5a`](https://github.com/cloudflare/polystella/commit/7767c5a68a6a5b4f8bb93d5ec31b05442cff3d41) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Segments and catalog messages can now carry a short context hint, so the model can tell apart two identical labels that mean different things.

  - `Segment` gains an optional `context`. The hints of a request's segments go in the system prompt as one JSON object keyed by segment id, under a `SEGMENT CONTEXT` heading. A hint stays with its segment through inline-markup masking, batching, prompt-ceiling splits and retries, and counts toward the batch budget and `maxPromptTokens`. Hints are never translated or returned, and glossary selection ignores them, so a hint alone never pulls in a preferred translation or do-not-translate term.
  - `translateCatalogEntries` and `translateUiStringsForLocale` take `messageContext`: hints keyed by catalog key (the dotted key `flattenCatalog` gives a nested file), for example `{ "editor.toolbar.save": "Saves the draft document", "billing.card.save": "Stores the payment card for later" }`. Keys with no message in the call are ignored.
  - Prompts without hints are byte-for-byte unchanged. Prompts are not part of the cache key, so cached pages keep their current translations until a cache-key input changes.

- [#178](https://github.com/cloudflare/polystella/pull/178) [`20274d8`](https://github.com/cloudflare/polystella/commit/20274d8a5d4a805a86cd7e2df2695e3bf6366767) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Catalog translation checks now catch more broken placeholders. A placeholder must appear as many times as in the source (in any order), and `%{name}` and numbered tags such as `<0>…</0>` and `<1/>` must be kept, with tags paired and nested as in the source. Extra plural branches the target language needs still pass, and prose such as `100%`, `{braces}` or `a < b` is still plain text. `translate-ui` retries only the failing strings with what was wrong, `check-ui` reports existing translations that break these rules, the Astro build warns about them, and EmDash rejects catalog overrides that break them.

- [#182](https://github.com/cloudflare/polystella/pull/182) [`6cc51dc`](https://github.com/cloudflare/polystella/commit/6cc51dc6b8f2e475749a7d44e31b42e4b87cb18b) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Add host-supplied translation validators. `translateSegments`, `translateCatalogEntries` and `translateUiStringsForLocale` take an optional `validator` (`TranslationValidator`): your own check, such as a banned-word list or a length limit for buttons. It runs after PolyStella's own checks pass, on a whole response at a time rather than per segment, and returns `TranslationFinding`s tied to a segment id or catalog key. Advisory findings keep the text and come back in the result's new `findings` field. Blocking findings fail that segment and send it back with the finding as the correction: `translateSegments` resends it once and fails the call if it is still blocked; the catalog fill retries it up to `maxRetries` (none by default) and then leaves it untranslated and listed in `tokenFailures`. Without a validator nothing changes. Cached translations are not checked again, because validators are not part of the cache key.

- [#183](https://github.com/cloudflare/polystella/pull/183) [`0da427e`](https://github.com/cloudflare/polystella/commit/0da427eaf9861cf46ee10d577d8e65609644ab87) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Send each Workers AI model the request its schema documents, and read whichever reply shape comes back, over HTTP and the binding.

  - DeepSeek (`@cf/deepseek-ai/deepseek-v*`) gets `max_completion_tokens` instead of the deprecated `max_tokens`, and `reasoning_effort: "none"` unless `params` or the EmDash admin's thinking choice set an effort or turn thinking on.
  - Every other model, GPT OSS, GLM and Llama included, keeps the same `messages` and `max_tokens` request as before, byte for byte.
  - Replies are read by their shape: a chat completion, `{ response }`, or Responses-style `output` items, where the `message` item is found wherever it sits, reasoning items are skipped, and usage is reported.
  - A Responses-style reply stopped at the limit (`incomplete_details.reason: "max_output_tokens"`) throws `OutputExhaustedError`, so it is split into smaller requests like any cut-off reply.
  - A binding that returns a stream, or any other result that isn't JSON, now fails with a clear error instead of becoming the text `{}`.
  - `params` can no longer set `response_format` or `guided_json`. PolyStella's prompt asks for marker lines, so a JSON schema would only break replies.
  - `WorkersAIInput.max_tokens` is now optional, because DeepSeek requests carry `max_completion_tokens` instead.
  - EmDash's debug trace and the code-default thinking shown in Translation settings now show DeepSeek's default as sent.

- [#186](https://github.com/cloudflare/polystella/pull/186) [`59a0952`](https://github.com/cloudflare/polystella/commit/59a09527f45abb7534a1f39813f2469751a9f51a) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Stream DeepSeek and GLM replies from Workers AI and collect them, with deadlines, over HTTP and the binding. Callers still get one complete reply with its usage.

  - DeepSeek (`@cf/deepseek-ai/deepseek-v*`) and GLM (`@cf/zai-org/glm-*`) requests now ask for a stream (`stream: true`, `stream_options: { include_usage: true }`) by default. Every other model gets the same single-reply request as before.
  - Usage is read until `[DONE]`; when it comes in several frames, each count keeps its largest value. A reply without usage is still used.
  - A stream that ends or loses its connection before the model's finish reason is never accepted; the request fails and is retried. A stream that stops at the output token limit throws `OutputExhaustedError`, so the batch is split into smaller requests.
  - New Workers AI translator options: `stream` (set `false` for the single-reply request), `firstTokenTimeoutMs` (default 60 s) and `idleTimeoutMs` (default 30 s). `timeoutMs` is the total deadline, 10 minutes by default for a streamed reply. A deadline that passes before the model finishes cancels the request and throws the retriable `ProviderTimeoutError`; once the reply has finished, a deadline only ends the short wait for usage. Cancellation stops the stream at once.
  - EmDash's `provider` option accepts `stream`, `firstTokenTimeoutMs` and `idleTimeoutMs`. Astro builds and the CLI use the defaults.

### Patch Changes

- [#153](https://github.com/cloudflare/polystella/pull/153) [`ed3d316`](https://github.com/cloudflare/polystella/commit/ed3d31692fed902a68848254632caeaeb58cc986) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Define the catalog command names, help and dispatch once in Core, so the Astro and EmDash CLIs list and route the same commands. Core loads each catalog handler only when it runs. The Astro top-level help embeds Core's catalog help block.

- [#161](https://github.com/cloudflare/polystella/pull/161) [`220cda6`](https://github.com/cloudflare/polystella/commit/220cda6c2b91e581889a27a1785ec4b4ff371073) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - `check-ui` and `sync-ui` no longer load the remote glossary client at startup, and the provider subpaths no longer load the root entry. Public exports and command output are unchanged.

## 0.9.1

### Patch Changes

- [#113](https://github.com/cloudflare/polystella/pull/113) [`f63d69b`](https://github.com/cloudflare/polystella/commit/f63d69bc455298ab9d70f50644209eaaec724142) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `intl-messageformat` to 12.2.1, which only picks up a patch release of its own `@formatjs/fast-memoize` dependency. Catalog message parsing and validation are unchanged.

- [#83](https://github.com/cloudflare/polystella/pull/83) [`859e9d6`](https://github.com/cloudflare/polystella/commit/859e9d61bbfa31ad30c1ffcdac568c2251831582) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `p-retry` to 9. Once a translation's `AbortSignal` is aborted, the batch now fails with the abort reason without reporting one more retry, so cancelled runs no longer log a retry that never happens. Retry counts, backoff, and permanent-error handling are unchanged.

- [#87](https://github.com/cloudflare/polystella/pull/87) [`3b83328`](https://github.com/cloudflare/polystella/commit/3b833284f30f46d77afea68d2485bf4a539e42dd) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update `s3mini` to 1.0.3 for R2 cache and glossary access. Reads, writes, listing, and deletes behave as before, and R2 failures now surface as `S3ServiceError` instead of a minified class name. `s3mini` 1 is ESM-only and, under Bun 1.4+, serves some reads through `Bun.S3Client` unless a custom `fetch` is passed.

## 0.9.0

### Minor Changes

- [#96](https://github.com/cloudflare/polystella/pull/96) [`67e5f24`](https://github.com/cloudflare/polystella/commit/67e5f243f9333e01163caf141269fd0c2e965a86) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Add `loadGlossariesWithSources`, which returns each glossary with the YAML text it was read from. `loadGlossaries` is unchanged.

- [#97](https://github.com/cloudflare/polystella/pull/97) [`31b55ee`](https://github.com/cloudflare/polystella/commit/31b55ee2219d926083adefcb9c5f8e1192b5665d) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Add cost estimates for AI calls: tokens × list price. New exports: `ModelPrice`, `TokenUsage`, `estimateCostUsd`, `createModelPriceLookup`, `summarizeUsage`, `formatUsageSummary`, and helpers for summing token usage. `@cloudflare/polystella-core/providers/workers-ai` adds `fetchWorkersAIModels`, `workersAIModelPrice`, and `workersAIPriceLookup`, which read list prices from the Workers AI model catalog. The Anthropic provider now reports token counts and stop reasons through `onResponse`, and Workers AI replies report cached input tokens as `cachedInputTokens`. `polystella translate-ui` logs calls, tokens, and an estimated cost at the end of a run, and accepts `provider.prices`.

## 0.8.0

### Minor Changes

- [#89](https://github.com/cloudflare/polystella/pull/89) [`aa0d4f6`](https://github.com/cloudflare/polystella/commit/aa0d4f66d0048dae53feda3e6e0e70608cd7f1cf) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - The EmDash admin now has a PolyStella sidebar group with Settings (Translation settings, Collections and Sandbox tabs, chosen with `?tab=`), Catalog and Batch translation pages; the old `/` address opens Settings. Code-defined instructions and glossaries open read-only in a new window, and every link that opens a new window shows an icon. Collections show as two columns with a link to each content type, catalog keys drop their group prefix, and the editor panel's SEO note is collapsed.

  Batch run pages label locales with `localeTags`, counts read "1 entry" and "1 batch", debug traces show the extra Workers AI input each request sends (such as thinking settings), and Collections warns when a ticked repeater subfield looks like a link or ID. Core exports `workersAIRequestParams`.

## 0.7.0

### Minor Changes

- [#70](https://github.com/cloudflare/polystella/pull/70) [`af5bf77`](https://github.com/cloudflare/polystella/commit/af5bf77417169c3f21e8abb0fa324b685af6bb4e) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - `translateSegments` accepts an opt-in `concurrency` (default 1) that sends several batches at once; the first failure aborts the batches still in flight. EmDash content translation now sends up to 3 batches of an entry at once, so long entries translate faster. The Astro build keeps one batch at a time per file, since it already translates several files in parallel.

  A reply cut off at the output token limit (`finish_reason: "length"` from Workers AI, `stop_reason: "max_tokens"` from Anthropic) now fails with "model ran out of output tokens", naming the model and limit, instead of an "unexpected response shape" or missing-segment error. EmDash shows this message to editors.

- [#77](https://github.com/cloudflare/polystella/pull/77) [`e73169a`](https://github.com/cloudflare/polystella/commit/e73169a96f9e155b2365dc3af078ee355cb3f4a5) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - UI-string catalogs can skip entries that are not messages. List regex strings in `catalog.ignoreKeys` in `polystella.config.mjs`, for example `catalog: { ignoreKeys: ["\\$schema"] }` for the `$schema` key in inlang / Paraglide message files. Each pattern must match the whole dotted key, and a matched group skips its whole subtree.

  `sync-ui`, `check-ui`, `translate-ui`, the build's drift check and `catalogAstro()` skip ignored entries: they are never synced, checked or sent to the model, and they may hold any value, such as an inlang variant-message array. Ignored entries already in a locale file are kept as they are. A top-level `$schema` from the default-locale file is copied into locale files that lack it. An invalid pattern fails at config load.

  The option is read only from `polystella.config.mjs`. `polystella()` accepts a `catalog` key so a shared config object still validates, and warns when an inline value differs from the file. `sync-ui` and `translate-ui --sync-only` now load `polystella.config.mjs` when it exists. A catalog array value that is not ignored still fails, and the error now suggests `catalog.ignoreKeys`. The catalog commands now report an unreadable catalog file (invalid JSON, an array value) with exit code 1 instead of crashing, and `polystella.config.mjs` falls back to Astro's Vite loader when Node cannot import it, the same way `astro.config.mjs` does.

- [#77](https://github.com/cloudflare/polystella/pull/77) [`9640535`](https://github.com/cloudflare/polystella/commit/9640535b064a7cb0e986a0cc8f3902bf675d7c88) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - UI-string catalogs can use standard ICU MessageFormat. Set `catalog: { messageSyntax: "icu" }` in `polystella.config.mjs` to write placeholders as `{name}` and plurals as `{count, plural, one {# item} other {# items}}` instead of the default `{{name}}` syntax. This fits catalogs from inlang's ICU MessageFormat plugin.

  `check-ui`, `translate-ui`, the build's drift checks, `Astro.locals.t`, `getTranslations()`, `useTranslations()` and `catalogAstro()` follow the setting. Single-brace placeholders get the same missing/spurious checks, plural-category checks and translation retries as `{{name}}`. A default-locale string that isn't valid ICU (such as inlang markup) is reported by `check-ui` and never sent to the model by `translate-ui`, which lists it as a failure. The standalone `formatMessage()` and the core validators take the syntax as an optional argument, defaulting to `"polystella"`.

  The EmDash plugin takes the same block as a new `catalog` option (`catalog: { ignoreKeys, messageSyntax }`), since it can't read `polystella.config.mjs`. Ignored keys are left out of the Catalog tab, validation and generation, and JSON export keeps them as they are. An ignored array value no longer fails validation. `messageSyntax` applies to override validation, catalog generation, the Catalog tab's placeholder hint and the runtime `t()`. A nested JSON export now keeps an override for a key that only the default-locale file has; it used to drop it.

  `check-ui` now fails with exit 1 when the default-locale catalog file is missing, as `sync-ui --check` already did. The build's drift check still skips it.

- [#72](https://github.com/cloudflare/polystella/pull/72) [`914e09b`](https://github.com/cloudflare/polystella/commit/914e09b426f6a2bc5d5abd45522a9a22c79c41b6) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Large glossaries now work. Each translation request carries only the `doNotTranslate` terms and `preferredTranslations` whose source term appears in its text or document context (case-insensitive, at word boundaries); style rules and notes are always sent. A 35K-character glossary drops from about 9K tokens per request to the style rules plus a few matched terms. Cache keys are unchanged.

  - `glossary.matchInflections` (Astro and the catalog CLI) and `glossaryMatchInflections` (EmDash) let any letters follow a term, so `Worker` also matches "Workers". Default off.
  - `provider.maxPromptTokens` (default 8000) caps a whole prompt. A batch over it is split; a single segment over it fails with `PromptTooLargeError` ("prompt for segment … is about N tokens, over maxPromptTokens").
  - EmDash no longer caps the effective glossary at 10,000 characters, which blocked both translation and saving Translation settings for sites with large code-defined glossaries. Only the administrator-typed glossary text keeps its 10,000-character cap; `glossaryDefaults` get a 1,000,000-character sanity bound.
  - Debug traces show how many glossary terms each batch sent.
  - Core exports `selectGlossaryForText`, `buildBatchPrompt`, `estimatePromptTokens`, `DEFAULT_MAX_PROMPT_TOKENS` and `PromptTooLargeError`; `TranslateBatchAttemptEvent` gains `glossary` stats.

- [#70](https://github.com/cloudflare/polystella/pull/70) [`c996787`](https://github.com/cloudflare/polystella/commit/c99678710c2cdf43e06e6874a1b1da910b3fcdf4) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Inline markup is now protected during translation. A `Segment` can set `markup: "html"` or `"markdown"`; `translateSegments` swaps its tags (and Markdown links, images, emphasis, code spans and escapes) for `{{ps_N}}` placeholders before the model call and puts them back afterwards, so URLs never reach the model. A reply that loses, repeats, reorders or empties a placeholder is resent once with the problem explained, then fails with `InlineMarkupError` ("model changed inline markup") instead of saving broken links or tags.

  The Markdown adapter opts `.md` body segments in, so Astro `.md` translations get the same protection; MDX keeps its existing inline JSX placeholders. Cache keys are unchanged.

  `@cloudflare/polystella-core/adapters` adds `splitMarkdownText(source)`, which cuts one Markdown string into the same body segments as the Markdown adapter and splices translations back, without frontmatter or MDX support (about 45 KB gzipped instead of about 140 KB). Core is now marked `"sideEffects": false`, so bundlers drop the adapters a Worker doesn't import.

  EmDash protects inline tags such as `<gradient>…</gradient>` in every translated string, and `blockFields` paths can be `{ path, format: "markdown" }` to translate a Markdown string one paragraph, heading or list item at a time.

- [#76](https://github.com/cloudflare/polystella/pull/76) [`ff7629f`](https://github.com/cloudflare/polystella/commit/ff7629fc371084b33645b3b7cb568e6aa4600eb0) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Reasoning models' thinking can be turned on or off per locale, next to the locale's model. An entry in EmDash `models.defaults`, or in the `translate-ui` CLI's `provider.model` (`kind: "workers-ai"`), can be `{ model, enable_thinking }`:

  ```js
  defaults: {
    default: { model: MODEL, enable_thinking: false },
    "ja-JP": { model: MODEL, enable_thinking: true },
  },
  ```

  It applies while the locale uses that model; a model an administrator picks instead keeps its own params. `enable_thinking: true | false` in `models.params` (EmDash), `provider.params` (CLI, new) or the Workers AI translators' `params` (core) sets it for every locale. PolyStella sends it as `chat_template_kwargs.enable_thinking`, the only form Workers AI reads; it silently ignores a top-level `enable_thinking`, so that key used to have no effect. A non-boolean value, or also setting it in `chat_template_kwargs`, is rejected.

  Core exports the `ModelChoice` and `ModelChoiceSpec` types, `resolveModelChoice`, and from `providers/workers-ai` `workersAIParamsProblem` and `workersAIParamsForLocale`. `resolveModelId` accepts a `ModelChoiceSpec`.

- [#73](https://github.com/cloudflare/polystella/pull/73) [`7d79462`](https://github.com/cloudflare/polystella/commit/7d79462cf6564a8c70c425feb6f670b8c09202cd) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Workers AI requests can now be tuned and measured.

  - `models.params` (EmDash) sets extra Workers AI input per allowed model, such as `{ chat_template_kwargs: { enable_thinking: false } }` to turn off GLM-4.7-flash's reasoning. Keys PolyStella sets (`messages`, `prompt`, `max_tokens`, `max_completion_tokens`, `stream`) are rejected. Core's Workers AI translators take the same `params`.
  - `provider.timeoutMs` (EmDash, default 200,000) stops waiting for a reply, under Workers AI's own ~236 s timeout, and fails with "The translation model timed out". Core's Workers AI translators take `timeoutMs` and throw the retriable `ProviderTimeoutError`. HTTP requests are aborted; with the binding, PolyStella stops waiting while the upstream call may finish.
  - Each attempt in the debug trace, and the server log entry of a failed reply, shows the finish reason, input, output and reasoning tokens, and the reasoning text size. `Translator.translate` takes an optional `onResponse` callback for this, and `TranslateBatchAttemptEvent` gains `providerResponse`.
  - Fixed: `glossaryMatchInflections` was dropped when EmDash options were serialized, so it never reached the server.

### Patch Changes

- [#74](https://github.com/cloudflare/polystella/pull/74) [`6c71933`](https://github.com/cloudflare/polystella/commit/6c71933a3bbb8af80df3ac393fd319833301d51f) Thanks [@dependabot](https://github.com/apps/dependabot)! - Update runtime dependencies: `satteri` 0.11, `acorn`, `picomatch`, `yaml`, and `intl-messageformat` with its ICU parser.

- [#70](https://github.com/cloudflare/polystella/pull/70) [`f1a58b1`](https://github.com/cloudflare/polystella/commit/f1a58b1172c2c76cb03359bfcf358557ca1f2046) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Translation failures now log the raw error under their Diagnostic ID, in the server log only: the full message (including the provider response preview), any error code, and the cause chain. Editors still see only the short, safe message. Workers AI "unexpected response shape" errors now start their preview with the first choice's `finish_reason` and the size of each reply field, such as `reasoning_content`, so a long reasoning field no longer hides them.

- [#72](https://github.com/cloudflare/polystella/pull/72) [`7633d18`](https://github.com/cloudflare/polystella/commit/7633d184f8bed6219a5fcb145943b2e79ce24ccf) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - A one-segment batch whose reply has no `@@<id>@@` marker line is now accepted as that segment's translation instead of failing with "no segment markers"; inline-markup placeholders are still checked afterwards. EmDash shows Workers AI timeouts (`AiError` "3046: Request timeout") as "The translation model timed out (Workers AI error 3046). Try again, or translate fewer fields at once or pick a faster model." instead of the generic failure.

## 0.6.0

### Minor Changes

- [#64](https://github.com/cloudflare/polystella/pull/64) [`78d52ff`](https://github.com/cloudflare/polystella/commit/78d52ff45fe626e1e1a4039db715217741fed474) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Catalog strings are now ICU messages written with double outer braces, so plurals, select, ordinals and number/date formatting work in `t()`: `{{count, plural, =0 {No roles} one {# role} other {# roles}}}`. Existing `{{name}}` strings keep working, and `{{ name }}` with spaces now works too. A missing value stays visible as source text; a string that is not a valid message falls back to the default locale's string, then to the key. Apostrophes follow ICU quoting: write `''` directly before `{{`, `}` or a plural `#`.

  New: `formatMessage`, `MessageSyntaxError`, `createPassthroughTranslateFn` and locale-tag helpers in `@cloudflare/polystella-core/catalog`; `t.raw(key)` and `t.locale` on every translator; `useTranslations(dictionary, locale?)`; and a `localeTags` option (site locale code → BCP 47 tag) on `polystella.config.mjs`, the Astro integration, `catalogAstro()` and the EmDash plugin. Startup fails when a locale does not resolve to a tag `Intl` recognises. Tags also name the language in translation prompts.

  `check-ui` now reports invalid messages, apostrophes that hide a placeholder, stray `{`/`}` (a doubled `}}}}` that would show on the page), and translations whose placeholders or plural/select branches differ from the default locale (exit 1); Astro builds log them as warnings. `translate-ui` and EmDash catalog generation tell the model the target's plural categories, remove branches the target never uses, and retry mismatches: a retry resends only the failed keys, with the previous answer and the problem in the prompt. EmDash rejects overrides that fail the same checks.

  Breaking: `TranslateFn` is now an interface with required `raw` and `locale` members, so hand-written `(key) => key` mocks need `createPassthroughTranslateFn()`. Placeholder names with dots or hyphens (`{{user.name}}`) make a string invalid, and a single apostrophe directly before `{{` now quotes the placeholder. The main Astro middleware's `t` now falls back per key to the default-locale dictionary.

## 0.5.0

### Minor Changes

- [#36](https://github.com/cloudflare/polystella/pull/36) [`ab709dc`](https://github.com/cloudflare/polystella/commit/ab709dcfd0706b4bd16b6a1e70b3eccf12192b68) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Extract PolyStella into the independently versioned portable core package (with adapters, providers, and catalog CLI subpaths), plus the canonical `@cloudflare/polystella-astro` integration (successor to the retired `@cloudflare/polystella` package).

- [#40](https://github.com/cloudflare/polystella/pull/40) [`ebddbae`](https://github.com/cloudflare/polystella/commit/ebddbaeb4b617b5cbb6f247c62aa1fe94f890b58) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Add the native EmDash plugin with administrator-owned collection policies, saved-entry content translation, per-locale model and glossary settings, shared instruction controls, request-scoped administrator debug traces, Workers AI binding or runtime-secret HTTP routes, temporary catalog overrides, deterministic JSON export, a Kumo-based React admin UI, companion Astro runtime catalog integration, and the existing catalog CLI commands. Extract those commands into core's shared CLI subpath so Astro and EmDash use the same implementation.

- [#51](https://github.com/cloudflare/polystella/pull/51) [`2c4c28a`](https://github.com/cloudflare/polystella/commit/2c4c28a132640e454bcfc4b3cce650392e86be8a) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Load per-locale glossary YAML from authenticated HTTP directories and private R2 buckets while preserving content-based cache invalidation.

- [#48](https://github.com/cloudflare/polystella/pull/48) [`0b8fa4d`](https://github.com/cloudflare/polystella/commit/0b8fa4d772132a69b6371a04537ac54aee648fcf) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Merge the `@cloudflare/polystella-adapters`, `@cloudflare/polystella-providers`, and `@cloudflare/polystella-cli` packages into `@cloudflare/polystella-core` as namespaced subpaths (`/adapters`, `/providers`, `/providers/*`, `/cli`, `/cli/*`). The old package names are not republished as compatibility wrappers; rewrite imports to the new subpaths. Core's root, catalog, adapters, and providers entrypoints stay Workerd-portable without `nodejs_compat`; Node imports exist only under `/cli`.

- [#43](https://github.com/cloudflare/polystella/pull/43) [`42fb7d4`](https://github.com/cloudflare/polystella/commit/42fb7d43c265aedee4b75f0a158669dfa62cf3c2) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Support nested catalog JSON format alongside the flat string→string format. Nested groups are flattened to dotted keys so `t("site.title")` works identically in both formats; an optional `i18n_group_title` key per group is metadata for tooling and is excluded from translation keys, drift checks, and AI translation. Format is auto-detected per file; all locale files must match the default locale's format. Drift detection, `sync-ui`, `translate-ui`, the content-collection `i18nSchema`, and the EmDash runtime, admin, overrides, and export flow all handle nested files through the same core catalog functions.

- [#36](https://github.com/cloudflare/polystella/pull/36) [`b501153`](https://github.com/cloudflare/polystella/commit/b501153b0cf33ede02a531c1362e27b139024fea) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Colocate the Markdown and MDX adapter implementation, move MDX-specific options out of generic contracts, protect nested inline JSX, and reject malformed key paths.

### Patch Changes

- [#39](https://github.com/cloudflare/polystella/pull/39) [`f0955c4`](https://github.com/cloudflare/polystella/commit/f0955c4f68c522187271665cd8cab005b3ff60bc) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Expose portable catalog runtime and AI translation subpaths from core while preserving the existing Astro catalog and UI-string APIs.

- [#36](https://github.com/cloudflare/polystella/pull/36) [`9469492`](https://github.com/cloudflare/polystella/commit/946949252728c51a73ac1bbeb8944b50a371ee23) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Document post-migration package ownership, dependency boundaries, key files, and package relationships for contributors.

- [#36](https://github.com/cloudflare/polystella/pull/36) [`9469492`](https://github.com/cloudflare/polystella/commit/946949252728c51a73ac1bbeb8944b50a371ee23) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Keep format-specific prompt guidance in its owning adapter, enforce segment grouping invariants, reject duplicate segment IDs, and expose optional per-attempt translation observations in the format-neutral core.

- [#59](https://github.com/cloudflare/polystella/pull/59) [`69d12e5`](https://github.com/cloudflare/polystella/commit/69d12e55e86b963c1062acb6df538aeaeba92030) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Raise the `smol-toml` dependency floor to `^1.9.1` to pick up the patched release.

- [#53](https://github.com/cloudflare/polystella/pull/53) [`fbbf92b`](https://github.com/cloudflare/polystella/commit/fbbf92bae447f6720edd72c4eeb2c3d61c40be86) Thanks [@diogoascarneiro](https://github.com/diogoascarneiro)! - Load the Astro config the way Astro does in every CLI command: find `astro.config.{mjs,js,ts,mts}`, try a plain Node import, and fall back to the project's Astro-installed Vite when that fails. Configs that import TypeScript-only packages no longer break `check-ui`, `sync-ui`, `translate-ui`, `translate`, or `audit-mdx`.
