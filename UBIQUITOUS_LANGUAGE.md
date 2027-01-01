# PolyStella ubiquitous language

PolyStella translates pieces of text called **segments**. A button label might be a single segment. An article might have dozens. Start with the examples below to see how the same terms apply to both.

> This guide includes planned concepts, such as ongoing management of translated content. See the [README](./README.md) for what ships today.

## Three examples: an article, a button and a museum exhibit

Read down a column to follow one example from project to European Portuguese (`pt-PT`) translation. Read across a row to see what the same term means in different settings.

| Term                  | Markdown article          | App button                     | Museum exhibit                             |
| --------------------- | ------------------------- | ------------------------------ | ------------------------------------------ |
| Project               | Bookshop                  | Bookshop                       | City museum                                |
| Content source        | Help center               | Mobile app labels              | Exhibition guide                           |
| Content item          | Article: “Return a book”  | Message: `basket.checkout`     | Exhibit record: “The first cameras”        |
| Segment               | Heading: “Start a return” | Button label: “Go to checkout” | Caption: “Camera with a wooden case”       |
| Translation (`pt-PT`) | “Iniciar uma devolução”   | “Finalizar a compra”           | “Máquina fotográfica com corpo de madeira” |

**Track the item. Translate its segments.** The bookshop has two content sources in one project. Its article contains many segments, but the button message has just one. The museum tracks an exhibit as one item even though its title, caption and description can be translated separately.

## Content and identity

- **Project** — the boundary for related content, translation settings and access. One installation can serve several projects. Use _website_ for something a project publishes.
- **Content source** — a named collection within a project, such as the help center or the mobile app’s interface. It can have its own rules. A source is not necessarily a repository, file format or integration.
- **Content item** (short form: **item**) — something a project identifies and tracks across changes. Use a specific name like _article_, _product entry_ or _message_ when the type is known.
- **Revision** — one version of an item. Editing a returns policy creates a new revision, not a new article.
- <a id="segment"></a>**Segment** — a piece of source text translated independently. One item has one or more segments when it contains translatable text. A segment ID identifies a piece within a translation input. It is not automatically a permanent identity across revisions.
- **Source locale** and **target locale** — the language and regional conventions we translate from and into. For example, translate from `en-GB` into `pt-PT`. Use _content source_ for a collection and _source locale_ for a language. A project has a source locale, and a content source can set its own: the bookshop writes in English, but its guides for France start in French.

### Is a file an item?

Sometimes. The deciding factor is what the team tracks independently.

- **One file, one item:** The bookshop updates the entire returns article together. Rewriting a heading creates a new revision of that article, not a new item.
- **One file, many items:** A JSON file carries 500 individually tracked messages. Changing `basket.checkout` revises that message, not the other 499.
- **One item, no file:** A curator edits an exhibit in a content management system. Its record ID identifies the item even if it is never exported as a file.
- **One request, no managed item:** A visitor asks for a translation of “Where is the exit?” The sentence is a segment. Translating it once does not add it to the exhibition guide.

**Naming convention:** Use _segment_ for text being translated. Use _memory entry_ for a stored source-and-translation pair. Avoid _translation unit_ in general product copy because it can mean either. When discussing an external file format, use that format’s own vocabulary.

### Catalog or JSON document?

Both can be nested and both can use the `.json` extension. Choose based on what the values mean:

- A **translation catalog** maps message keys to text. For `returns.title`, “Returns” becomes “Devoluções”. All messages are candidates for translation. A catalog fill omits failed messages.
- A **JSON document** can mix text with application data. Select the property paths to translate. For example, translate `title` and keep `slug` as `returns` so the URL still works. In a partial result, a failed field keeps its source text.

## What guides a translation?

### Context and instructions

- **Context** — information that explains meaning. “Print a receipt” and “print edition” use _print_ differently. Context helps the translator and does not belong in the displayed label.
- **Context scope** — how much text an explanation applies to. **Document context** describes a whole guide or the messages in one catalog request. **Group context** describes a section such as “Returns”. **Segment context** explains one piece of text, such as a button label.
- **Property path** — the sequence of keys leading to a value in structured data. For example, `basket.checkout.label` means the `label` inside `checkout` inside `basket`. A **heading path** lists the headings containing a segment, from broadest to most specific: `["Help center", "Orders", "Returns"]`.
- <a id="caller-instructions"></a>**Caller instructions** — directions for one request, such as “Address the reader informally” for a newsletter. They take priority over project context, style rules and notes. Preferred translations, protected terms and checks for placeholders, plurals and formatting still apply.

### Glossary entries

- **Glossary** — the preferred translation list, do-not-translate list and style rules that guide translation.
- **Preferred translation** — one or more approved ways to translate a source expression, such as “Enabled” → “ativo” or “ativado”. A **preferred translation list** collects these mappings. They are written for one source language, so “Basket” → “Warenkorb” in an English project doesn't reach a content source written in French.
- **Do-not-translate term (DNT)** — a name or expression to preserve, such as the bookshop’s brand name.
- **Style rule** — an instruction about how to write, such as “Address readers informally.”

