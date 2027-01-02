# PolyStella threat model

This is PolyStella's intended security design: who can do what, which layer
owns each policy, and how the design is checked. It uses three labels:

- **Tested:** enforced in this repository and covered by the linked tests.
- **Code only:** visible in this repository's code, with no dedicated test.
- **Assumption:** depends on a host, a deployment or maintainer intent, and is
  not proven by this repository.

To report a vulnerability, follow [`SECURITY.md`](../SECURITY.md).

## Scope and ownership

Hosts own policy. Core implements the choices a host configures, such as the
provider, credentials, locales and per-locale model resolution (including in
the shared CLI). See
[package boundaries](../ARCHITECTURE.md#package-boundaries).

| Package                                               | Runs                                    | Owns                                                                                                                                                             |
| :---------------------------------------------------- | :-------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Core](../packages/core/)                             | Inside the other hosts and Node.js CLIs | Prompts, parsing and validation of model replies, format adapters, provider transports                                                                           |
| [Astro](../packages/astro/)                           | Site builds and the `polystella` CLI    | Build config, R2 cache reads and writes, overrides, routing and runtime lookup                                                                                   |
| [EmDash](../packages/emdash/)                         | Plugin inside a deployed EmDash site    | Provider, model allowlist, locales, collection policy, agent switches, drafts, catalog overrides                                                                 |
| [Constellation](../packages/constellation/) (private) | Worker or Node.js app                   | Shared glossary drafts, publish grants, approvals, releases, service accounts, built-in sign-in, model settings per layer, text translation for service accounts |

The internet-reachable surfaces are EmDash plugin routes and MCP tools, and the
Constellation app. Build-time code runs on machines the site developer
controls.

## Assets and actors

Assets: AI, R2 and site credentials; published translations, the production
cache and Constellation releases; unpublished drafts and source text; host
policy; and AI spend.

| Actor                                       | Intended scope                                                                                                                                                                                                                                                                                                                                                                                          |
| :------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Site developer, CI, Astro and EmDash config | Trusted. Config files are executed as code.                                                                                                                                                                                                                                                                                                                                                             |
| AI provider replies                         | Untrusted data. Checked for structure before use; never executed by PolyStella.                                                                                                                                                                                                                                                                                                                         |
| Content and glossary authors                | Their text is sent to the model inside PolyStella's prompt. It can influence the reply; structural checks do not judge meaning.                                                                                                                                                                                                                                                                         |
| EmDash users and tokens                     | Limited by the permission each plugin route declares. EmDash authenticates and enforces it.                                                                                                                                                                                                                                                                                                             |
| EmDash MCP clients                          | A narrower surface than REST, because a model picks the arguments.                                                                                                                                                                                                                                                                                                                                      |
| Constellation signed-in people              | Read state and edit the shared draft; publish and approve only where a grant (project, source, locale) covers every change.                                                                                                                                                                                                                                                                             |
| Constellation admins                        | Named by the deployment; publish everywhere and manage grants and service accounts. With built-in sign-in, also invite people and remove access.                                                                                                                                                                                                                                                        |
| Constellation operator                      | Trusted. Picks the identity, `admins`, `models` and `translator`, holds the provider's credentials, and holds the database, snapshots and server or Workers account.                                                                                                                                                                                                                                    |
| Constellation service accounts              | Builds, CI and other machines. Prove themselves with an API key or a linked machine identity; download bundles, translate text and submit approval requests only where a grant (project, source, locale) lists that permission. Never publish, approve, read the workspace or change model settings.                                                                                                    |
| Anonymous visitors                          | Intended to reach built pages, EmDash's public catalog overrides route (empty until enabled) and Constellation's `/glossaries/*` and `/api/v1/*` paths, which need a service account key or a linked machine identity, and its `/health` and `/ready` checks and `/api/v1/openapi.json`, which need nothing. With Constellation's built-in sign-in, also its sign-in, setup and sign-in link endpoints. |

## Tested guarantees

### AI output (Core, all hosts)

- Replies must contain every requested segment; missing or empty segments fail.
- Protected placeholders and `{{tokens}}` must survive, and ICU messages must
  stay valid, or the translation is rejected.
- Free-text caller instructions are sent as one quoted line, so they can't pose
  as another part of the prompt, and these checks ignore them.
- Values written into MDX attributes or JS strings are escaped for their quote
  style. Key paths refuse `__proto__`, `prototype` and `constructor`.
- EmDash replaces only the text fields it located.

These checks cover structure only. They do not make translated text safe to
render; see assumption 7.

Tests: [prompt](../packages/core/tests/prompt.test.ts),
[caller instructions](../packages/core/tests/caller-instructions.test.ts),
[catalog tokens](../packages/core/tests/catalog-translate.test.ts),
[MDX](../packages/core/tests/adapters/mdx.test.ts),
[key paths](../packages/astro/tests/parsing/key-paths.test.ts),
[EmDash content](../packages/emdash/tests/translate-content.test.ts).

### Build cache and glossaries (Astro, Core CLI)

