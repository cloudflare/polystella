# PolyStella ubiquitous language

The shared vocabulary for PolyStella contributors, designers and users. Use these terms consistently in conversations, documentation, interfaces and code.

> **Concepts, not a feature list.** This guide names concepts, including planned ones. It is not a list of features available today. For what ships, see the [README](./README.md).

When a concept ships or changes, update its entry here in the same change. Implementation-only terms, such as _marker_, _stage_ and _shim_, live in [`ARCHITECTURE.md`](./ARCHITECTURE.md#glossary).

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

A **translation catalog** maps message keys to text. A **JSON document** can also contain application data. Both can be nested. In a bookshop catalog, `returns.title` might be the label “Returns” → “Devoluções”. In a page record, `title` can be translated while `slug` stays `returns` so the URL still works. The intended use, not the `.json` extension, determines which rules apply. A JSON document is translated only at its selected property paths; a field that fails keeps its source text. A catalog needs no selection, and a message that fails is left out.

## What guides a translation?

- **Context** — information that explains meaning. “Print a receipt” and “print edition” use _print_ differently. Context helps the translator and does not belong in the displayed label.
- **Context scope** — how much text an explanation applies to. **Document context** describes the whole guide, or what all the messages in one catalog call are about, **group context** describes a section such as “Returns”, and **segment context** explains one piece of text, such as a button label.
- **Property path** — the sequence of keys leading to a value in structured data. For example, `basket.checkout.label` means the `label` inside `checkout` inside `basket`. A **heading path** lists the headings containing a segment, from broadest to most specific: `["Help center", "Orders", "Returns"]`.
- **Glossary** — the preferred translation list, do-not-translate list and style rules that guide translation.
- **Preferred translation** — one or more approved ways to translate a source expression, such as “Enabled” → “ativo” or “ativado”. A **preferred translation list** collects these mappings. They are written for one source language, so “Basket” → “Warenkorb” in an English project doesn't reach a content source written in French.
- **Ignore case** — allow differences in capitalization. Off by default. When enabled, “User settings” can become “Definições do utilizador” without forcing a capital letter in the middle of the sentence.
- **Inflection** — a different grammatical form of the same word. For example, “ativa” and “ativos” are forms of “ativo”, and “vá” is a form of “ir” even though they share no letters. “Ativado” and “ligado” are different word choices, even when they describe the same setting. “Atividade” shares a stem with “ativo” but is a different word.
- **Recognized form** — a form that matches a configured `words` group or `suffixes` rule for an approved word. A rule match is an approximation, not proof of correct grammar. If no rule matches, PolyStella cannot tell from that alone whether the wording is an unfamiliar inflection or a different word.
- **Warn only** — what happens when output can't be verified: keep it and show a warning instead of rejecting and retrying. Default: on when inflections are on, off otherwise; setting it explicitly wins. Example: with “Enabled” → “ativo” and inflections on, “ligado” is kept with a warning; with inflections off, it is rejected.
- **Unverified preferred translation** — no approved wording or recognized form was found. Recognition and enforcement are separate: strict enforcement rejects a mismatch, while advisory enforcement keeps the result with a warning. Neither makes an alternative word an inflection.
- **Inflection rule** — helps identify a variation in the source text, and the target language's rules give the recognized forms of an approved wording in a translation. A **suffix rule** replaces a word ending. A **whole-word rule** such as “child → children” matches the named word only. With inflections enabled and that English rule, “Children” activates the preferred translation for “Child” and can become “Crianças”. Rules are set per language (`en`, not `en-GB`); the source locale picks the rules that find terms in the text.
- **Do-not-translate term (DNT)** — a name or expression to preserve, such as the bookshop’s brand name.
- **Style rule** — an instruction about how to write, such as “Address readers informally.”
- <a id="caller-instructions"></a>**Caller instructions** — how the caller wants one translation request written, such as “Address the reader informally” for one newsletter. They win over the project’s context, style rules and notes for that request only. They never win over preferred translations, do-not-translate terms or the rules that keep placeholders, plurals and formatting intact, and the checks on the result stay the same. Context explains meaning; caller instructions direct tone and wording.
- **Effective glossary** — the rules that apply after shared, project, content-source and locale-specific choices have been combined.
- <a id="entry-state"></a>**Entry state** — whether an inherited glossary entry is on or off in a layer. Turning it off or back on stores only the link and the state, never a copy, so an entry turned on keeps following edits below it. The bookshop can turn off a shared rule for the whole project, and its mobile app can turn that one rule back on.
- <a id="review-flag"></a>**Review flag** — a mark the server puts on an edited entry, or on one turned off, when what it builds on changes. Someone who can publish that layer either keeps their version or takes the parent's.
- <a id="applicable-glossary"></a>**Applicable glossary** — the subset of the effective glossary selected for one message or group, including any unconditional guidance. A checkout label might need the rule for “basket” but not the rule for “author”. It depends only on that unit's source text, the document context and the entries they use, never on the batch it is sent in.
- <a id="group"></a><a id="batch"></a>**Group** — related segments kept together for context, such as a heading and the paragraphs below it. **Batch** — what fits in one model request. One group can span several batches; one batch can contain several groups. Group boundaries, not batch boundaries, determine section reuse.
- **Translation cache** — temporary copies of validated results that avoid repeating identical work. If the bookshop sends the same checkout label with the same key, context and rules, the cache can return the earlier translation. Clearing it must not erase editorial decisions. The model is part of what makes two requests identical; token limits, timeouts and temperature are not. **Cache bypass** skips both reading and writing the cache: that one call gets a fresh answer, and the next normal call still gets the earlier cached one.
- **Translation memory** — a collection of past translations eligible for reuse. A **memory entry** records source text, a translation and the context needed to judge whether reuse is appropriate. A glossary gives instructions; memory gives examples.

## Translating, managing and publishing

- **Translation request** — asks for work to be done. A **one-off request** does not register an item for ongoing management; Constellation answers those for plain text, catalogs and documents.
- <a id="fallback-chain"></a>**Retry** — ask the same model to try again. **Fallback** — ask a different approved model to translate what is still unresolved. A **fallback chain** lists the models in the order to try. The caller supplies it; a list of allowed models is not a chain. The models share one limit on attempts: with five attempts and models A, B and C, a message that keeps failing goes to A, A, B, B, then C, while messages already translated stay with the model that translated them.
- <a id="model-settings"></a>**Deployment models** — the models an installation offers, with optional list prices, and the limits no setting or request may pass. **Allowed models** — the models a layer permits; each layer can only narrow what the layers below it allow, so the bookshop's mobile app can drop a model the bookshop allows but never add one. **Model chain** — the fallback chain a layer sets for its translations, such as “Português (Portugal): DeepSeek, then GPT”. A narrower layer's chain replaces the whole chain below it; chains are never merged. With no chain anywhere, the first allowed model translates alone. **Explicit model** — a model the caller names for one request; it runs alone unless the caller opts into fallback, and a model outside the allowed models is an error, never swapped for another.
- <a id="translation-outcome"></a>**Translation outcome** — what happened to one segment or message in a request: _translated_, with the text and the model that produced it, or _failed_, with the problems still unresolved. Either way it counts the attempts and carries any warnings. If “Hello {{name}}” comes back without its placeholder after every attempt, its outcome is _failed_ with “missing {{name}}”, while “Save” is _translated_ as “Guardar”.
- <a id="failure-code"></a>**Failure code** — a fixed name for a kind of problem in a failed outcome, such as `PLACEHOLDER_MISMATCH` or `GLOSSARY_MISMATCH`. A program acts on the code; a person reads the text beside it. One outcome can carry several. A code never quotes the source, the translation or the glossary, so it can go to someone who may translate but not read the glossary.
- <a id="partial-result"></a>**Partial result** — a result that keeps what was translated and reports what failed, instead of failing the whole request. The caller asks for it. By default one failed segment still fails a document’s translation; a catalog fill leaves failed messages out either way, and the option only stops a failed provider call, or one message too large to send, from failing the rest. With a partial result, the bookshop’s product page keeps its translated title while the one broken description stays in the source locale.
- **Request ID** — the identifier an installation gives each call it answers. The caller gets it with the answer and the operator finds it in one log record, so “my publish failed, ID 0b6f…” leads to what happened.
- <a id="deadline"></a>**Deadline** — the moment a translation request must stop. What was finished by then is kept, and the rest fails as out of time. It covers the whole request, while a provider **timeout** covers one model call and can be retried. If the bookshop asks for ten labels and time runs out after seven, it gets seven translations and three failures it can send again.
- **Job** — work that can continue after the request returns. A job may need temporary storage without creating managed content.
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

The [implementation terms in `ARCHITECTURE.md`](./ARCHITECTURE.md#glossary) and the [Core `Segment` type](./packages/core/src/segment.ts) explain the implementation vocabulary. Constellation's glossary model is organised by project and content source: each source adds its own layers on top of its project's. See the [Constellation README](./packages/constellation/README.md).