### Matching and checking words

- **Ignore case** — allow differences in capitalization. Off by default. When enabled, “User settings” can become “Definições do utilizador” without forcing a capital letter in the middle of the sentence.
- **Inflection** — a different grammatical form of the same word. For example, “ativa” and “ativos” are forms of “ativo”, and “vá” is a form of “ir” even though they share no letters. “Ativado” and “ligado” are different word choices, even when they describe the same setting. “Atividade” shares a stem with “ativo” but is a different word.
- **Recognized form** — a form that matches a configured `words` group or `suffixes` rule for an approved word. A rule match is an approximation, not proof of correct grammar. If no rule matches, PolyStella cannot tell from that alone whether the wording is an unfamiliar inflection or a different word.
- **Warn only** — what happens when output can't be verified: keep it and show a warning instead of rejecting and retrying. Default: on when inflections are on, off otherwise; setting it explicitly wins. Example: with “Enabled” → “ativo” and inflections on, “ligado” is kept with a warning; with inflections off, it is rejected.
- **Unverified preferred translation** — no approved wording or recognized form was found. Recognition and enforcement are separate: strict enforcement rejects a mismatch, while advisory enforcement keeps the result with a warning. Neither makes an alternative word an inflection.
- **Inflection rule** — a pattern for recognizing forms of a word. A **suffix rule** replaces a word ending. A **whole-word rule** such as “child → children” matches only the named word.

Rules apply per language (`en` for `en-GB`). With inflections enabled, English rules can match “Children” to the entry for “Child”. Portuguese rules then help check whether “Crianças” is a recognized form of “Criança”.

### Which rules apply?

- **Layer** — settings shared across projects or specific to a project or content source. Each level can also have settings for a particular locale.
- **Effective glossary** — the rules that apply after shared, project, content-source and locale-specific choices have been combined.
- <a id="entry-state"></a>**Entry state** — whether an inherited glossary entry is on or off in a layer. Turning it off or back on stores only the link and the state, never a copy, so an entry turned on keeps following edits below it. The bookshop can turn off a shared rule for the whole project, and its mobile app can turn that one rule back on.
- <a id="review-flag"></a>**Review flag** — a mark the server puts on an edited entry, or on one turned off, when what it builds on changes. Someone who can publish that layer either keeps their version or takes the parent's.
- <a id="applicable-glossary"></a>**Applicable glossary** — the subset of the effective glossary selected for one message or group, including any unconditional guidance. A checkout label might need the rule for “basket” but not the rule for “author”. It depends only on that unit's source text, the document context and the entries they use, never on the batch it is sent in.

### Grouping and reuse

- <a id="group"></a>**Group** — related segments that share context, such as a heading and the paragraphs below it. Group boundaries determine which sections can be reused.
- <a id="batch"></a>**Batch** — the segments sent in one model call. One group can span several batches, and one batch can contain several groups.
- **Translation cache** — temporary copies of validated results that save repeated work. The model affects cache identity; token limits, timeouts and temperature do not. Clearing a cache should leave editorial decisions intact.
- **Cache bypass** — skip both reading and writing a cache for one call. The call gets a fresh answer and leaves the previous cached answer in place.
- **Translation memory** — a collection of past translations eligible for reuse. A **memory entry** records source text, a translation and the context needed to judge whether reuse is appropriate. A glossary gives instructions; memory gives examples.

## Translating, managing and publishing

A **translation request** asks for text in one or more target locales. Constellation handles **one-off requests** for plain text, catalogs and documents without registering an item for ongoing management.

### Choosing a model

- <a id="model-settings"></a>**Deployment models** — the models an installation offers, with optional list prices. The deployment also sets limits that apply to every layer and request.
- **Allowed models** — the models a layer permits. Each layer can narrow the inherited list. If the bookshop allows A and B, its mobile app can drop B but cannot add C.
- **Model chain** — the order a layer sets for trying allowed models. A more specific chain replaces the entire inherited chain. Without a configured chain, Constellation uses the first allowed model alone.
- **Explicit model** — a model the caller names for one request. It runs alone unless the caller opts into fallback. Asking for a model outside the allowed list returns an error.

For example, the bookshop allows A and B and normally tries A first. Its mobile app can set the chain for `pt-PT` to B alone. A is still allowed, so a caller can explicitly request A.

### Retries and fallback

- **Retry** — ask the same model to try again.
- **Fallback** — ask another approved model to translate what remains unresolved.
- <a id="fallback-chain"></a>**Fallback chain** — the ordered models supplied to the translator for this request. In Constellation, the saved model chain and the caller’s choices determine that order.

The models share one limit on attempts. For example, with five attempts and a chain of A, B and C, a message that repeatedly fails validation goes to A, A, B, B, then C. Messages that passed validation keep their translations.

### Reading a result