- `r2.readOnly` builds do not write to R2. A fallback-prefix hit is not copied
  into the primary prefix ([R2 layout](../ARCHITECTURE.md#r2-dispatch)).
- Remote glossaries must use HTTPS, are size-capped, refuse redirects and
  redact URL queries in errors.

Tests: [cache](../packages/astro/tests/storage/cache.test.ts),
[glossary](../packages/core/tests/cli/glossary.test.ts).

### Server-owned policy (EmDash)

- The provider is set in server code: a Workers AI binding name, or the names
  of environment variables holding HTTP credentials. No route accepts a
  provider or credential, and credential values are not serialized into
  options or client responses.
- Models must be in `models.allowed`. Fields must be enabled by collection
  policy and marked translatable in the live schema; invalid stored policy
  fails closed.
- MCP tools cannot change settings, collection policy, models, providers or
  locales.
- Each REST route declares its own permission. Batch routes declare
  `plugins:manage` and accept `publish`, `updateExisting` and job settings
  directly, without the agent switches or `confirm`.

Tests: [routes](../packages/emdash/tests/routes.test.ts),
[options](../packages/emdash/tests/index.test.ts),
[runtime](../packages/emdash/tests/runtime.test.ts),
[MCP tools](../packages/emdash/tests/mcp-tools.test.ts).

### Agent confirmation (EmDash MCP)

The switches `agentsMayPublish` and `agentsMayUpdateExisting` are off by
default.

| MCP action                                                                           | Needs                                                                                             |
| :----------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| New batch job that publishes or updates                                              | The matching switch and a `confirm` value from a plan for the same user and arguments             |
| Retry of such a job                                                                  | The switches re-checked against the original job's flags; no new `confirm`                        |
| `translate_entry` with `updateDraft` or `publish`                                    | The matching switch and a `confirm` bound to the user, arguments, target revision and source text |
| `translate_entry` with SEO text                                                      | `agentsMayPublish`, because EmDash applies SEO text at once                                       |
| Batch job without publish or update; `translate_entry` with `createDraft` or `check` | Neither                                                                                           |

`confirm` prevents mistakes; it does not stop a hostile caller, which can
request its own plan ([agent API](../ARCHITECTURE.md#agent-api)).

Tests: [agent routes](../packages/emdash/tests/agent-routes.test.ts),
[translate entry](../packages/emdash/tests/translate-entry.test.ts).

### Drafts and publishing

- **EmDash:** translation creates drafts and skips existing translations
  unless asked. Saves are revision-guarded, so a concurrent human edit is kept
  and the row is skipped.
- **Constellation:** everyone shares one draft. A publish that includes any
  change outside the publisher's grants writes nothing; a lost release race
  writes nothing. Publishing, asking for approval and discarding name each
  draft with the version the person saw, checked inside the write: if one was
  stored again since, or is gone (which only discarding accepts), nothing is
  written (tested). So a publish holds only the versions the person's window
  showed. Saving sends the text the person saw instead: if the entry says
  something else now, nothing is written and they get both texts. What they
  saw is only compared, never stored. An import has no such text, so it leaves
  out entries that someone else has a different draft of (tested).
  Approving needs the same coverage; asking for changes needs
  coverage of the requested changes. Coverage counts every layer a change
  writes, including its earlier entry's.
  Grants name a project, a content source and a locale, each allowing `*`.
  Only source `*` covers a project's own layers and the shared layers, so a
  grant for one source can't publish a sibling source, its project's layers
  or project settings. Pinning a source, or moving its pin, needs a grant for
  that source (or source `*`) with locale `*`; a grant for the All-locales
  layer is not enough. The grant `*` is never the same as the
  project-wide source value `all`, which grants can't name, and a specific
  source needs a specific project. Deleting a project or a source, or
  removing a locale from a project or one source, deletes the published
  entries, review flags, drafts and model settings in that part in the same
  publish, and closes the pending requests entirely inside it with a reason.
  The publisher needs grants for those entries and settings and for the
  closed requests' changes, as for sending them back. A pending request that
  also changes something outside the removed part refuses the publish until
  it's withdrawn or sent back. The server keeps deleted source and project
  ids retired so they can't be reused; grants naming them stay stored but
  cover nothing, and only all-project grants still reach entries an earlier
  project deletion left behind. Drafts and requests can't add entries in a
  locale their project or source doesn't use, so a removed locale comes back
  empty. A request stores a fingerprint of what it would publish, including
  what it removes. Approval recomputes it against the current state, and if
  inherited entries or what it removes changed, it writes nothing until the
  approver confirms the new fingerprint. A direct publish is refused without
  the fingerprint of its preview.
  A preview shows what a publish would do to anyone signed in,
  who can read all of it already, and writes nothing. The publish never relies
  on it: it checks grants, conflicts and blocking requests itself, and refuses
  the preview's fingerprint once someone published, a draft changed or a
  removal affects something else (tested). A draft, request or model setting that lands in the removed
  part after the publish read them fails the whole write, and a draft or
  request checked before a publish that lands ahead of its write is refused
  (tested).
  The requested edits are never rewritten, and a draft of the same entry in
  another layer is left as it was, so it conflicts instead of moving the
  approved entry.
  Review flags are written only by the server, inside a publish. Keeping a
  flagged entry changes no bundle, so it applies at once, but only for people
  whose grants cover that entry's layer (project, source and locale, with
  retired sources covering nothing), and only for the flag they were shown.
  Inflection rules change matching for every project, so publishing or
  approving them needs a grant covering the shared layer for all locales
  (project `shared` or `*`, source `*`, locale `*` or `global`); the server caps their size
  so a bundle can't make glossary matching slow. A service account can only
  ask for them, with a `glossary:draft` grant on that same layer.
  A service account with `glossary:draft` only submits approval requests,
  built from the published state and never from or into the shared draft.
  Its grants must cover every layer each change writes, checked before
  anything else, so a refused item names no layer and doesn't reveal whether
  an entry exists. It withdraws only its own pending requests, and asking it
  for changes closes the request without drafting anything. It can have at
  most 20 requests that are pending or less than an hour old, checked inside
  the insert, because every workspace read lists them. That list holds only
  each request's note, number of changes and layers, so large requests can't
  make the app too big to load.
- Anyone signed in can save drafts. Publishing all of them at once holds them all
  in memory, and the overview reads the version of each, so all drafts together
  are limited to 10 MB as stored, counted inside the write
  so saves at the same moment can't pass it together. Whatever would add more is
  refused whole: saves, deletions, imports, and requests whose changes would go
  back to the drafts, which stay pending. Discarding, publishing and approving
  always work, so a full draft can be cleared (tested). Published entries,
  which need a publisher, have no limit.
- A pending request's changes open for everyone signed in, with or without
  grants, the same people who see the drafts. Service accounts and signed-out
  callers get the same 401 whether or not the request exists (tested). The same
  holds for the routes that give the publish window the drafts (tested).

Tests: [EmDash batch](../packages/emdash/tests/batch.test.ts),
[EmDash entry](../packages/emdash/tests/translate-entry.test.ts),
[Constellation server](../packages/constellation/tests/server.test.ts),
[Constellation removals](../packages/constellation/tests/removal.test.ts).

### Model settings (Constellation)

- The deployment's `models` option owns the models people may choose and the
  limits (output tokens, temperature, timeouts); a bad option stops the app at
  startup. No route adds a model the deployment doesn't offer (one a layer
  already stores may stay, but requests using it fail) or accepts a provider
  or a credential, and no setting or request passes a limit.
- Changing a layer's model settings needs the same publish grant as
  publishing to that layer, including retired sources covering nothing, and a
  signed-in person: service accounts can't reach the route. It applies at once, without drafts or approval, and is recorded in activity.
  It creates no release and never changes a bundle.
- A layer's allowed models may only narrow what the layers below it allow,
  and the effective list is the intersection of every layer's, so a
  source-only grant can't widen its project's list. An edit that would leave
  another project, source or locale with a chain outside its allowed list, no
  model, or a temperature its model refuses is rejected with what breaks.
- A settings write is checked against the last publish and the last settings
  change it read; if either moved, it writes nothing, so settings never
  outlive the project, source or locale a publish removed. A publish removing
  one deletes its settings in the same write, as part of what it confirms;
  shared settings for a locale no project uses stay stored and can only be
  reset.
- The resolver never substitutes a model: an explicit model outside the
  effective list, a chain model the deployment no longer offers, or a
  temperature for a model that refuses it is an error. A stored value above
  a limit the deployment lowered later is ignored in favour of the next
  layer's. A translation request may name a model from the effective list and
  set limits within the deployment's. Stored settings that it uses and that
  don't work refuse it before any call.

- Model prices only feed cost estimates and the Models screen; nothing is
  allowed, refused or charged by them. Setting one on the Models screen, or
  reading the sources again, takes publish rights on Shared · all locales and is
  recorded in activity. Service accounts can do neither. Such a read starts at
  most once a minute, counting the daily one, never changes a price set on the
  screen, and answers with the names of the sources that failed, never their
  words.

- Prices are read from the Workers AI catalog or models.dev. Only the operator
  picks the sources. models.dev is off by default, has a fixed HTTPS address,
  may not redirect and is cut off at 12 MB. It is sent no key, text or setting;
  from a Worker, the platform adds the zone's name (`CF-Worker`). Only three
  numbers per model are kept, checked for range, and a source's error text isn't
  logged. A wrong price there makes a wrong estimate. Only a successful answer
  to a signed-in person loading the web app's state, or to a service account's
  translation, can start the daily refresh. The database lets one start per day,
  or per hour after a failure, for each set of models and sources an app is
  deployed with.

Tests: [model settings](../packages/constellation/tests/models.test.ts),
[routes](../packages/constellation/tests/model-settings-server.test.ts),
[prices](../packages/constellation/tests/model-prices.test.ts).

### Translation requests (Constellation)

`POST /api/v1/translate` spends the deployment's AI budget. It is off until
the deployment sets `translator`. The generated apps set it only when the
operator names a provider: `AI_PROVIDER` in the Node app's environment, or in
the Workers app `AI_PROVIDER` with the `AI` binding. A credential lying in the
environment alone turns nothing on. The Node app's credentials are read from
its environment at startup, and a missing one stops it, naming the setting and
no value.

- **Order:** the credential, then the request itself, then the project and
  source, then the target locales, and only then anything that depends on
  stored settings, so a refusal doesn't reveal what exists. Every target needs
  `translate` for exactly that project, source and locale, or the whole
  request is refused. All refusals come before the first provider call.
- **One state per request:** settings, grants and the release are each read
  once. A publish, a new pin or a revoked grant that lands later doesn't
  change a request already running.
- **The glossary's text** (which entry a translation missed) is answered only
  to an account that also has `glossary:read` on that source; others get a
  fixed code and message. **`translate` is not a secrecy boundary for the
  glossary:** the caller picks the text, and the reply holds the preferred
  translations by design. Someone who may translate can collect the glossary
  term by term, or ask the model for its instructions in the text.
- **Provider errors** reach neither the answer nor the log: only a fixed kind
  and the HTTP status do. Of an error `translator` throws, during a request or
  `GET /ready`, only the class name and the model id are logged, never the
  message. The generated Workers app prints which setting is missing itself,
  from setting names only.
  A failed text gives the caller's own words back, or is left out of a catalog.
- **The log record** holds ids, counts, codes, model ids and the language of
  the text, never the text, a translation, a hint, a key or path, a glossary
  entry or a full locale tag a caller made up.
- **Calls:** at most four at once per request, and at most three per batch of
  texts, five with more than two models. A call the provider refused for
  good is not repeated. A request that is cancelled, or crashes in one locale,
  sends no more calls and is logged at once, with the running ones counted and
  their cost unknown. The host has to report that the caller left: `nodeHandler`
  does when the connection closes, and Workers do from compatibility date
  2026-11-17 or with `enable_request_signal`.
- **Time:** a request has one time limit (`translationLimits.timeMs`, 50 seconds
  by default). Running calls are cut off 5 seconds before it, none starts in the
  second before that, and a caller can't change it. The time starts before the
  sign-in and bounds every wait: for the sign-in, the body, storage and models.
  When it runs out during a wait before the first call, the answer is a `504`
  with a fixed text, the same for every step, and no call follows. A query that
  still runs can't be stopped, but its result isn't used. The time doesn't bound the app's own
  work on the text or, on Node, the upload before it, which ends with Node's own
  `requestTimeout`. No other route has a time limit of its own.
- **Not limited yet (code only):** requests per account, spending, and the calls
  of all requests together. A `translate` key is a key to the provider's bill.
- **Style rule patterns** are regular expressions that publishers write and
  that run on the caller's text without a time limit (code only). A slow
  pattern together with a long text can hold up the app. Publishers are
  trusted with that for now.
- **Reserved lines:** a line of the form `@@…@@` separates segments in the
  prompt. A text with one of its own request's markers is refused. A reply with
  such a line that the prompt didn't have, or had less often, is discarded, and
  a translation must keep its own text's, so none can move or drop text. So is
  a reply that would lose a code fence of the text.
- **What a model may change in a document** is the wording of the selected
  texts. In Markdown and MDX each translation must have the same links, code,
  HTML, expressions and components as its source, in any order, so a model
  can't add a script or a link; the words around them aren't checked. The whole
  document is then read again and compared with what was sent, and is left out
  when anything else differs. In JSON, YAML, TOML and catalogs a translation is
  only ever a text value: whether HTML in it is safe to show is up to the site.
- **Hints** are the caller's own text. They are cut to one line and sent as
  quoted JSON notes, so they can't pose as a marker or a heading of the prompt.
  They can still influence the translation, like the content itself.
- **Instructions and the document note** are the caller's own text too, at most
  2,000 and 4,000 characters. Instructions are sent as one quoted line. The note
  is on one line but not quoted, so it can read like a heading or a marker, which
  changes only that caller's own request: replies are never read from the prompt.
  The prompt lets instructions win over the project context, style rules and
  additional notes, of which Constellation sends only style rules. They never win
  over placeholders, preferred translations or Do not translate, and the checks
  on each translation ignore them. The model may ignore the prompt: someone who can write
  them can ask for the rest of the prompt, style rules included. Neither
  reaches the log or an error, and the answer holds one only if the model repeats
  it in a translation.
- **A named model** must be allowed by the stored settings for every target
  locale. The refusal reads the same for a model that isn't allowed and one the
  installation doesn't have, and only the answer names it, never the log.
  `maxTokens`, temperature and timeouts stay within the deployment's limits.
- **YAML** is refused when it contains itself, or has a value that can't be
  written back as it was.
- **Size:** the body, the texts, the texts and bytes times the locales, the
  values, the nesting and the estimated input tokens have limits
  (`translationLimits`), all checked before the first paid call. They hold for
  one request; an account's total isn't limited.
- **Slow content** is refused before it is parsed. The Markdown parser takes
  time that grows with the square of a paragraph's length, and MDX reads code
  again at every `}`, so
  [`markdown-size.ts`](../packages/constellation/src/translation/markdown-size.ts)
  estimates that time in one pass. Whatever it can't tell apart for sure counts
  as one paragraph or as code. A document is read again for each locale, to
  check its result, so the limit holds for all of that together. Each text is
  also read alone, which isn't counted. A model's replies have a limit of the
  same kind for what they cost beyond three times their sources, and outside
  code blocks a document has at most 100,000 characters. This is an estimate,
  not a proof: in a random search over about 120,000 documents, the slowest
  accepted request (100 KB of MDX with `~~~&#!\\` over and over, into 30
  locales) held up the app for 6.9 seconds in all, and the slowest invalid MDX
  for 3.3 seconds before it was refused. Slower ones may exist. Only accounts
  with `translate` can send them.
  Keys in data have a limit too, because each is part of the path of every text
  below it, and so have these paths times the locales, because each locale's
  errors repeat them. The largest answer measured was 17 MB.
- **Repeated requests:** with an `Idempotency-Key`, a request's answer is
  stored and given again to the same service account for the same request. Of
  several at once, one runs: one database statement decides. The account's
  rights are checked before each repeat, on the project and source the first
  request ran in, and glossary entries are left out again for an account
  without `glossary:read`, by listing what it may see. A request that lost its
  key, because it ran past its time limit and another took over, can't change
  the other's answer. A crash or a failed save keeps the key locked until 10
  seconds after the time limit; then one repeat runs and is paid for again.
- **Stored text:** the answer holds translations, the parts of the content that
  weren't translated, and the glossary entries that were missed. It is kept for
  one hour by default (`translationLimits.replayMs`, up to 30 days) in the
  database, not encrypted, so whoever can read the database can read it. After
  that nobody gets it through the API, and later requests with a key that run a
  translation delete it. Copies last longer: up to 30 days in D1's own history,
  and possibly longer in the database file and the backups of a Node app. A
  request without the header stores nothing.
- **The key and the request** are stored only as SHA-256 hashes, and the
  request's hash includes the key. With a random key, a leaked database can't
  confirm a guess of a short text; with a guessable one, such as `order-1`, it
  can. The key reaches neither the log nor an error.
- **Stored answers have a limit together,** 100 MB for the whole installation
  by default (`translationLimits.replayBytes`), so they can't fill the database,
  which would stop drafts and publishing too. One has at most 1.9 MB. A larger
  one, such as the 17 MB above, or one that finds no room is delivered but not
  kept: only a mark, so that a repeat is refused and not paid for again without
  anyone knowing. The statement that saves an answer also counts the others, so
  saves at the same moment can't pass the limit together. Expired answers don't
  count, but take space until later requests delete them.
- **One account can use up that room** (code only). The new answers of all
  others can't be repeated then, until older ones expire. About 50 of the
  largest answers are enough, and they are cheap to make: a big file with one
  selected text needs only one short model call per locale. A mark takes less
  than 1 KB and isn't limited. An account can also find out how much room is
  left, and so how much others store, but not what. Only accounts with
  `translate` can do this, and disabling the account stops it.
- **Requests with a key use up D1's daily reads** (code only). Each save reads
  one small row for every key in use. On the Workers Free plan, about 450 such
  requests an hour, all day, spend the 5 million rows a day on that alone. D1
  then refuses every query until the next day, so drafts and publishing stop
  too. The paid plan has no such daily limit.

Tests: [translating text](../packages/constellation/tests/translate-text.test.ts),
[request checks](../packages/constellation/tests/translation.test.ts),
[repeated requests](../packages/constellation/tests/translate-replay.test.ts).

### Background translation jobs (Constellation)

Only their storage exists. No route makes, shows or cancels a job and nothing
runs one, so an installation holds none yet. This says what the storage
guarantees, and what the routes and the worker have to add.

- **In the database:** ids, the project, source and target locales, the state,
  counts, error codes and their messages, dates, who submitted the job and the
  id of the credential used. It holds no text, no name of a text and no glossary
  entry, as long as the worker takes the messages from the fixed ones that a
  translation request answers with: the storage keeps what it is given. An
  `Idempotency-Key` is stored only as the two hashes that a translation
  request's key has. The hash that says which texts the content was split into,
  and the names of files, which are hashes of what they hold, each include a
  random value that isn't in the database, so neither can confirm a guess of a
  short text.
- **In files,** under `jobs/{id}/` in the bucket or directory that also has the
  releases, not encrypted: the request with its content and instructions, the
  settings the job was accepted with, saved progress and the results. Progress
  can hold a provider's own words about a failed text, and progress and results
  the glossary entries that were missed. Whoever can read the bucket or the
  directory can read them all.
- **No credential is stored.** What is written of the settings is a fixed list
  of fields, so another one, such as a key, is dropped.
- **Who may read a job (not enforced yet, no route exists):** the person or
  service account that submitted it, whichever of its keys is used; admins;
  and service accounts with `jobs:read` for its project, source and locale,
  texts included, or with `jobs:manage`, without its texts. No grant can hold
  these two permissions until routes check them. The storage checks nobody's
  rights. A route must, and must leave out `details` for an account without
  `glossary:read`, as a translation request does.
- **How long:** the texts can't be read from 7 days after the job ended, or
  the time its request chose, at most 30 days unless the deployment allows
  more. The job itself and its key last 30 days by default, never shorter than
  its texts and at least an hour. A regular sweep deletes both, and after a day what
  was sent for a job that was never accepted. It only ever deletes inside
  `jobs/{id}/`, so no release and no other file. Copies in backups and in D1's
  own history last longer, as they do for stored answers.
- **What isn't covered (code only):** the time starts when a job ends, so the
  texts of a job that nothing finishes stay. The worker has to finish every
  job once its deadline, 24 hours after acceptance by default, has passed. The
  number and size of all jobs together have no limit yet. Should storing what
  was sent take over a day, and the app stop right after it, that file stays.
- **Two workers:** a locale belongs to one worker for a limited time. After
  that, whether or not another has taken it over, none of its writes count: one
  database statement decides. A worker that is late is refused before it stores
  a file. One whose time runs out while it stores one leaves a file that nobody
  reads and that can't change a file in use, and it goes with its job at the
  latest.
- **After an update:** every file has the version of its shape. One of another
  version, older or newer, is refused and never guessed at. A job knows which
  texts its content was split into, so a worker that splits it another way stops.

Tests: [storage](../packages/constellation/tests/scenarios/job-storage.ts),
[failures](../packages/constellation/tests/scenarios/job-failures.ts),
[answers, limits and permissions](../packages/constellation/tests/job-contract.test.ts).

### Identity and tokens (Constellation)

The deployment picks one identity: Cloudflare Access (`access()`), the
built-in passkey sign-in (`passkeys()`), or a header from a sign-in proxy
(`trustedHeader()`, see assumption 3).

- `/api/` requests without an identity get 401. An identity with a blank email
  (empty or only whitespace) counts as none there, and blank `admins` entries are
  ignored. The Access adapter checks the
  JWT signature, issuer, audience (one of the configured AUD tags) and expiry.
  A JWT with an email is a person; one with an empty `sub` and a service token
  Client ID (32 hex characters, then `.access`) in `common_name`, as Access
  signs for a service token, is a machine identity; other names never are.
  Raw service-token headers without a verified JWT count for nothing.
- **Who can read what:** everyone signed in can read every glossary, draft and
  approval request, also closed ones; grants only limit publishing. `GET
  /api/workspace` holds the caller's own name and email and nothing about other
  people, grants, service accounts, credentials, releases or activity. The
  languages it gives for each content source are configuration, not
  permissions: every translation, save and publish makes its own checks. `GET
  /api/glossary` names only the people who made the drafts it sends. Its
  `access` is a hint for the screen, from the same check as a publish; every
  write checks again.
  ([tests](../packages/constellation/tests/scenarios/screen-reads.ts))
- `POST` bodies must be JSON. For a defined operation that asks for sign-in,
  shared code parses the body after sign-in and before the handler, and a
  definition can't leave the check out by accident. The Node host may have
  received the body before that.
- **Sign-in per operation:** every route is defined in `src/server/operations/`
  and names who may call it (a person, a service account or anyone), checked
  before its handler runs. Admin rights are checked in the handler. Without
  `passkeys()` the routes under `/api/auth/` don't exist and answer 404. No
  sign-in depends on a path pattern. One without that rule doesn't compile, and
  answers nobody. Its `audience` only picks the API document that lists it.
  ([tests](../packages/constellation/tests/operations.test.ts))
- **Open checks:** `GET /health` answers without touching storage. `GET
  /ready` reads the database and the snapshot store on every call, asks
  `translator` for every offered model, makes no model call and answers only
  ready or not; which check failed goes to the log.
  Neither is rate-limited (code only), and a sign-in proxy may still block
  both.
- **Open API description:** `GET /api/v1/openapi.json` needs no credential
  and reads no storage. It is built from code alone: no project, locale, model,
  host or configured limit. The web app's own document,
  `workspace-openapi.json`, is never served.
  ([tests](../packages/constellation/tests/scenarios/openapi.ts))
- **Request IDs and logs:** the server makes every request ID and ignores a
  caller's. Each request logs one record with the route's shape, never its
  path, and no body, query string, header, key or email address. An unexpected
  error adds its name, message, stack and cause, with addresses and long key-like
  strings masked in the message; that masking is a safety net, not a proof that a storage or
  host error's message holds no content (code only).
- **Size of the database:** only admins get it, and the maximum, in state and
  the overview.
  When there is no room left to save something, every signed-in person is told
  so with a `507` and no numbers, since anyone signed in can save drafts. Service accounts and
  signed-out callers get the same 500 as for any other unexpected error. The
  database's own error goes to the log. The warning in the log holds only the
  two numbers. On a full database, requests go on without the records of when a
  key was last used, which release was fetched and who visited first; every
  check of keys, accounts and grants still runs, and the request's log record
  has the error. A translation request with an `Idempotency-Key` stops before
  any paid call instead, since its key can't be stored.
- **Service accounts** call `/glossaries/*` and `/api/v1/*` (all but the API
  description) with a
  credential: an API key sent as `Authorization: Bearer`, or a machine
  identity the deployment's `identity` verified and an admin linked to the
  account. Those paths take no person's sign-in, and the workspace endpoints
  never read a bearer token and refuse machine identities. When an
  `Authorization` header is present, only its key counts, never a fallback to
  the machine identity. A missing, unknown, expired or revoked credential, an
  unlinked identity and a disabled account get the same 401 before any other
  check. Keys are `cst_` plus 32 random bytes, checked for that shape before
  any lookup, stored as SHA-256 hashes, shown once, and never in state.
  Admins add, link and revoke credentials; credentials and accounts are never
  deleted, and an account can hold several keys so rotation needs no downtime.
  A machine identity links to one account at a time. Activity records which
  credential each machine action used; last use is recorded at most once a
  minute. A person whose identity starts with `service-account:` is refused,
  so nobody can act as an account.
  Names are free text, so a person can pick one that reads like an account's;
  activity rows and request cards mark service accounts by who acted, never by
  name, and that mark is the one to trust. A call already past the credential
  check when its account is disabled or its credential revoked may still finish
  (code only).
- **Permissions:** each account grant names a scope like a person's grant and
  lists `translate`, `glossary:read`, `glossary:draft` or `usage:read`; a
  check counts only grants listing that permission, so `translate` never
  reads or drafts glossaries. `glossary:read` and `usage:read` need locale
  `*`. A bundle needs `glossary:read` on exactly its project and source, and
  a source the account can't read answers like one that doesn't exist.
  Grants naming a deleted project or a deleted source stay stored but cover
  nothing, for every permission, as for people; a deleted project's id can't
  be used again. Also as for people, only an all-projects `glossary:draft`
  grant still reaches entries an earlier project deletion left behind, and
  only to ask to delete them.
- **Bundles** have exactly two path segments, `/glossaries/{project}/{source}`.
  A deleted source answers 410 only to an account whose grants covered it
  before it was deleted (checked as if nothing were deleted); everyone else
  gets the 404 of a source that never existed, so a 410 tells nobody about a
  source outside their grants. Releases, pins and snapshots are keyed by
  project and source, so identically named sources in two projects never
  share a release or a snapshot. Pins are set by people only.
- **Passkeys:** a passkey response must match the configured origin (not
  cross-origin), the rpId hash, user presence and the stored public key
  (ES256 or RS256), and its counter must move forward. A new passkey's ID
  must match its authenticator data.
- **Challenges** expire after 5 minutes and work once, for the purpose they
  were started for: setup, a sign-in link, a recovery link or sign-in. Open
  challenges are capped per purpose. One is used up once the answer names it
  and comes from the right address, also when a later check refuses.
- **Refusals before sign-in** have a code that says no more than their status
  and words: two with the same words have the same code. A passkey that isn't
  registered and one whose signature is wrong answer differently, in code as in
  words, but only to whoever knows the passkey's random ID. A failure of the
  database has no code, no cookie and no detail. No link, challenge, session,
  key or signature reaches the log, an error, an activity entry or an API
  document.
  ([tests](../packages/constellation/tests/scenarios/sign-in.ts))
- **First setup** is open only while nobody has a passkey, and only for an
  email in `admins`. The email is not verified (assumption 3). Two setups or
  one link used twice can't both succeed.
- **Sign-in links** are made by admins for anyone, or by a signed-in person
  for themselves. They work once and expire after 7 days.
- **Sessions** last 30 days in an `HttpOnly`, `SameSite=Lax` cookie, with
  the `__Host-` prefix on HTTPS. Session and link tokens are stored as
  SHA-256 hashes.
- **Removing access** deletes the person's passkeys, sessions, sign-in and recovery links and
  clears their grants. It refuses to remove yourself, and can't leave nobody
  with a passkey, which would reopen setup.
- **Operator recovery (Node only)** has no web route. The
  `polystella-constellation recover` command needs shell access to the
  server's data directory, refuses unless stdin and stdout are a terminal
  (no override), and only accepts an email in `admins`. Its link works once,
  for 1 hour, and is stored as a hash in its own table, so it can't stand in
  for a sign-in link or the reverse. Making one cancels that admin's earlier
  recovery links and nothing else. Using one adds the new passkey and, in the
  same write, deletes that admin's other passkeys, sessions and sign-in links;
  a failed or superseded attempt changes nothing. Activity entries record the
  link being made and used, never the link or its hash.
- A new **session** is only written while the passkey that signed in still
  exists, and a registration naming an existing passkey is refused. A
  request already past sign-in when access is removed or recovered may still
  finish its write (code only); every later request gets 401.
- **Origins:** `passkeys()` refuses origins other than HTTPS or
  `http://localhost`. The Node handler builds request URLs from the configured
  origin, never the `Host` header. It refuses absolute-form targets, caps
  bodies and keeps static files inside the web app's directory.
- **API reference:** `/reference/` is static pages on the app's own address
  whose **Try it** takes a service account key; whoever can open the web app
  can read them (behind Access, signed-in people; with passkeys, anyone) unless
  the deployment turns them off. Their content security policy lets them load
  from and call only that address, and the browser keeps the key only with
  **Remember in this tab**, and other field values, such as text to translate,
  in the tab. Both hosts stop other pages framing the app (on Workers through
  `_headers`). The [package check](../scripts/check-packages.mjs) fails if a
  packed page has no policy.

Tests: [server](../packages/constellation/tests/server.test.ts),
[Access](../packages/constellation/tests/cloudflare.test.ts),
[passkeys](../packages/constellation/tests/passkeys.test.ts),
[sign-in refusals](../packages/constellation/tests/scenarios/sign-in.ts),
[request log](../packages/constellation/tests/request-log.test.ts),
[size of the database](../packages/constellation/tests/database-size.test.ts),
[Node handler](../packages/constellation/tests/node-http.test.ts),
[grants](../packages/constellation/tests/merge.test.ts),
[approval previews](../packages/constellation/tests/preview.test.ts).

## Code-only observations

- Astro's runtime virtual module carries locale and routing settings, not
  credentials ([`index.ts`](../packages/astro/src/index.ts)).
- Astro overrides replace AI output and are not written to R2.
- Constellation releases and snapshots are only inserted; no code path updates
  or deletes them. Service account keys are stored as a SHA-256 hash and returned once.

## Data handling

Observed behaviour, not retention guarantees:

- Source text, glossary terms and instructions are sent to the configured AI
  provider.
- EmDash tries to delete batch jobs older than 30 days, a few at a time, when
  the jobs list loads (tested). Debug traces are returned only to
  administrators (tested) and are not stored server-side (code only).
- Astro prunes old variants only for the source and locale pairs a build
  touched, and only on writing builds with `r2.keepLastN` enabled (code only).
- Constellation has no deletion path for releases, snapshots, requests,
  activity, people or service accounts (code only). Deleting a project or
  source, or removing a locale, deletes that part's published entries, review
  flags, drafts and model settings, and a deleted source's pin and fetch
  record; its releases, requests (closed, not deleted) and activity stay
  (tested). Removing someone's access, or a successful
  operator recovery, deletes that person's passkeys, sessions and sign-in
  links (tested). Expired sessions, links and challenges are deleted when new
  ones are created (code only). How long
  [background jobs](#background-translation-jobs-constellation) are kept has its
  own section.

## Assumptions

1. **EmDash roles.** EmDash maps plugin permissions such as `plugins:manage`
   and `content:edit_any` to roles and authenticates tokens. This repository
   does not define that mapping.
2. **Local builds are read-only.** This depends on consumer config:
   `r2.readOnly` defaults to `false`, and the `polystella translate` CLI writes
   to its branch's prefix.
3. **Constellation sign-in** is a deployment choice. The `admins` list is
   always a deployment setting.
   - **Workers** ([template](../packages/constellation/template/workers/)):
     Cloudflare Access policy, the `/glossaries/*` and `/api/v1/*` bypasses
     (they cover the two-segment bundle paths) and the `DEV_EMAIL` localhost
     rule. Only those two paths bypass Access for machines, and the service
     account key is their only guard; every other `/api/*` path stays behind
     Access. Access doesn't log bypassed requests, and the app's activity (a
     bundle fetch only when it brings a newer release) and each key's last use
     (at most once a minute) aren't a log of every key request. The app's
     request record is one for each request that reaches it, naming the service
     account but not the key; keeping those records is up to the deployment.
     To accept Access service tokens on those paths too, a second Access
     application covers them with a Service Auth policy listed above a Bypass
     policy, since Access checks those in order; `ACCESS_AUD` then lists both
     applications' AUD tags.
   - **Node** ([template](../packages/constellation/template/node/)):
     built-in passkeys by default, or Access behind Cloudflare Tunnel with
     the same two bypasses. HTTPS comes from a reverse proxy; the app listens
     on loopback by default.
     `ORIGIN` must be the address people open.
   - **First setup** goes to whoever first finishes it with an email in
     `admins`, which is not verified. The operator has to finish setup
     before sharing the address.
   - **Lockout:** if no admin can sign in, the operator recovers one with the
     `recover` command on the server (Node only). This trusts whoever has a
     shell there, and the private channel the operator uses to send the
     link. On Workers with Access, the identity provider handles recovery.
   - **`trustedHeader()`** is safe only when nothing reaches the app around
     the proxy and the proxy replaces the header on every path, including
     the `/glossaries/*` and `/api/v1/*` bypasses.
4. **Constellation CSRF** relies on the JSON content type and the cookie
   behaviour of Access or the passkey session (`SameSite=Lax`); there is no
   `Origin` check.
5. **Constellation collaboration.** Full read access for signed-in people, a
   shared draft and self-approval are intended.
6. **Release integrity** relies on storage access control; snapshots carry no
   hash or signature.
7. **Rendering.** PolyStella does not sanitize translated text as HTML. Astro
   or EmDash render it the same way as source text.
8. **Sign-in rate limits.** Constellation caps open passkey challenges but
   doesn't limit each caller; on the open internet the deployment
   rate-limits `/api/auth/*` (a WAF rule or the reverse proxy).
9. **Build report.** `dist/i18n-r2-report.json` holds paths, keys, models and
   errors, and is public on a static deploy unless excluded.

## Offline checks

After `pnpm install`, package tests use fakes, fixtures and local SQLite:

```sh
pnpm test
pnpm typecheck
```

For one package, run `pnpm --filter <package> exec vitest run <file>` after
building Core (and `build:lib` for Constellation). `pnpm check:packages`,
`pnpm audit:prod` and the [Semgrep](../.github/workflows/semgrep.yml) workflow
need registry access. Do not contact real AI providers, R2 buckets, Access
teams or deployed sites to demonstrate a finding.

## Reporting

Follow [`SECURITY.md`](../SECURITY.md).