- <a id="translation-outcome"></a>**Translation outcome** — what happened to one segment or message. A _translated_ outcome gives the text and the model that produced it. A _failed_ outcome lists the remaining problems. Both include the attempt count and any warnings.
- <a id="failure-code"></a>**Failure code** — a fixed name for a kind of problem in a failed outcome, such as `PLACEHOLDER_MISMATCH` or `GLOSSARY_MISMATCH`. A program acts on the code; a person reads the text beside it. One outcome can carry several. A code never quotes the source, the translation or the glossary, so it can go to someone who may translate but not read the glossary.
- <a id="provider-error-kind"></a>**Provider error kind** — why a model provider didn't answer: _busy_ (a rate limit or no capacity), _down_ (an outage, a timeout or a lost connection) or _refused_ (the same request will fail again). A busy or down provider can be asked again later.
- <a id="partial-result"></a>**Partial result** — a result that keeps successful translations and reports failures. For example, “Save” becomes “Guardar” even if every attempt at `Hello {{name}}` loses the placeholder.

In Core, the effect of requesting partial results depends on the input:

- **Document:** By default, one failed segment fails the translation. With partial results, the bookshop can keep a translated title while leaving the failed description in the source locale.
- **Catalog fill:** Failed messages are omitted either way. Partial results also let the remaining messages succeed when a provider call fails or a message is too large to send.

### Tracking a request

- **Request ID** — the identifier an installation gives each call it answers. The caller gets it with the answer and the operator finds it in one log record, so “my publish failed, ID 0b6f…” leads to what happened.
- <a id="deadline"></a>**Deadline** — the moment a translation request must stop. What was finished by then is kept, and the rest fails as out of time. It covers the whole request, while a provider **timeout** covers one model call and can be retried. If the bookshop asks for ten labels and time runs out after seven, it gets seven translations and three failures it can send again.
- <a id="checkpoint"></a>**Checkpoint** — a saved place in a translation, from which it can go on later without repeating the model calls already made. A **lost answer** belongs to a call that was about to start when the translation stopped. Only that no answer was saved is certain, not whether the call was sent. If the bookshop's server restarts after seven of ten labels, the job goes on with the eighth.
- **Job** — work that can continue after the request returns. A job may need temporary storage without creating managed content.

### Management and publication

- **Managed content** — items explicitly registered for ongoing tracking, revision and review. The project may supply whole documents or just the segments it wants managed.
- **Draft** — a proposed change that is not yet published. Say _glossary draft_ or _translation draft_ when the distinction matters.
- **Approval** — acceptance by an authorized reviewer. Approval and publication are separate decisions.
- **Glossary release** — a published version of one content source's translation rules. Release numbers count per content source. A **glossary bundle** delivers a release's rules for every locale of that source to a consumer, at a URL naming the project and the source. A **pin** fixes the release a source's latest URL serves.
- **Translation release** — a published version of translated content. An app can download it without starting a translation job.

## Storage and ownership

**Future design, outside v1.** Translating content does not enroll it in ongoing management. The proposed approach is opt-in; storage defaults and retention limits are still open. These are separate decisions:

1. **Authority:** Which system has the final say when edits disagree?
2. **Representation:** Does Constellation keep a complete original or only selected segments and identifiers?
3. **Retention:** How long are temporary uploads, past revisions, releases and memory entries kept?

For example, the bookshop can keep the original article in its repository and send only segments for translation. To rebuild the exact article, the project needs the matching source revision or enough saved structure to reconstruct it. Text alone cannot restore layout, links or code. Segments may still contain most of the original text.

## Access

- **User** — a person who signs in to work on a project.
- **Service account** — a named identity for an automated consumer, such as the bookshop’s build process. It belongs to no project and can have different permissions in different projects. It can be disabled but is never deleted, so its history keeps its name. A **read token** is a service account that can only download one content source’s glossary.
- **Credential** — proof that a caller is a service account: an API key or a linked machine identity. A service account can hold several; they are revoked, never deleted, and replacing one does not replace the service account.
- **API key** — a secret a service account sends with each call, shown once when it is made. Keys have names and optional expiry dates, so the bookshop can add a new key before revoking the old one.
- **Machine identity** — a machine that the deployment has already verified, such as a Cloudflare Access service token. An admin links it to one service account, which it then acts as.
- **Permission** — an action a service account may take within a scope: `translate`, `glossary:read` (download glossaries), `glossary:draft` (ask to publish glossary changes) or `usage:read`. Permission to request a translation does not imply permission to download a glossary, and no permission publishes or approves a release.
- **Grant** — the scope where a user may publish and approve: a project, a content source and a locale, each of which can be “every”. A grant for the bookshop’s mobile app covers only that source’s own rules, not the bookshop’s project-wide ones or the help center’s. A service account’s grant uses the same scope and lists its permissions there.

## Contributor references

When a concept ships or changes, update its entry in `UBIQUITOUS_LANGUAGE.md` in the same change. Use these terms consistently in conversations, documentation, interfaces and code.

- [Architecture glossary](./ARCHITECTURE.md#glossary) — implementation terms such as _marker_, _stage_ and _shim_.
- [Core `Segment` type](./packages/core/src/segment.ts) — how code represents a segment.
- [Constellation README](./packages/constellation/README.md) — how project and content source layers work together.
