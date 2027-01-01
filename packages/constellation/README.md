# @cloudflare/polystella-constellation

Constellation is a central place where teams manage the glossaries of many PolyStella projects: style rules, Do not translate lists, preferred translations, and notes for people. They edit shared drafts, publish them as numbered releases, and each content source's build fetches **one bundle with every locale** in a single request.

> **Status:** private and in development. Not published to npm yet.

> **Test installations start fresh.** Constellation's "site" is now a "project", and every layer now names a content source, in the API and stored data. The migrations add or rename tables and columns but do not convert stored entries, so an installation made before these changes must be recreated (for the dev playground, delete `packages/constellation/.data/`). The same goes for one that stored Do not translate removals: they are now off markers, and an old removal would load as an added term. It goes for the matching flags too: entries now store PolyStella's `ignoreCase`, `inflections` and `warnOnly`, and entries saved with the earlier switches are not converted. Project access tokens and service accounts' single tokens are gone too: builds need a service account key.

## How it works

Every entry lives in a **layer**. A project holds one or more **content sources**, such as its help center and its mobile app. A view of a source and locale merges six layers, highest priority first. For the same rule, the narrower scope wins first, then the locale within that scope:

| Layer                 | Example                   | Applies to                    |
| :-------------------- | :------------------------ | :---------------------------- |
| Source · locale       | Bookshop · Mobile · fr-FR | One source, one language      |
| Source · all locales  | Bookshop · Mobile         | One source, every language    |
| Project · locale      | Bookshop · fr-FR          | One project, one language     |
| Project · all locales | Bookshop                  | One project, every language   |
| Shared · locale       | Shared · fr-FR            | Every project, one language   |
| Global                | Global                    | Every project, every language |

So if Bookshop asks for formal French but its Mobile source asks for a casual tone in every language, French mobile labels are casual, unless Mobile's own French layer says otherwise.

- **Rules** are matched by `ruleId`; a higher layer replaces a lower one. The model gets them in the order they were added: a rule keeps the place of its first version in those six layers, and rules outside them, such as those of other projects, never move it. A rule can be sent always, only when the text contains some terms, or only when it matches a pattern. Patterns are JavaScript regular expressions that run with no flags, exactly as PolyStella runs them, so they are case-sensitive. Add `[Aa]`-style classes to match both cases.
- **Do not translate** lists add up from Global upwards. A higher layer's entry replaces the inherited entries it overlaps, so adding a term again with other Matching settings changes them for that layer. Two entries in one layer both stay.
- **Preferred translations** belong to a locale; a higher layer replaces a lower one, and a preferred translation beats Do not translate. An entry can hold several equally approved translations.

**Matching.** Both lists share PolyStella's three switches, kept under a collapsed **Matching** section on each entry. Capitalisation and other forms are off unless turned on: **Ignore capitalisation** (`ignoreCase`), **Match other forms** (`inflections`, from the source language's inflection rules) and **Warn instead of retrying** (`warnOnly`, which follows Match other forms until it is set). The first two switches show a live example for the entry, computed with PolyStella's own matcher, so the editor can't drift from what the build does; warn-only explains what it does for the entry instead. The examples use the draft's inflection rules for the source locale of the content source, or of the project in its own layers; in shared layers, the source locale every project shares, or English.

**Inflection rules.** The **Inflection rules** tab manages PolyStella's inflection rules per language (`en`, not `en-US`), in the shared layer only: **Suffix rules** replace a word ending, and **Whole-word rules** list forms of one word. A language starts from PolyStella's built-in rules; each list it sets replaces the built-in one, as in PolyStella's `inflectionRules` option, and turning **Use built-in** back on keeps the hidden list until you save. Publishing rules, or approving a request for them, needs a grant on Shared · all locales. The publish and approval screens list a rules change under each source and locale whose matching it changes. To keep matching fast, a language has at most 60 suffix rules and 1,000 groups of up to 8 words, each word in one group. Each ending, replacement and word has at most 30 characters, and one language's rules at most 100,000 characters in total, as stored. Every project sets its **source locale**, which picks the rules that find terms in its text; a content source can [set its own](#content-settings). A project saved before source locales existed keeps releasing, but must set one before its other settings can change; until then a rules change to any language its bundle carries moves its inflected locales.

**Reading a list.** Each list shows what applies in the chosen layer as plain rows, with **Needs review** and **Unpublished** markers where someone has to act. **Show details**, remembered per person in that browser, adds where each entry comes from, dimmed rows that are turned off, and small icons for matching switches that differ from the default. Opening an entry shows its value, state and actions first; **Why this value?** lists the layers behind it, and at project and shared level **Where this ends up** says what each content source gets in the chosen locale.

- **READMEs** ("For Humans") are notes for the team. They are never sent to the model.
- A project can switch off any shared list and start from nothing. Its project and source layers can still turn single shared entries back on.

**Entry states.** Any layer below Global can turn an inherited rule, Do not translate entry or preferred translation off, or back on, without copying it. The marker stores only the link (the rule's `ruleId`, or the text and Ignore capitalisation) and the state, so an entry turned on keeps following edits below it. The nearest real version applies unless an off sits above it with no on above that off; a layer's own version beats a marker in its own layer. An off never reaches the bundle.

**Review flags.** When a publish changes what an edited version or an off builds on, the server flags it for review in that same publish; an on just follows along and is never flagged. A flag says the parent changed, or that nothing below matches any more, for example after the parent's text changed. **Keep mine** clears the flag at once and needs a grant on the entry's layer, since it changes no bundle. **Use parent** deletes your version or off through the draft, like any other edit; publishing it, or a new edit of the entry, clears the flag.

**Content sources.** Every project has a `default` source, which can't be deleted, so a project with one source never has to think about sources. A source has a permanent id (letters, digits, `-` and `_`, up to 100) and a name you can change. Its locales are a subset of the project's; a source that doesn't choose any uses all of them, including ones added later. Sources are part of the project's settings, so adding, renaming or deleting one goes through the draft and publish like any other edit. Deleting a source deletes its published entries in the same publish, and its id can never be used again in that project, though another project may have a source with the same id and name. Deleting a whole project deletes all its entries and retires all its sources, and its id can't be used for a project again; a draft or request that would bring it back is refused. Removing a locale from a project deletes the project's entries for it in every source; removing it from one source deletes only that source's own, and the project's stay. Each of these first shows what publishing it removes: published entries, drafts, pending requests, review flags, [model settings](#model-settings), pins that keep serving a removed locale, grants that stop working, and who can publish it. Publishing discards the drafts in that part and closes the pending requests entirely inside it, saying why; a request that also changes something outside it blocks the publish until it's withdrawn or sent back. Release history, shared entries and other sources stay, and a removed locale starts empty if it's added back. Removing a source or locale that was never published only changes the draft. A source that picks its own locales picks at least one. Every source publishes its own bundle, with its own release numbers and pin (see [Bundles](#bundles)); deleting a source makes its bundle URLs answer `410 Gone` to the accounts that could read it, and its release history stays.

<a id="content-settings"></a>**Content settings.** Each content source can say what its content looks like, so a translation request can leave it out. These are defaults, not limits:

| Setting        | Values                                                           | When unset                                                   |
| :------------- | :--------------------------------------------------------------- | :----------------------------------------------------------- |
| Source locale  | A locale tag, such as `fr-FR`                                    | The project's source locale applies                          |
| Format         | `text`, `catalog`, `json`, `yaml`, `toml`, `markdown` or `mdx`   | No default                                                   |
| Fields         | PolyStella key paths, such as `products.*.name`, `**`, `["a.b"]` | No default; in Markdown and MDX, only the text is translated |
| Message syntax | `polystella` or `icu`                                            | PolyStella's default                                         |

Fields belong to `json`, `yaml`, `toml`, `markdown` and `mdx`, message syntax to `catalog`. In Markdown and MDX they name top-level fields of the YAML front matter, such as `title` or `tags`, each holding a string or a list of strings (in the other three formats a list needs `tags.*`); nested fields such as `seo.title` and wildcards are refused, because PolyStella would find nothing to translate there. Format, fields and message syntax never reach a bundle, so changing them makes no release. The source locale can: it picks the inflection rules the source's bundle holds, and it decides which preferred translations fit. They are written for one language, so a source written in another language than its project gets none from the project's and shared layers, only its own. A French source in an English project never uses “Basket → Warenkorb”, for example. Do not translate entries and style rules still apply, `en-GB` and `en-US` count as one language, and an **on** in the source's own layer brings a single entry back. Changing the project's source locale can turn entries off or on in the sources that set their own; the publish preview lists them per source. Shared lists record no language, so they count as written in the project's.

These settings are part of the project, like its list of sources. Publishing them needs a grant for the whole project's all-locales layer; a grant for one source isn't enough. A project is also one entry in the draft, so changes to two of its sources are published together, and of two requests that change the same project the second has to be redone once the first is published.

Edits go into a draft shared by the whole team. People publish the layers they have grants for and ask a publisher to approve the rest; approving needs the same grants as publishing. A grant names a project, a source and a locale, each of which can be `*`. Source `*` covers the project's own layers and every source in it; a grant for one source covers only that source's layers, never a sibling source's, the project's or the shared ones. A specific source needs a specific project, and the shared layers take only source `*`. Every change in a publish must be covered, including the entries a deletion removes and the requests it closes. A grant for a deleted source or project stays on the person's list but covers nothing; entries an earlier project deletion left behind can only be deleted with an all-projects grant. The publish and approval screens lead with what happens to each source; entry changes and pin warnings sit behind expanders. Approving recomputes that preview against what's published now: if inherited entries or what it removes changed, the approver sees the new result and confirms again (`confirm` on the approve route), and the requested edits stay as they were. A direct publish always sends the `fingerprint` of its [preview](#previewing-a-publish), and is refused without one. Each publish cuts a release for every content source whose output changed, and for no other: a locale's glossary changed, a locale was added or removed, or a README that reaches the source changed (a README-only release moves no locale version). Release numbers count per source; each language also has its own version per source that only moves when that language changes, so unrelated edits don't re-translate a source.

## Packages and subpaths

| Subpath            | Contents                                                                                                                                                                                                          |
| :----------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| root               | Types and pure logic: layers, merging, drafts, releases, bundles, matching examples, export and import formats. Web APIs only.                                                                                    |
| `/server`          | `createConstellation()`: the HTTP API and bundle endpoint as a `fetch(request)` handler, plus portable ports and adapters. `passkeys()`: built-in sign-in.                                                        |
| `/cloudflare`      | D1 database, R2 snapshot store and Cloudflare Access sign-in adapters.                                                                                                                                            |
| `/cloudflare/jobs` | For [sharing the AI's capacity](#sharing-the-ais-capacity): `CapacityObject`, the Durable Object that decides who may call the AI next, and `durableCapacity()`, which asks it. Loads only on Workers.            |
| `/node`            | SQLite (Node's built-in `node:sqlite`) and file snapshot adapters, and `nodeHandler()`, which serves the API and the app from `node:http`. `nodeCapacity()` is the same as `CapacityObject` for one Node process. |
| `dist/ui`          | The prebuilt web app and, under `reference/`, the [API reference](#api-reference). Serve it as static files next to the handler.                                                                                  |
| `template/`        | The apps `polystella-constellation init` writes: `workers/` and `node/`, plus files both share in `common/`.                                                                                                      |

The root, `/server`, `/cloudflare` and `/cloudflare/jobs` run on Workers without `nodejs_compat`. They depend on `@cloudflare/polystella-core`'s root, `/adapters`, `/catalog/translate` and `/providers` entrypoints, which are also Web-API-only, for the matching flags, bundle shape and matcher, key path checks, message syntaxes, model setting types, list prices and which models take a temperature.

## Running it

The quickest start is a generated app with a README that walks through setup and an example format to adapt. Pick where it runs:

```sh
# Cloudflare Workers: D1, R2 and Cloudflare Access
npx @cloudflare/polystella-constellation init my-glossary

# Any server with Node 24: a SQLite file, files on disk, and passkey sign-in
npx @cloudflare/polystella-constellation init my-glossary --target node
```

### Before it's on npm

The package isn't published yet, so `npx` and `npm install` can't fetch it. It also needs the `@cloudflare/polystella-core` in the same checkout, because the published one doesn't have everything Constellation uses yet. Until both are published, build them from a PolyStella checkout and install both from tarballs:

```sh
# In the PolyStella checkout: build Core first (Constellation builds against it), then pack both
pnpm install
pnpm build:internal
pnpm --filter @cloudflare/polystella-constellation build
pnpm --filter @cloudflare/polystella-core pack --pack-destination /tmp
pnpm --filter @cloudflare/polystella-constellation pack --pack-destination /tmp

# Generate the app: Workers by default, or add --target node
node packages/constellation/dist/node/cli.js init ~/my-glossary --target node

# In the app: keep both tarballs inside it, so the app can be copied to a server as is
cd ~/my-glossary
mkdir vendor && cp /tmp/cloudflare-polystella-core-*.tgz /tmp/cloudflare-polystella-constellation-*.tgz vendor/
npm install ./vendor/cloudflare-polystella-core-*.tgz ./vendor/cloudflare-polystella-constellation-*.tgz
```

`npm install` replaces the dependencies with `file:vendor/…tgz`, so later installs (including `npm install --omit=dev` on the server) use the tarball and don't need the checkout. The same steps work for a Workers app: leave out `--target node`.

To wire it up yourself, `createConstellation` needs four things:

- `db`: a SQL database (SQLite dialect). The schema migrates itself on the first request.
- `snapshots`: where release bundles are stored. Keys never change once a release points at them.
- `identity`: who sent a request: an external sign-in, or `passkeys()` (see [Sign-in](#sign-in)). Constellation stores people and their publish grants itself.
- `admins`: emails that can publish everywhere and manage people and service accounts.

Optionally, `models` lists the models people may choose for translation and their limits (see [Model settings](#model-settings)), and `translator` turns on [translating text](#translating-text) with them. `maxDatabaseBytes` turns on a warning [before the database is full](#when-the-database-fills-up).

### On Cloudflare Workers

```ts
import { access, d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { type Constellation, createConstellation } from "@cloudflare/polystella-constellation/server";
import { waitUntil } from "cloudflare:workers";

interface Env {
  DB: D1Database;
  SNAPSHOTS: R2Bucket;
}

let app: Constellation | undefined;

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    app ??= createConstellation({
      db: d1(env.DB),
      snapshots: r2(env.SNAPSHOTS),
      identity: access({ teamDomain: "example.cloudflareaccess.com", audience: "<Access application AUD tag>" }),
      admins: ["lead@example.com"],
      waitUntil,
      maxDatabaseBytes: 500_000_000, // Workers Free. On Workers Paid: 10_000_000_000
    });
    return app.fetch(request);
  },
};
```

<a id="wait-until"></a>**`waitUntil`** lets the app finish small jobs after its answer, or once the caller has left: finishing a database update that a translation request stopped waiting for, reading [model prices](#model-prices), giving back a slot of the [shared capacity](#sharing-the-ais-capacity), and giving back or saving under the [`Idempotency-Key`](#repeating-a-request) of a translation request. A Worker without it can stop them halfway. Node needs none. It used to be part of `modelPrices`: an app that still sets it there stops at startup, and the message names the new place.

```jsonc
// wrangler.jsonc
{
  "main": "./worker.ts",
  "compatibility_date": "2026-08-28",
  "assets": {
    "directory": "./node_modules/@cloudflare/polystella-constellation/dist/ui",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/glossaries/*", "/health", "/ready"],
  },
  "d1_databases": [{ "binding": "DB", "database_name": "constellation", "database_id": "<id>" }],
  "r2_buckets": [{ "binding": "SNAPSHOTS", "bucket_name": "constellation-snapshots" }],
}
```

**With the database far from the people who use the app,** every query is a long trip, because a Worker runs near whoever calls it. A [Placement Hint](https://developers.cloudflare.com/workers/configuration/placement/) such as `"placement": { "region": "aws:us-east-1" }` in `wrangler.jsonc` runs it near the database instead. `npx wrangler d1 info <database name>` prints the database's area as `running_in_region`, such as `WEUR` for Western Europe: take a cloud region there. What needs little from the database can then get slower for someone far from it. An `/api/*` answer's `cf-placement` header starts with `remote-` when the request was moved, though Cloudflare may remove that header later. To undo it, remove the setting and deploy.

**On the Workers Free plan, approving a change to the shared lists fits about 190 projects** with one content source each, or about 120 with two: it can cut a release for every content source, and one request may make [1,000 calls to D1 and R2 together](https://developers.cloudflare.com/workers/platform/limits/#subrequests) there and 10,000 on the Paid plan. The [10 ms of CPU time](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) of the Free plan can run out sooner.

### On Node

```ts
import { createServer } from "node:http";
import { fileSnapshots, nodeHandler, sqlite } from "@cloudflare/polystella-constellation/node";
import { createConstellation, passkeys } from "@cloudflare/polystella-constellation/server";

const origin = "https://glossary.example.com";
const app = createConstellation({
  db: sqlite("data/constellation.sqlite"),
  snapshots: fileSnapshots("data/snapshots"),
  identity: passkeys({ origin }),
  admins: ["lead@example.com"],
});
createServer(nodeHandler({ app, origin })).listen(8787, "127.0.0.1");
```

`nodeHandler` answers `/api/*`, `/glossaries/*`, [`/health` and `/ready`](#health-and-readiness) with the app, serves `dist/ui` (the web app and the [API reference](#api-reference)) for everything else, and builds request URLs from `origin`, not from the `Host` header. Put a server that handles HTTPS, such as Caddy, in front of it.

### Elsewhere

Any host that speaks `Request`/`Response` works. Serve `dist/ui` for paths outside `/api/*`, `/glossaries/*`, `/health` and `/ready`, with a folder's `index.html` under `/reference/` and `dist/ui/index.html` for unknown paths.

### When the database fills up

A full database takes no more writes: people can't save drafts or publish. Tell the app how much yours holds, and it warns before that:

```ts
createConstellation({
  // …
  maxDatabaseBytes: 500_000_000,
});
```

| Where                 | What to set                                                                                                                                                                                     |
| :-------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1, Workers Free plan | `500_000_000`, which new Workers apps start with                                                                                                                                                |
| D1, Workers Paid plan | `10_000_000_000`. [D1 can't hold more](https://developers.cloudflare.com/d1/platform/limits/).                                                                                                  |
| SQLite on Node        | What you want to give it. SQLite has no limit you would reach, so the disk is what fills up. Leave room for the release files, for backups, and for SQLite's own temporary file during a write. |

It is a number of bytes, at least 1,000,000, and a bad one stops the app at startup. It only sets the warning, and doesn't stop the database from growing.

- **Admins** see the size at the bottom of **Projects & releases**, and from 80% on a warning on every screen. Nobody else sees either.
- **The log** gets one line, `The database is almost full: …`, at most once a day for each running copy of the app. Workers runs several copies and restarts them often, so there it can appear more often.
- **`/ready`** stays `200`, because the app still shows and serves everything it has.

**Without `maxDatabaseBytes`** admins see only the size, and nobody is warned. With a `db` of your own, add `usedBytes()` to it, or there is no size either.

The size leaves out the release files (R2, or the `snapshots` folder), backups and D1's own history. It also doesn't know about the 5 GB that all D1 databases of an account on the Free plan share.

**Once it is full,** a save or publish answers `507`, the web app says that there is no room left, and the log has the database's own error. Small edits can still work for a while, because they fit into space that is left between older rows. Service accounts get the usual `500`.

**Builds go on.** Glossary downloads and translation requests without an `Idempotency-Key` still work, with the same checks of keys and permissions, and new people who sign in outside the app, such as through Cloudflare Access, can still open it. Only the records of it are missing until there is room again: when a key was last used, which release was fetched, and a new person's entry in the list of people. The log record of each such request has the database's error.

**With [`passkeys()`](#passkeys), signing in needs room too.** People who are signed in stay signed in, but signing in or creating a passkey can fail with "Something went wrong". If no admin is signed in, start with step 2 or 3 of [Making room](#making-room), which need no sign-in.

**A translation request [with an `Idempotency-Key`](#repeating-a-request)** needs room to store its key. Without it, the request answers `500` before any model is called, so nothing is paid. Answers that are already kept can still be repeated. If the room runs out during a translation, the caller still gets it.

**A full disk on Node** does the same. With no space left at all, SQLite can't even create its temporary file, and may say `unable to open database file`. That error has other causes as well, so the app doesn't treat it as a full disk: people see "Something went wrong", and downloads, translations and first visits can fail too.

**This wasn't tested with a full D1 database in production,** only with a full SQLite database and a full disk. For D1, the app looks for these texts at the start of the error, from [Cloudflare's list](https://developers.cloudflare.com/d1/observability/debug-d1/#list-of-d1_errors) and from SQLite. If D1 says something else, people see "Something went wrong" and the log still has the error:

- `Exceeded maximum DB size`
- `Your account has exceeded D1's maximum account storage limit`
- `database or disk is full`

#### Making room

This is about a full database, a `507`. A `413` that names the drafts is [the 10 MB limit for all drafts together](#how-much-it-can-hold), which applies however much room the database has: publishing or discarding drafts is enough there, and steps 2 to 4 don't help.

1. **Discard drafts nobody needs,** in the web app. This also works once the database has reached its limit. On a full disk, free some space outside the app first: deleting needs a little room too, here and in steps 3 and 4.
2. **Raise the limit:** the Workers Paid plan, or a larger disk. Then raise `maxDatabaseBytes`.
3. **Delete the answers kept for an `Idempotency-Key`.** They can take 100 MB, and for a while more. No entry, draft or release is lost with them.
4. **Delete old requests and activity.** The app never deletes them itself, and a request keeps every entry it asked to change.

**For step 3,** run this. It leaves the keys of requests that still run, so that no repeat can start beside them:

```sql
DELETE FROM translation_replays WHERE answer IS NOT NULL;
```

A repeat of a request whose answer was deleted translates and pays again. To keep less from then on, lower [`replayBytes`](#limits-of-a-translation-request). A lower `replayMs` helps only if you raised it, since one hour is both its default and the least it can be.

**Make a backup before step 4, because it can't be undone. It removes the record of who changed and approved what.** On Node, see "Back up" in your app's README. On D1:

```sh
npx wrangler d1 export <database name> --remote --output backup.sql
```

Then delete what is older than a date of your choice. This deletes only requests that are closed, and activity. Requests still waiting for approval, published entries, releases and bundles stay:

```sql
DELETE FROM requests WHERE status <> 'pending' AND settled_at < '2026-07-01';
DELETE FROM events WHERE at < '2026-07-01';
```

Run each statement with `npx wrangler d1 execute <database name> --remote --command "…"`, or on Node with `sqlite3 data/constellation.sqlite "…"`. D1 stops a statement that deletes too much at once, so in step 4 start with an early date there and move it forward. On Node the file keeps its size, and new data uses the free space in it.

## Sign-in

| `identity`                           | Use it when                                                                                                                                  |
| :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `passkeys({ origin })`               | Nothing signs people in for you, such as on your own server. Constellation does it with passkeys.                                            |
| `access({ teamDomain, audience })`   | The app is behind Cloudflare Access, on Workers or behind Cloudflare Tunnel. Checks Access's signed token, for people and service tokens.    |
| `trustedHeader("x-forwarded-email")` | A sign-in proxy sets the header. Only safe when nothing can reach the app around the proxy, and the proxy replaces the header on every path. |

### Passkeys

Passkeys use the device's fingerprint, face or PIN, or a password manager. There are no passwords to leak, and a passkey only works on the site it was made for.

- **First admin.** Until anyone has a passkey, the app asks for an email and a name. The email must be one of `admins`, but it isn't verified, so anyone who can reach the app and knows an admin email can finish setup first. Finish setup as soon as the app is reachable, and don't publish `admins`. Setup closes once anyone has a passkey.
- **Everyone else** joins through a sign-in link. An admin makes one in **People** and sends it however they like; there is no email sending. A link works once and expires after 7 days. Opening it doesn't use it up; creating a passkey does.
- **A lost passkey or a new device** needs a new sign-in link. Anyone still signed in can make one for themselves from the menu under their name; admins can make one for anyone. If no admin can sign in any more, the operator recovers one on the server (Node only, below).
- **Operator recovery (Node).** `polystella-constellation recover <admin-email>`, run on the server in an interactive terminal, prints a recovery link for an email in `admins`. The link works once, for 1 hour, and a new one cancels any earlier unused one for that admin. Using it replaces that admin's passkeys, ends their sessions and cancels their other sign-in links; nothing changes until then, and nobody else's access changes. The activity feed records the link being made and used, never the link. There is no web route for it, and it never reopens setup. Deleting passkeys from the database to start over does reopen setup, to anyone who knows an admin email.
- **Remove access** in **People** deletes a person's passkeys, sessions and links, and clears their publish rights. Their name and history stay. A race between two admins can't remove the last passkey.
- Sessions last 30 days, in an `HttpOnly` cookie (`__Host-` on HTTPS). Sign-in links and session tokens are stored only as hashes.
- Constellation doesn't track callers, so it caps open sign-in attempts instead of limiting each address. On the open internet, also rate-limit `/api/auth/*` in front of the app (a WAF rule on Workers, the reverse proxy on Node), so one script can't keep sign-ins busy.

Passkeys need HTTPS, except on `localhost`. Set `origin` to the exact address people open: a passkey made at one address doesn't work at another.

### Access service tokens

Behind Cloudflare Access, the generated apps let `/glossaries/*` and `/api/v1/*` past Access, so machines use a service account key there. To let a machine prove itself with an Access service token instead, Access has to check those paths without blocking keys:

1. Put the app on a custom domain. A second Access application on a `workers.dev` hostname hasn't been tried; a custom domain works.
2. Create a service token in **Zero Trust** → **Access controls** → **Service credentials**, and copy its Client ID and Client Secret.
3. Add a second self-hosted Access application for the same domain with the paths `/glossaries/*` and `/api/v1/*`, and two policies: **Service Auth** including that service token, listed above **Bypass** including **Everyone**. Access checks Bypass and Service Auth policies in the order they're listed, so a valid service token gets a signed token from Access and everything else, keys included, goes through to the app.
4. Remove `/glossaries/*` and `/api/v1/*` from the first application's public path overrides; the second application now covers them.
5. Pass both applications' AUD tags to `access()` as `audience: [people, machines]` (in the generated apps, comma-separated in `ACCESS_AUD`).
6. In the app, use **Link machine identity** on the service account with the service token's Client ID.

The machine sends `CF-Access-Client-Id` and `CF-Access-Client-Secret` and no `Authorization` header: when one is present, only its key counts. Access doesn't log the requests its Bypass policy lets through, and the app's activity and each key's last use aren't a log of every request either: activity records a bundle fetch only when it brings a newer release, and last use updates at most once a minute. For every request that reaches the app, keep its [request records](#request-ids-and-logs): they name the service account, not which key. Log requests in front of the app if you need more. To allow service tokens only, skip the second application: remove the public path overrides from the first one and add a **Service Auth** policy to it, so keys never get past Access.

## Service accounts

Builds, CI and other machines call Constellation as **service accounts**, which admins manage in **Projects** → **Service accounts**. An account isn't tied to a project: each grant names a project, a source and a locale (each can be `*`, with the same rules as people's grants) and lists what the account may do there:

| Permission       | Lets the account                                                                            |
| :--------------- | :------------------------------------------------------------------------------------------ |
| `glossary:read`  | Download bundles. Needs locale `*`, because a bundle holds every locale.                    |
| `glossary:draft` | Ask to publish changes: they become an approval request, never drafts in the shared draft.  |
| `translate`      | [Translate text](#translating-text). It never lets an account download or draft glossaries. |
| `usage:read`     | Reserved for usage reports. Needs locale `*`.                                               |

So one account can download Bookshop's glossary and ask for changes to Museum's German entries, and several accounts can share one project. **Create read token** on a source in a project's **How it connects** card makes an account that can only download that source's bundle, with its first key.

An account proves itself with a **credential**: an API key or a linked machine identity.

**API keys** are sent as `Authorization: Bearer <key>`. An admin adds one with a name and an optional expiry; it starts with `cst_`, is shown once and is stored only as a hash. An account can have several keys, so replacing one needs no downtime: add a new key, move callers to it, wait until the old key's last use stops changing, then revoke it.

**Machine identities** are ones the deployment verified, such as an Access service token (see [Access service tokens](#access-service-tokens)), which an admin links to the account by its Client ID. A Client ID links to one account at a time; revoke the link to move it. A custom `identity` can return `{ machine }` the same way, only for machines it verified.

- Credentials work only on `/glossaries/*` and `/api/v1/*`. The workspace endpoints never accept a key or a machine identity, and the machine endpoints never accept a person. A missing, unknown, expired or revoked credential, an unlinked identity and a disabled account all get the same 401.
- Credentials are revoked, never deleted, and stay listed under the account. Last use updates at most once a minute, and activity shows which key or identity each action came through.
- Publishing, approving and model settings stay with people, and only admins manage accounts and their credentials. An account withdraws only its own pending requests, and nothing goes back to the shared draft. When a publisher asks for changes, the request closes with the comment. The account can't read a request's status or comments, so tell whoever runs it, and it submits a new request.
- Accounts can be disabled but are never deleted, so activity keeps showing what they did, as “by Mobile CI (service account)”. A disabled account can be enabled again; revoke a leaked key first.
- Grants naming a deleted project or source stay stored but cover nothing, like people's grants, and the screen marks them. A deleted project's id can't be used again.

Machine endpoints answer small JSON bodies, never the workspace state:

| Endpoint                              | Needs                                                    | Answers                                   |
| :------------------------------------ | :------------------------------------------------------- | :---------------------------------------- |
| `POST /api/v1/requests`               | `glossary:draft` covering every layer each change writes | `{ "id", "status": "pending" }`           |
| `POST /api/v1/requests/{id}/withdraw` | Its own pending request                                  | `{ "id", "status": "withdrawn" }`         |
| `POST /api/v1/translate`              | `translate` on the source, for every target locale       | See [Translating text](#translating-text) |

`POST /api/v1/requests` takes `{ "items": [...], "note": "…" }`, where each item is an entity to save (`{ "after": entity }`) or a ref to delete (`{ "ref": "…", "after": null }`), with the same checks as the draft endpoint: at most 5000 items, 400 when nothing would change, 413 when the request is too big. An item outside the account's grants, including an id already used in another layer, and a ref to delete that doesn't exist get the same 403, so the answer doesn't say what exists outside the grants. An account can have at most 20 requests that are pending or less than an hour old; the next gets 429. Activity and request cards mark what service accounts did with a **Service account** badge, set by who acted rather than by name. Another caller's request and a missing one get the same 404. Withdrawing needs no body.

## Bundles

Builds fetch a content source's bundle with a service account key (or a linked machine identity) that has `glossary:read` on that source (a grant naming the source, or source `*` for every source of its project). Bundle URLs have exactly two path segments, the project id and the source id (a project with one source uses `default`):

- `GET /glossaries/{project}/{source}.json`: the release the source is pinned to, or its latest.
- `GET /glossaries/{project}/{source}@{release}.json`: an exact release of that source. Pinned and numbered reads keep working after later releases.

Ids are letters, digits, `-` and `_`, up to 100, so neither `@` nor `.` can be part of one. Any other shape, including the old one-segment `/glossaries/{project}.json`, answers `404`. Release numbers and pins belong to one source: `blog/mobile@3.json` is the third release of Blog's `mobile` source, whatever other sources or projects number. A deleted source answers `410 Gone` at its latest and numbered URLs alike, but only to an account whose grants covered it before it was deleted; every other caller gets what a source that never existed gets. Deleting a project deletes all its sources. Release history stays in the app.

A source gets its first release when a publish first changes its output, so after an upgrade a source other than `default` answers `404` until then.

Each fetch updates the source's last-fetch time and release. Activity records a fetch, naming the account and the source, only when its release is higher than any fetched before from that source, so builds switching between a pin and the latest release stay quiet.

Send the key as `Authorization: Bearer <key>`, or use a linked machine identity. A missing, unknown, expired or revoked credential, an unlinked identity and a disabled account get the same 401 before anything else is checked. A source the account can't read and one that doesn't exist get the same 404, and only an account that can read a source learns whether it has a release yet. The response:

```json
{
  "project": "blog",
  "source": "default",
  "release": 12,
  "inflectionRules": {
    "de": {
      "suffixes": [
        ["", "e"],
        ["", "en"]
      ]
    },
    "en": { "words": [["child", "children"]] }
  },
  "locales": {
    "de-DE": {
      "version": "3",
      "doNotTranslate": ["API", { "term": "Workers", "ignoreCase": true }, { "term": "Worker", "ignoreCase": true, "inflections": true }],
      "preferredTranslations": {
        "data center": { "translation": "Rechenzentrum", "ignoreCase": true, "inflections": true },
        "Zone": { "translation": ["Zone", "Gebiet"], "warnOnly": true },
        "Bot": "Bot"
      },
      "styleRules": [{ "category": "Numbers", "instruction": "Use a comma as the decimal separator.", "when": { "pattern": "\\d" } }]
    }
  }
}
```

**Proxies and Access.** A rule that lets builds reach bundles without signing in must cover two segments below `/glossaries/`. In Cloudflare Access, the public path override `/glossaries/*` does; a rule that matches one segment (a regex like `^/glossaries/[^/]+\.json$`, or a `location` block written for `/glossaries/{project}.json`) stops matching and must change to `^/glossaries/[^/]+/[^/]+\.json$`. To check, send a request to a two-segment path without a key: you should get Constellation's `401`, not a sign-in page. Let `/api/v1/*` past sign-in as well, so service accounts can send requests; every other `/api/*` path stays behind the normal sign-in.

Entries carry PolyStella's flags only where they differ from its defaults (exact case, no other forms, and `warnOnly` following `inflections`), and a preferred translation is an array only when it has more than one translation. An entry with default settings and one translation stays a plain string. PolyStella's own bundle reader parses this shape; the tests check it.

`inflectionRules` carries the rules set on the **Inflection rules** tab for the content source's source language and the languages of its locales, and is left out when there are none; a list a language doesn't set keeps PolyStella's built-in one. The `inflectionRules` option of the Astro or EmDash app that reads the bundle replaces them list by list. PolyStella leaves rules out of the cache key, so a rules change moves the version of each locale whose matching it can change: one with an entry that has inflections on, when the change is to the content source's source language or the locale's own. A source with no such locale gets no release, so its latest bundle keeps the old rules until its next one; terms an EmDash administrator adds on top of that bundle get the new rules only then. A pinned release keeps the rules it was released with.

## Translating text

A service account with `translate` on a content source sends a text, a catalog or a document and gets it back in every locale it asks for, in the same answer. The published glossary guides each translation, and the [model settings](#model-settings) pick the models.

**Turning it on.** Give `createConstellation` a `translator` next to `models`. It makes a PolyStella translator for one of your models; your provider's key stays in your code:

```ts
import { createAnthropicTranslator } from "@cloudflare/polystella-core/providers";

createConstellation({
  // …
  models: { available: [{ id: "claude-sonnet-4-6", price: { inputPerMillion: 3, outputPerMillion: 15 } }] },
  translator: (modelId, limits) => createAnthropicTranslator({ apiKey: env.ANTHROPIC_API_KEY, modelId, ...limits }),
});
```

The [generated apps](#running-it) have this wired up: each app's README says which settings turn it on. `limits` holds the output token limit, the temperature and the timeouts for that call. `/ready` asks `translator` for every model and answers `503` while it throws, without calling a provider. Anyone can ask `/ready`, so keep `translator` cheap and make no call in it. The log gets only the error's class and the model id, never its message, which could hold a key, so print the name of a missing setting yourself. Without a `translator`, the endpoint answers `501` and everything else works as before; a `translator` without `models` stops the app at startup. A translator you write yourself should stop when its `signal` fires: the request doesn't wait for it, but your provider may go on charging.

```sh
curl https://glossary.example.com/api/v1/translate \
  -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{ "project": "bookshop", "content": "Your basket is empty.", "targetLocales": ["fr-FR", "pt-PT"] }'
```

| Field              | Means                                                                                                                                                      |
| :----------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content`          | What to translate, in the shape its [format](#formats-of-a-translation-request) needs.                                                                     |
| `targetLocales`    | The locales to translate into: the source's own, or the one the project or the source is written in. If one isn't available, the whole request is refused. |
| `project`          | Needed when the account may translate in several projects.                                                                                                 |
| `source`           | Unset uses the only content source the account may translate, or else `default`.                                                                           |
| `sourceLocale`     | The locale the text is written in. Unset uses the content source's, or else the project's. It is never detected.                                           |
| `format`           | `text`, `catalog`, `json`, `yaml`, `toml`, `markdown` or `mdx`. Unset uses the content source's, or else `text` for a string.                              |
| `fields`           | The paths to translate in a document, such as `products.*.name`, or `**` for every text. Unset uses the content source's.                                  |
| `messageSyntax`    | `polystella` or `icu`, for a catalog. Unset uses the content source's, or else `polystella`.                                                               |
| `context.hints`    | Notes on what single texts mean, by catalog key or path: `{ "menu.open": "A verb, on a button" }`. See [hints](#hints).                                    |
| `context.document` | A note about the whole content, up to 4,000 characters: `"A checkout page for returning customers"`.                                                       |
| `instructions`     | How to translate this one request, up to 2,000 characters: `"Use an informal tone"`. See [instructions](#instructions-and-model).                          |
| `model`            | The model and its limits for this one request: `{ "id": "claude-sonnet-4-6", "maxTokens": 4096 }`. See [model](#instructions-and-model).                   |
| `cache`            | `default` or `bypass`. Nothing is cached yet, so both translate afresh, except for a [repeated request](#repeating-a-request).                             |

To be able to send the same request twice without paying twice, add an [`Idempotency-Key`](#repeating-a-request) header.

```json
{
  "requestId": "0b6f3c1e-6a2d-4c0e-9a4b-2d1f0c9e8a77",
  "status": "partial",
  "results": {
    "fr-FR": {
      "status": "success",
      "content": "Votre panier est vide.",
      "modelsUsed": ["claude-sonnet-4-6"],
      "warnings": [],
      "errors": [],
      "usage": {
        "calls": 1,
        "inputTokens": 212,
        "cachedInputTokens": 0,
        "outputTokens": 9,
        "reasoningTokens": 0,
        "complete": true,
        "estimatedCostUsd": 0.000771
      },
      "cache": { "hits": 0, "misses": 1, "bypassed": 0 }
    },
    "pt-PT": {
      "status": "failed",
      "modelsUsed": [],
      "warnings": [],
      "errors": [{ "code": "PROVIDER_ERROR", "message": "The model provider couldn't answer", "segment": "1" }],
      "usage": { "calls": 3, "inputTokens": 0, "cachedInputTokens": 0, "outputTokens": 0, "reasoningTokens": 0, "complete": false },
      "cache": { "hits": 0, "misses": 1, "bypassed": 0 }
    }
  },
  "usage": { "calls": 4, "inputTokens": 212, "cachedInputTokens": 0, "outputTokens": 9, "reasoningTokens": 0, "complete": false }
}
```

**Check `status` before you publish `content`.** Each paragraph, message or selected text succeeds or fails alone.

| A locale's `status` | Means                                                                                                                                             |
| :------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------ |
| `success`           | Every text is translated. There can still be `warnings`.                                                                                          |
| `partial`           | Some texts failed. They **keep their original words** inside `content`, and in a catalog they are left out. `errors` names each one in `segment`. |
| `failed`            | No text could be translated, or the translated document lost its structure (`STRUCTURE_CHANGED`), so there is no `content`.                       |

The answer's own `status` sums up all locales the same way.

### Formats of a translation request

| `format`          | `content` is                          | Translated                                                                                          | `segment` in an error is                                                                |
| :---------------- | :------------------------------------ | :-------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| `text`            | a string                              | every paragraph; blank lines separate them                                                          | the paragraph's number, from 1                                                          |
| `catalog`         | an object of messages, flat or nested | every message                                                                                       | the key, such as `menu.open`                                                            |
| `json`            | an object or a list, not a string     | the texts `fields` selects                                                                          | the path, such as `products[0].name`                                                    |
| `yaml`, `toml`    | the file as a string                  | the texts `fields` selects                                                                          | the path                                                                                |
| `markdown`, `mdx` | the file as a string                  | headings, paragraphs, list items and table cells, and the top-level front matter fields in `fields` | `body:0` for the first of them, `body:1` for the next, or the field: `title`, `tags[0]` |

- **Catalogs** come back with the same groups, holding the messages that were translated and the blank ones; a group left empty is dropped. Placeholders, plural forms and tags are checked in the catalog's own syntax. A message that isn't valid ICU is never sent, and fails with `INVALID_SOURCE_MESSAGE`.
- **Documents** come back whole. Each one is read again after translation: it must hold the translations, and must be the document you sent once the original texts are put back. Otherwise that locale fails with `STRUCTURE_CHANGED`; its calls still count.
- **Markdown and MDX** are changed in place, so everything around the texts stays byte for byte, except a front matter block with a translated field. Links, code, expressions and components may move within a sentence but not change; one that does fails its text with `MARKUP_MISMATCH`. A short link such as `[guide]` or `[guide][]` comes back as `[le guide][guide]`: its words are translated and it still leads to the same place.
- **YAML, TOML and a front matter block with a translated field are written anew.** The data stays the same, but not how it was written: comments, blank lines, quotes and custom tags go, `1.0` in TOML becomes `1`, and a YAML key such as `404` becomes the text `"404"`. Two keys that become the same name that way, such as `1` and `"1"`, are refused. A front matter block without a translated field isn't touched.
- **YAML aliases.** The texts inside a list or a mapping that an alias repeats are translated once, and every place that uses it changes, selected or not. An alias to a single text (`a: &a Hi`, `b: *a`) is a text of its own: it is translated only when it is selected, and written out in full.
- **Large whole numbers.** Above 9007199254740991, YAML and TOML must have them in quotes, or the request is refused. In JSON send them as strings: a JSON number that large is rounded before Constellation can see it, and nothing can tell.

### Hints

A hint explains one text to the model, such as whether “Open” is a verb. Name a catalog message by its key, and a selected text by its path without wildcards (`products[0].name`, `title`). The model never translates or returns a hint. One that matches no text is refused with `INVALID_HINTS` before anything is sent, so a renamed key can't lose its hint unnoticed. That goes for every key, also `__proto__`. `text` and the body of a Markdown document take none.

### Instructions and model

Both change one request only, never what is saved.

**`instructions`** win over the project's style rules. They never win over placeholders, preferred translations or Do not translate: every check stays, so a translation that follows an instruction to drop a placeholder still fails. `context.document` says what the content is, and glossary entries and style rules that match it are sent too. Both go into every call, so they cost tokens in each. When they are why a text doesn't fit one call, `SEGMENT_TOO_LARGE` names them.

**`model`** replaces parts of the [model settings](#model-settings). Every field is optional:

| Field         | Means                                                                                                                                                                                                                                                                                     |
| :------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | The model to use. It has to be allowed for every target locale, or the whole request is refused with `MODEL_NOT_AVAILABLE`. It runs alone.                                                                                                                                                |
| `fallback`    | With `id`, `true` lets the saved chain take over when that model fails. Without `id`, `false` uses only the first model of the chain.                                                                                                                                                     |
| `maxTokens`   | The most output tokens for one call.                                                                                                                                                                                                                                                      |
| `temperature` | `null` sends none, so the model uses its own. One that a model can't take is refused with `OPTION_NOT_ALLOWED`, and so is a model in `id` that can't take the saved one: send `null` with it. If the saved chain can't take the saved one either, the answer is `MODEL_SETTINGS_INVALID`. |
| `timeouts`    | `timeoutMs` for the whole reply, `firstTokenTimeoutMs` and `idleTimeoutMs`, each for one call.                                                                                                                                                                                            |

A number outside the deployment's [`limits`](#model-settings) is refused with the accepted range, never adjusted. All of this is checked before the first call.

**The glossary.** One request uses one release for all its locales: the one the source is pinned to, or its latest. A publish that lands meanwhile changes nothing in it.

- Preferred translations are written for one language. A text in another language than the content source's gets none of them; Do not translate entries and style rules still apply. `en-GB` and `en-US` count as one language.
- Each release also stores the source's locale, and the rules for the locales the project and the source are written in, so translating into those follows them too. A publish that changes only these, such as an edit in Shared · en-GB or a new source locale, still cuts a release. It moves no locale's version, so builds translate nothing again. A new source without target locales gets its first release this way once the locale it is written in has rules.
- A locale the release has nothing for, because the source has no release yet or its release is older than the locale (or, for the locales it is written in, older than this feature), is translated without a glossary and gets the warning `NO_GLOSSARY`.
- A missed entry is `GLOSSARY_MISMATCH`, an error or a warning by the entry's own setting. Only an account that also has `glossary:read` on the source sees which entry, in `details`. **`translate` alone does not keep the glossary secret:** whoever can send texts can read the preferred translations in what comes back, so give it only to callers that may learn them. The model also sees `instructions` and `context.document`, and whoever can write them can ask it for everything else in its prompt, such as the style rules.

**Text that should stay the same.** A whole sentence that still comes back in the original language after the resends fails with `UNTRANSLATED`. If it is right as it is, such as a slogan, add its words to **Do not translate**, without the closing punctuation, and publish. Only texts that end like a sentence and have at least three ordinary lowercase words are checked, never headings, labels or names. Varieties of one language (`en-US` to `en-GB`) and close languages (Danish and Norwegian; Czech and Slovak; Bosnian, Croatian and Serbian; Indonesian and Malay) are never checked.

**Placeholders.** `{{name}}` has to come back as it was, or the text fails with `PLACEHOLDER_MISMATCH`. Outside catalogs, other placeholder styles aren't checked.

**Costs.** `usage` counts every call that was sent, with retries, failed calls and fallback models. A text gets up to three calls, or five when the chain has more than two models. `complete` is `false` when a call reported no tokens (a timeout, say), so the totals are too low. `estimatedCostUsd` is tokens × the [list price](#model-prices), and is left out when a model has no price or the counts aren't complete. At most four calls run at once per request. **A low `model.maxTokens` means more calls,** because each holds fewer texts, and every call pays for `instructions` and `context.document` again: with 256, a large catalog can cost many times more.

| Status | `code`                                                                                                                                                                                                                 | What to do                                                                                                                                                                                                              |
| :----- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  |                                                                                                                                                                                                                        | At least one locale has `content`. Read each locale's `status`.                                                                                                                                                         |
| `400`  | `INVALID_REQUEST`, `UNKNOWN_OPTION`, `SOURCE_LOCALE_REQUIRED`, `SAME_LOCALE`, `FORMAT_REQUIRED`, `OPTION_NOT_ALLOWED`, `INVALID_FIELDS`, `FIELDS_REQUIRED`, `INVALID_HINTS`, `INVALID_CONTENT`, `NOTHING_TO_TRANSLATE` | Change the request. `error` says what.                                                                                                                                                                                  |
| `403`  | `SOURCE_NOT_AVAILABLE`, `TARGET_NOT_AVAILABLE`, `MODEL_NOT_AVAILABLE`                                                                                                                                                  | Use a source and locales the account may translate, and a model that is allowed there.                                                                                                                                  |
| `409`  | `REQUEST_IN_PROGRESS`                                                                                                                                                                                                  | The first request [still runs](#repeating-a-request). Repeat this one after `Retry-After` seconds.                                                                                                                      |
| `409`  | `IDEMPOTENCY_KEY_REUSED`                                                                                                                                                                                               | Another request was sent with this key. Send this one with a new key.                                                                                                                                                   |
| `409`  | `ANSWER_NOT_KEPT`                                                                                                                                                                                                      | The first answer was paid for but [not kept](#repeating-a-request). A new key translates and pays again.                                                                                                                |
| `413`  | `REQUEST_TOO_LARGE`                                                                                                                                                                                                    | Send less at a time. `error` names the [limit](#limits-of-a-translation-request).                                                                                                                                       |
| `413`  | `SEGMENT_TOO_LARGE`, `OUTPUT_TOO_LONG`                                                                                                                                                                                 | Split the text that `error` names, or shorten what it says to. A paragraph splits at a blank line.                                                                                                                      |
| `499`  | `CANCELLED`                                                                                                                                                                                                            | The caller left.                                                                                                                                                                                                        |
| `500`  | `TRANSLATION_FAILED`                                                                                                                                                                                                   | No locale has usable text. The body still has `results` with every error. A retry pays again, also when [`retryAfterSeconds`](#sharing-the-ais-capacity) says when some of the texts may get their turn.                |
| `500`  | `MODEL_SETTINGS_INVALID`, `GLOSSARY_UNAVAILABLE`                                                                                                                                                                       | Someone who runs the app has to fix it. Nothing was sent to a model.                                                                                                                                                    |
| `501`  | `TRANSLATION_OFF`                                                                                                                                                                                                      | The app has no `translator`.                                                                                                                                                                                            |
| `503`  | `CAPACITY_UNAVAILABLE`                                                                                                                                                                                                 | No call could start in time, because the installation [shares its AI capacity](#sharing-the-ais-capacity). Nothing was sent, so nothing was paid. Send the same request again after `Retry-After` seconds.              |
| `504`  | `DEADLINE_EXCEEDED`                                                                                                                                                                                                    | [Time ran out](#limits-of-a-translation-request) before any locale had usable text. Send less at a time, or try again later when `error` says so. A `504` without `results` ended before any call, so nothing was paid. |

**Don't retry every `5xx` blindly.** `TRANSLATION_FAILED` can mean that the model kept missing a glossary entry, and each retry pays for all its calls again. Retry when every error is `PROVIDER_ERROR`, after a pause. After `DEADLINE_EXCEEDED`, the same request would run out of time again, unless `error` says to try again later: then only the provider's rate limit used up the time, or it was over before any call could start. If that keeps happening, send fewer texts: the app may need too long to read them. A `503` `CAPACITY_UNAVAILABLE` is the one to send again as it is, after `Retry-After` seconds and not sooner: it paid nothing. A `500` can have `retryAfterSeconds` too, when a text got no turn. But calls can have been sent, also for that text, so repeating it can pay again.

**Behind Cloudflare, an app on Node can lose the body of a `504`.** Cloudflare may put [its own error page](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502-504/) in its place, so the caller sees the status but not why. The app's log still has the record with `DEADLINE_EXCEEDED`. A partial result is a normal `200` and isn't affected.

PolyStella marks each text in its prompt with a line such as `@@1@@`. A text with a line that is one of the request's own markers is refused with `INVALID_CONTENT`. Other lines of that form, such as the diff header `@@ -1,3 +1,3 @@`, must come back as they were.

### Repeating a request

When a connection breaks, you can't tell whether the translation was made. Send every request with an `Idempotency-Key` header, and you can simply send it again: the second one gets the first one's answer, and no model is called.

```sh
curl https://glossary.example.com/api/v1/translate \
  -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -H "idempotency-key: 8e03978e-40d5-43e8-bc93-6894a57f9324" \
  -d '{ "project": "bookshop", "content": "Your basket is empty.", "targetLocales": ["fr-FR", "pt-PT"] }'
```

**Make a new random key, such as a UUID, for each new request**, and use it again only to repeat that request. It has 1 to 255 ASCII letters, digits or punctuation marks, without spaces.

| The first request                                                                            | The same request with the same key gets                                                                                                        |
| :------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| still runs                                                                                   | `409` `REQUEST_IN_PROGRESS`. `Retry-After` says when to ask again: after 5 seconds or less.                                                    |
| finished, and at least one locale has `content`                                              | the same answer, with `replayOf`                                                                                                               |
| finished, but its answer is over 1.9 MB, found no room or is unreadable                      | `409` `ANSWER_NOT_KEPT`, without a `Retry-After`. It was paid for. Only a new key translates it, and pays, again.                              |
| was refused, failed completely, ran out of time or lost its caller before a result was there | a new run                                                                                                                                      |
| crashed, or its answer couldn't be saved                                                     | `409` `REQUEST_IN_PROGRESS` until 10 seconds after its [time limit](#limits-of-a-translation-request), then **one repeat runs and pays again** |

A different request with a key that is in use gets `409` `IDEMPOTENCY_KEY_REUSED`.

**Can the same key pay twice?** Within the time an answer is kept, a finished translation is paid for twice only in the last row: the app crashed, or the database didn't take the answer. That is rare, and the first caller may even have got its answer. A request that failed completely or lost its caller had no result to keep, so its repeat starts over, and the calls it had made are paid for too.

- **An answer is kept for one hour** after the request finished. The deployment can make that longer with [`replayMs`](#limits-of-a-translation-request).
- **All kept answers share 100 MB,** or what the deployment sets with [`replayBytes`](#limits-of-a-translation-request). When an answer finds no room, its caller still gets the translation, but a repeat gets `ANSWER_NOT_KEPT`. **One account can use up the room of all the others.** Their new answers can't be repeated either, until older ones expire. Answers already kept can, and drafts and publishing go on. The app prints a line with the request ID for each answer that found no room.
- **`replayOf`** is the `requestId` of the first request; the repeat has a `requestId` of its own. `usage` shows what the first one cost, not a new cost. In the [log](#request-ids-and-logs) a repeat has only `replayOf`, so adding up the records counts each cost once.
- **A partial answer stays partial.** To get what is missing, send a new request with a **new key** and only the missing parts: the locales that failed, or the messages, paths or paragraphs that `errors` names. A Markdown or MDX page has to be sent whole, and is paid for again.
- **What counts as the same request:** the order of the options, spaces in the JSON and `pt-pt` or `pt-PT` make no difference. The order inside `content` and `context.hints` does.
- **The key belongs to the service account**, not to its API key, so a repeat also works after you change keys. Another account can use the same key for itself.
- **Rights are checked again each time.** An account that may no longer translate there gets the usual `403`, and `details` of missed glossary entries follow `glossary:read` as it is now. Changed settings, limits or glossaries don't matter: a repeat gets the first answer, also with `cache: "bypass"`.

**What is stored.** With a key, the app stores the whole answer in its database: the translations, and whatever `content` holds beside them, such as the original words of a text that failed or the parts of a document that aren't translated. It also holds the glossary entries that were missed. The request itself is not stored, only a fingerprint of it, and of the key only a hash. **Without the header, nothing is stored.**

**The text can outlive the hour.** After it, nobody gets the answer through the API. Later requests with a key that run a translation delete old answers, up to ten at a time; without such requests they stay in the database. Deleted text can still be in copies: D1 keeps a [history of up to 30 days](https://developers.cloudflare.com/d1/reference/time-travel/), which can't be turned off, and on Node it can stay in the database file and in backups for longer. If a text must not be stored at all, leave the header out.

**On Workers,** give the app [`waitUntil`](#wait-until). When a caller leaves, or time runs out while the key is being taken, a Worker may stop before it can give the key back, and a repeat then waits until 10 seconds after the first request's time limit. The app also has to [hear that the caller left](#limits-of-a-translation-request). In one test on the open-source Workers runtime, with a small server in place of the database, the key was given back every time with `waitUntil`, and never without it. Production hasn't been tested.

### Limits of a translation request

The deployment sets them with `translationLimits`; one that is left out keeps its default, and a bad one stops the app at startup. A caller can't raise or lower them.

```ts
createConstellation({
  // …
  translationLimits: { timeMs: 110_000 },
});
```

| Limit           | Default     | What it counts                                                                                                                                                                                               |
| :-------------- | :---------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `texts`         | 1,000       | Texts to translate: paragraphs, messages or selected values.                                                                                                                                                 |
| `translations`  | 1,000       | Texts × target locales.                                                                                                                                                                                      |
| `documentBytes` | 50,000      | Bytes of the texts to translate × target locales, so a page with 25 KB of text into two locales. Code and markup around them don't count, and catalogs have no such limit.                                   |
| `timeMs`        | 50,000      | Milliseconds from when the app starts on the request to its answer, with signing in and everything it reads first. On Node that is once the whole body has arrived. From 10,000 to 86,400,000, one day.      |
| `locales`       | 30          | Target locales.                                                                                                                                                                                              |
| `inputTokens`   | 250,000     | Estimated tokens of all prompts for all locales, before any retry. The glossary, `instructions` and `context.document` count again in every call. A safety net, mainly for catalogs with very long messages. |
| `bytes`         | 250,000     | The body of the request. At most 16 MB.                                                                                                                                                                      |
| `values`        | 25,000      | Everything in JSON, YAML, TOML or a catalog: lists, objects, texts, numbers and the rest. A YAML alias counts in full wherever it is used.                                                                   |
| `depth`         | 32          | Lists and objects inside each other. Deeper content is refused with `INVALID_CONTENT`.                                                                                                                       |
| `replayMs`      | 3,600,000   | Milliseconds an answer is kept to [repeat it](#repeating-a-request), from when the request finished. From 1 hour, the default, to 30 days (2,592,000,000).                                                   |
| `replayBytes`   | 100,000,000 | Bytes of all kept answers together, for the whole installation. One that finds no room can't be [repeated](#repeating-a-request).                                                                            |

**`replayBytes` keeps stored answers from filling the database,** which would also stop drafts and publishing. Expired answers don't count, but take space until later requests delete them, so the database can hold more for a while: about twice as much in a test.

**On the Workers Free plan, many requests with a key can use up D1's [5 million rows read a day](https://developers.cloudflare.com/d1/platform/pricing/).** Each save reads one small row for every key in use. That alone takes about 450 requests an hour, all day, or about 3,000 in one day if answers are kept that long. D1 then refuses every query until the next day, also for drafts and publishing. The paid plan has no such daily limit.

A request over one of the other limits is refused with `REQUEST_TOO_LARGE` before any call. `error` names the limit, what was sent and what is allowed. Send fewer locales, or split the content.

Apart from `replayBytes`, these are limits of one request. How many requests an account sends, and what they cost together, isn't limited yet, so give `translate` only to callers you trust with your provider's bill.

**Four calls at once is also a limit of one request.** Nothing limits the calls of all requests together, so a request never waits for another one's calls, unless the installation [shares its AI capacity](#sharing-the-ais-capacity).

**A few fixed limits protect the app itself.** Some content is slow to read, whatever its size, so it is refused before it is read:

| Content                                                   | Most allowed                                                                                                                                 |
| :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| Markdown and MDX                                          | 100,000 characters outside code blocks, and an estimate of the time to read them, for the page and each target locale's result together.     |
| Markers of lists, quotes and footnotes                    | 32 at the start of one line                                                                                                                  |
| Keys in JSON, YAML, TOML or a catalog                     | 2,000,000 characters. A key counts again for every text below it.                                                                            |
| Names of the texts, such as a key with all keys above it  | 500,000 characters in all, counted once for each target locale, because each locale's errors repeat them. Only the texts to translate count. |
| Fields saved for a content source, or sent with a request | 50                                                                                                                                           |

Long to read are very long paragraphs, tables or HTML without an empty line, lists with thousands of items, and data or code in MDX, which is read again from its start at each `}`. Code blocks hardly count. Two kinds do: in Markdown, a block on the line of a list's marker or indented by four or more spaces, and in MDX, code below an `export` or a component over several lines, because only a JavaScript parser could tell where it ends. Of 1,568 real README files, changelogs and docs pages with up to 50 KB of text, two were refused, both generated API references of 76 and 128 KB. Splitting such a page helps, or an empty line between its blocks.

**When time runs out,** calls stop 5 seconds before `timeMs`, and what is finished then is the answer. The rest fails with `DEADLINE_EXCEEDED`. Locales are translated in the order you list them, so short time leaves the first ones whole. A locale whose model only times out goes behind the others.

**Everything before the first call takes from the same time:** signing in, the body, and what the app reads from its database and files. If that alone takes too long, the request ends at the same moment with a `504` without `results`. Nothing was sent to a model, and nothing is sent afterwards. A database query can't be stopped, so D1 may still finish and count it, but the app does nothing with the result. The app can't interrupt its own work either, so a page that takes long to read can make the answer a little later. Only translation requests have a time limit.

**Why 50 seconds:** the answer comes in one piece at the end, so everything between the caller and the app has to wait longer than `timeMs`. The default stays below the shortest of these:

| Between the caller and the app         | Gives up after                                                                             | Change it with                             |
| :------------------------------------- | :----------------------------------------------------------------------------------------- | :----------------------------------------- |
| NGINX                                  | [60 seconds](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_read_timeout) | `proxy_read_timeout`                       |
| Cloudflare in front of your own server | [125 seconds](https://developers.cloudflare.com/fundamentals/reference/connection-limits/) | The zone's settings, on an Enterprise plan |
| The caller's HTTP client               | Its own timeout                                                                            | Its own settings                           |

Raise `timeMs` only after raising those.

**What fits in 50 seconds** depends on the model. The default sizes come from a test with real models on Workers AI on 24 December 2026, with real UI texts and documentation pages:

| Request                       | Time                                                                                                   |
| :---------------------------- | :----------------------------------------------------------------------------------------------------- |
| 1,000 texts into one language | 26–27 s with DeepSeek V4.1 Flash (3 runs, measured inside a larger request)                            |
| 500 translations              | 27 s with Llama 3.3 70B (1 run), so about 800 to 900 in the time limit (an estimate)                   |
| 5,000 translations            | Not finished: about 1,650 came back in 50 s with DeepSeek V4.1 Flash (2 runs)                          |
| A page of 20.8 KB             | 15–17 s into one language, 30–32 s into two (3 runs each), so 30–35 s for 50 KB into one (an estimate) |

A slower model finishes less than the default sizes. New apps start with Llama 3.3 70B, where a request with the full 1,000 translations may come back partly done. At most four calls of one request run at once, so at a steady speed 16 calls finish in the time limit when each takes 10 s, and 4 when it takes 30 s. Those were counted with **fake models that only wait** (`pnpm --filter @cloudflare/polystella-constellation bench`). Measure yours: `durationMs` and `usage.calls` in the [log](#request-ids-and-logs) show what fitted.

**Your provider can have a lower limit of its own.** Workers AI allows [20 calls a minute](https://developers.cloudflare.com/workers-ai/platform/limits/#paid-models) for a model that needs the paid plan, such as DeepSeek, which is about 500 short texts, or 50 with prepaid AI Gateway credits. Other text models, such as Llama 3.3 70B, get 300. When a provider answers with a rate limit (`429`, or the Workers AI binding's own code for it), no new call of the request starts for about 1 second, whatever its locale or model, then for 2, 4 and at most 8 seconds while the limit lasts. A refused call still counts as one of the text's calls, so a small request fails after a few seconds and a large one keeps what is finished.

**Sending a partly finished request again starts over and pays for the finished texts again,** or, with the same [`Idempotency-Key`](#repeating-a-request), gives the same partial answer. Send only the locales and texts that are missing.

**A chain of models needs a short first-token timeout.** Each model is called twice before the next one takes over, all in the same time. When the first model hangs and the second needs 12 seconds (also run with fake models):

| The first model is given up on after | What happens                                                                             |
| :----------------------------------- | :--------------------------------------------------------------------------------------- |
| 10 s                                 | It is called at 0 s and 10 s, the second model at 21 s, and the answer is there at 33 s. |
| 20 s                                 | The second model is called at 41 s and cut off at 45 s: nothing.                         |
| 60 s                                 | The first call is cut off at 45 s: nothing.                                              |

Set the first-token timeout in the [model settings](#model-settings). It only works for models whose replies are streamed; for others, set the total timeout.

**When the caller leaves,** calls still waiting are never sent and running ones are cancelled. The log record is made at once, with the running calls counted and `complete` set to `false`.

- **On Node,** `nodeHandler` notices when the connection closes. If you call `toRequest` yourself, pass it a signal that you abort then. A proxy in front has to close its own connection too; NGINX does.
- **On Workers,** the platform cancels the request and its calls. The app hears of it, and logs it, from compatibility date `2026-11-17` or with the [`enable_request_signal`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#enable-requestsignal-for-incoming-requests) flag; without either there is no log record. This was tested once on the open-source Workers runtime (workerd), with a connection that was reset. There, a connection that was closed normally went unnoticed and the calls ran to their end. `wrangler dev` never passed either on, and production hasn't been tested.

### Sharing the AI's capacity

Without this, every request calls the AI on its own, so many at once can use up what your provider allows, and everybody gets rate limits. With `capacity`, one place in the installation gives out the slots: **a translation request asks for one before each call and gives it back after it.** Background jobs, which don't exist yet, will ask at the same place, and they can never take the slots that are kept for people who wait. **It is optional.** Leave it out, and every request works as it does without this section. It will be required once background jobs are on.

On Workers, that place is a Durable Object:

```ts
import { CapacityObject, durableCapacity } from "@cloudflare/polystella-constellation/cloudflare/jobs";

export class AiCapacity extends CapacityObject<Env> {
  protected limits() {
    return {
      slots: 20,
      userSlots: 5,
      pools: {
        // Two models that share one limit at the provider.
        "claude-opus": { models: ["claude-opus-5-6", "claude-opus-5-5"], requestsPerMinute: 4000 },
        // Without `models`, the name is the model.
        "claude-haiku-5-5": { requestsPerMinute: 4000 },
        // No limit of its own, on purpose.
        "claude-sonnet-5-6": {},
      },
    };
  }
  // Will wake background jobs. There are none yet.
  protected wake() {}
}

createConstellation({
  // …
  waitUntil,
  capacity: durableCapacity(env.CAPACITY),
});
```

```jsonc
// wrangler.jsonc
{
  "durable_objects": { "bindings": [{ "name": "CAPACITY", "class_name": "AiCapacity" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["AiCapacity"] }],
}
```

On Node, it is a table in the app's own database: `capacity: nodeCapacity(db, { limits: { … }, wake: () => {} })`, from `/node`.

**The numbers to set:**

| Limit             | Default | What it means                                                                                                                                                                              |
| :---------------- | :------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slots`           | 8       | Calls at once in the whole installation. One request uses up to four, so 8 are two busy requests.                                                                                          |
| `userSlots`       | 2       | Slots kept for people who wait, even while they are idle. People can use the others too while no job wants them.                                                                           |
| `backgroundSlots` | 1       | Slots that people leave to background jobs while one waits.                                                                                                                                |
| `pools`           | none    | What your provider allows, by pool: `callsAtOnce`, `requestsPerMinute` and `tokensPerMinute` for all its `models` together. Without any pool, only `slots` counts.                         |
| `permitMs`        | 165,000 | How long a slot stays taken when nobody gives it back, such as after a crash. Set it above your longest [`timeMs`](#limits-of-a-translation-request): a call that takes longer is cut off. |

People and jobs share each limit of a pool in the same proportion as the slots: with the defaults, a quarter of 300 requests a minute is kept for people.

**Pools.** As soon as you set one, every model in `models.available` needs to be in exactly one, also a model that is only used after others. A model that a pool names counts only there, so it can't have a lower limit of its own. A model that you give another `id` starts at zero.

**A mistake never means “no limit”:** a model without a pool or in two, a limit with a wrong name or without a value. [`/ready`](#health-and-readiness) then answers `503`, and a translation whose chain has such a model gets `500` `MODEL_SETTINGS_INVALID` before anything is sent, also when only the last model is wrong. The log names the model. Translations with other models, and glossaries, go on. Both judge by the limits the coordinator runs with. After a deploy that adds the first pool on Workers, those can still be the old ones for some minutes: `/ready` already says `200`, and until then only the slots hold, not your provider's limits.

**What a request does without a free slot:**

- **It waits for its first one for at most a fifth of its [time limit](#limits-of-a-translation-request),** so up to 10 of the 50 seconds, once for all its locales and models. The check of the limits is part of it. It keeps half a second for each answer that it may still need from the coordinator, for five models at most. Beyond the first half second, that is never more than half of the wait. So it asks for a single model for 9.5 seconds, for the first of two for 9, and for the first of five for 7.5. A slot that gets free later isn't waited for. If the first model of the chain has none by then, it takes one of the next model that is free. If there is none, or it is already clear that none comes in time, the answer is `503` `CAPACITY_UNAVAILABLE`, or a `500` `TRANSLATION_FAILED` when something else is wrong too, such as a message that can't be read. Either way, nothing was sent and nothing was paid.
- **A slow coordinator can still use up that time.** When each answer takes half a second or longer, the wait can end before a free model is asked, and the answer is the same `503`. And because the next model takes over a little before the wait ends, a text can come from that one although the first would have had a slot a moment later. Then its price and its wording are that model's.
- **These 10 seconds are also all it waits for a model that has another one after it,** over all its locales, calls and retries. Once they are used up, it takes such a model only when that has a free slot right then, and otherwise the next one. So one document can have texts from two models. For the last model of a chain, after the first call, only the request's own time limit counts.
- **Whatever gets no slot until time runs out** fails with `CAPACITY_UNAVAILABLE`, and what is finished is the answer: a `200`. If nothing is, the answer is the same `503` as long as no call was sent and no text failed for another reason. Otherwise it is a `500` `TRANSLATION_FAILED`.
- **A call that is larger than a whole minute of its model's `tokensPerMinute`** is never sent, and doesn't go to another model because of that. Its texts fail with `SEGMENT_TOO_LARGE`, or the request with `REQUEST_TOO_LARGE` when that is true for every call and nothing else is wrong.
- **When the coordinator can't be reached,** no further call starts, and the texts still to do count as without a slot. Before the first call, that is the same answer, and the [log](#request-ids-and-logs) has the coordinator's error. Later, the answer is what is finished, or a `500` when nothing is. No answer from it counts the same, once the wait is over.

A repeat that gets a kept answer, and a request that is refused, need no slot.

**When to try again** is in `retryAfterSeconds` in the body, whenever a text has `CAPACITY_UNAVAILABLE`, whatever the status. A `503` has the same number in `Retry-After`. It is the time until a limit per minute opens again, or until the end of the pause your provider asked for, which can be hours. For each text the first model of its chain to open counts, and then the text that waits longest. When only the slots are taken, nobody knows, and it is 5 seconds. After a `503` or `500`, repeat with the same [`Idempotency-Key`](#repeating-a-request). A `200` is kept, so send its missing texts with a new one.

**A text can have several errors.** Before you choose what to send again, group `errors` by locale and `segment`. A text whose only code is `CAPACITY_UNAVAILABLE` wasn't sent to a model in this request. With another code beside it, it may have been sent and paid, so sending it again can cost again. Sending a text that wasn't sent is a normal, paid call.

```js
// For each locale on its own: the same segment in another locale is another text.
const notSent = ({ errors }) => {
  const others = new Set(errors.filter((e) => e.code !== "CAPACITY_UNAVAILABLE").map((e) => e.segment));
  return errors.map((e) => e.segment).filter((segment) => !others.has(segment));
};
```

**What it costs.** Counted on a local Workers runtime, for one call to the AI:

| What happens                                                       | Requests to the Durable Object | Rows written |
| :----------------------------------------------------------------- | -----------------------------: | -----------: |
| It gets a slot at once                                             |                              2 |            2 |
| It waits for its slot                                              |                              2 |            1 |
| It gets none                                                       |                              1 |            0 |
| It gives its slot back while a background job is in line for one   |                              2 |            4 |
| Each further 25 seconds it waits                                   |                              1 |            0 |
| Once for each request, to check the limits                         |                              1 |            0 |
| It asks a model that has no slot, before the next model takes over |                              1 |            0 |

So the 100,000 rows a day of the Workers Free plan are enough for about 50,000 calls to the AI, or 25,000 when every slot goes on to a job.

**On Workers,** [`waitUntil`](#wait-until) is needed to give a slot back when the caller has left. Without it, the slot can stay taken for `permitMs`. Cloudflare lets that work go on for up to 30 seconds after the answer, so a slot that the coordinator grants even later also stays taken until then. The app also has to [hear that the caller left](#limits-of-a-translation-request), or the calls of a request that nobody waits for keep their slots.

## Model settings

The deployment decides which models exist; each layer decides which of them its translations use. [Translation requests](#translating-text) use what applies to their content source and target locale.

```ts
createConstellation({
  // …
  models: {
    available: [
      { id: "@cf/deepseek-ai/deepseek-v3", label: "DeepSeek", price: { inputPerMillion: 0.27, outputPerMillion: 1.1 } },
      { id: "@cf/openai/gpt-oss-120b", label: "GPT" },
    ],
    limits: { maxTokens: 8192, temperature: 1 },
  },
});
```

- **`available`** is the outer limit, in order. With no settings anywhere, every model is allowed and the first one translates. `label` is what the app shows; `price` (US dollars per million tokens, PolyStella's `ModelPrice`) is optional, and [other sources](#model-prices) can give one. A bad option stops the app at startup. The generated apps keep the Workers AI list in `src/models.ts`, and the Node app its Anthropic list in `src/anthropic-models.ts`, without prices, which they [read](#model-prices); leave `models` out to turn model settings off.
- **`limits`** caps output tokens, temperature and the three timeouts (total, first token, idle) for every setting and request. A limit left out takes PolyStella's ceiling, the same as EmDash's: output tokens from 256 to 131,072, temperature from 0 to 2, timeouts from 1 second to 10 minutes. Claude models before 4.7 take a temperature from 0 to 1 only, which PolyStella's provider enforces.

<a id="model-prices"></a>**Model prices.** A price set on the **Models** screen wins, then a `price` in `available`. For models without one, `modelPrices` says where to read list prices:

```ts
import { waitUntil } from "cloudflare:workers";

createConstellation({
  // …
  modelPrices: {
    workersAI: { binding: env.AI }, // or { accountId, apiToken }
    modelsDev: ["anthropic"],
  },
  waitUntil, // Workers only
});
```

- **`workersAI`** reads the Workers AI model catalog, and comes first.
- **`modelsDev`** reads [models.dev](https://models.dev), a public list of model prices, for the provider ids you name. Sellers price the same model differently, so name the ones you pay; the first that has the model counts. It is off unless you set it. No key, text or setting is sent, but on Workers the request names your zone in its `CF-Worker` header, as every request from a Worker does.
- **[`waitUntil`](#wait-until)** keeps a refresh running after the answer. Without it, a Worker can stop every refresh before it ends.

Prices are kept in the database, shared by every copy of the app, and read again once a day, or an hour after a failure. A refresh starts once the web app's data or a translation has been answered, so no answer waits for it, and the first ones after a new model or source have no estimate. When a source fails or drops a model, the last price stays, and each source that failed prints one line in the log. A price of 0 for both input and output counts as no price, because lists use it for models sold in a subscription.

The **Models** screen shows each price with its source and age. Anyone who may publish on Shared · all locales can set a price there, for any model and with or without `modelPrices`, and it applies to the whole installation at once. Typed in, 0 means free. Removing it shows the next source's price again. **Update prices now** reads the sources at once, at most once a minute, counting the daily refresh; it never changes a price set on the screen, and says so when a source fails.

From models.dev, the app uses the base price for input, cached input and output. It ignores higher prices for long prompts, which start above the longest prompt PolyStella sends, and a separate price for reasoning, which it counts as output. The file is about 7.5 MB, so on Workers `modelsDev` needs a paid plan: reading it takes more processor time than a free one allows per request.

Each of the six layers can set, on the **Models** screen or with `POST /api/model-settings`:

| Setting                 | Inherits how                                                                                                                                                                               |
| :---------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chain                   | The narrowest layer with a chain wins, replacing the whole chain below it. The first model translates; the others take over, in order, when it fails.                                      |
| Allowed models          | Narrows what the layers below allow; the effective list is what every layer allows. A layer can only pick from what the layers below it allow, so a source can't widen its project's list. |
| Output tokens, timeouts | Each from the narrowest layer that sets it, else PolyStella's default for the model.                                                                                                       |
| Temperature             | The same, and a layer can choose to send none, so a model that refuses a temperature can sit below a layer that sets one. A temperature is refused for a model that doesn't accept one.    |

The screen leads with the chain each language ends up with, such as “Português (Portugal): DeepSeek, then GPT”, with list prices; **Show details** adds which layer each value comes from.

Changes apply at once, with no draft or approval, but need a person with a publish grant on that layer (service accounts can't change them), and every change shows up in activity. They aren't in bundles, so they cut no release. A save that would leave another project, source or language (the ones content is written in included, since a request can translate into them) unable to translate — a chain using a model it no longer allows, no model at all, or a temperature its model refuses — is refused with what would break and how to fix it; the screen shows the same preview before saving. Views already failing the same way, or left with no allowed model before and after, don't block a save, so a broken chain can be fixed one step at a time. A save also fails, asking you to reload, when someone changed the same layer since you loaded it, or when a model setting or publish landed at the same moment. A publish isn't blocked by model settings: if it brings an inherited chain and a narrower list together (a new language, say), that language shows as failing until someone fixes it. A publish deleting a project or source, or removing a language from a project or source, deletes the settings stored for it; its preview lists them, and if they change before it's published it asks for confirmation again. Shared settings for a language no project lists any more stay stored and can only be reset. They still apply to translation requests into that language while a project or content source is written in it, and otherwise apply nowhere. The Models screen lists stored settings its pickers can't select, with a Reset button.

If the deployment later drops a model a chain names, requests for that chain fail with `MODEL_SETTINGS_INVALID`, and the log names the layer, until someone changes it. The same code stands for [a model without limits](#sharing-the-ais-capacity) in an installation that shares its capacity. A stored value above a limit the deployment lowered later is ignored, the next layer's value applies, and the screen warns about it.

`resolveModelSettings` (root export) works out each request's settings. [A request](#instructions-and-model) may name a model and replace the limits within the deployment's. A model outside the effective list is an error, never swapped for another; every fallback is checked the same way. Settings changes won't touch cached translations once translations are cached: the model is part of the cache key, so a different model simply misses the cache, while token limits, timeouts and temperature aren't, so earlier results stay valid. Cache bypass skips both reading and writing the cache: it gives a fresh answer for that one call, and the next normal call still gets the earlier cached one.

## Formats

Formats export one project's default source and locale, or import entries into the draft. The built-in is `polystellaYaml` (export only). Add your own, for example to import from another tool, with the `formats` option:

```ts
import { type GlossaryFormat, builtInFormats } from "@cloudflare/polystella-constellation";

const myFormat: GlossaryFormat = {
  id: "my-format",
  label: "My format",
  export: ({ workspace, releases, project, locale }) => ({ name: `${project}-${locale}.txt`, contentType: "text/plain", content: "…" }),
  import: ({ content, target, workspace }) => [/* entities */],
};

createConstellation({ /* … */ formats: [...builtInFormats, myFormat] });
```

`workspace` has every project, but only the entries of the shared lists and of one project: the `project` you export, or the project of `target` when you import. An export sees the published entries, an import sees them with the drafts applied. If `import` returns an entry for a layer of another project, it runs again with that project's entries too, and only what it returns the last time is saved. So a file with its own layers should return an entry for every layer it names, also where it found no match.

Imported entries go through the same validation as edits from the app.

## API

There are three groups of endpoints: the workspace endpoints in the first table, the sign-in endpoints in the second (only with `passkeys()`), and the machine endpoints in [Service accounts](#service-accounts) and [Bundles](#bundles), which take a service account credential instead of a sign-in. Apart from these, [`/health` and `/ready`](#health-and-readiness) are for monitors and the [OpenAPI document](#openapi-document) is for tools; they take neither.

### OpenAPI document

`GET /api/v1/openapi.json` answers an OpenAPI 3.1 document of [translation requests](#translating-text), [bundles](#bundles), `/health` and `/ready`, to generate a client from or to read in an API tool. The `requests` endpoints and the web app's own endpoints aren't in it. The same document is in the repository as [`openapi.json`](./openapi.json).

It needs no key, and anyone who can reach `/api/v1/*` can read it. It holds nothing about your installation: no projects, locales, models or hosts, and the limits it names are the defaults.

Its `info.version` is the version of the API's description, not of this package. Version 1 is the `v1` in the URL: answers can gain fields and codes, so accept ones you don't know. Code fields are plain strings, with the known codes in their description and in `x-extensible-enum`.

### API reference

Every installation shows the OpenAPI document as pages at `/reference/`, with **Try it** to send requests from the browser. A key typed there goes only to your installation. The browser keeps it only if you tick **Remember in this tab**; what you put in the other fields, including text to translate, stays in that tab until you close it. A duplicated tab starts with a copy of both, and signing out of the web app removes neither, so on a shared computer press **Clear** and close the tab.

The reference is static pages, like the web app. Behind Cloudflare Access only people who can sign in see it; with passkey sign-in, anyone who can open the app can read it. To turn it off, pass `reference: false` to `nodeHandler`, or on Workers add `"/reference"` and `"/reference/*"` to `run_worker_first`. It then answers `404`.

### Request IDs and logs

Every answer from the app has an `X-Request-Id` header, and a JSON error carries the same value as `requestId`, such as `{ "error": "No such request", "requestId": "…" }`. The app makes the ID itself and ignores one the caller sends. An unexpected error answers `500` with `{ "error": "Something went wrong", "requestId": "…" }`.

The app prints one JSON line per request, so the ID a caller got leads to one record (formatted here to read):

```json
{
  "requestId": "0b6f3c1e-6a2d-4c0e-9a4b-2d1f0c9e8a77",
  "method": "GET",
  "route": "/glossaries/{project}/{source}.json",
  "status": 200,
  "durationMs": 12,
  "serviceAccountId": "5f0d…"
}
```

`route` is the route's shape, never the path that was called (`other` when no route matches), and `serviceAccountId` is there once a service account has proved itself. An unexpected error, a failed readiness check and a [full database](#when-the-database-fills-up) add `error`, the last one also to requests that succeed: the error's name, message and stack, then those of its `cause`. Email addresses and long key-like strings are masked in the message, and a `SyntaxError` keeps no message, which would quote the text it couldn't read.

A [translation](#translating-text) adds `translation`: the project, source and release, the text's language and size, each locale's error and warning codes, the models called, `usage` and how often each kind of provider error happened (such as `{ "http_503": 2 }`). A refused request adds only its `code`, and a [repeated](#repeating-a-request) one only `replayOf`. When the caller leaves or time runs out before the calls can start, the record has only the `code` too, `CANCELLED` or `DEADLINE_EXCEEDED`. After that it is the longer one, for a caller who left with the `status` `cancelled` and what was spent. With [shared capacity](#sharing-the-ais-capacity), `waitedMs` says how long the request waited for its first slot, also when it was turned away with `CAPACITY_UNAVAILABLE`. An `Idempotency-Key` is never logged. A provider's own error text is never kept. Neither are `instructions`, `context.document` or the name of a model that was refused.

The app puts no bodies, query strings, translated or glossary text, keys, cookies, headers or email addresses in a record. An error's message is whatever your storage or sign-in reported, so the masking is a safety net there, not a promise. To send records somewhere else, pass `log: (record) => …` to `createConstellation`. Keep it quick: it runs before the answer is sent, and it isn't awaited, so on Workers work it starts and leaves running may be cut off.

A body over 16 MB is refused with `413`. On Node, `nodeHandler` takes a lower cap as `maxBodyBytes`. It answers one kind of request itself, without an ID or a record: a full URL as the target, which never leads to one of the app's routes.

### Health and readiness

| Endpoint      | Says                                                                                                                                                                                                                                       |
| :------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health` | `200` `{ "status": "ok" }` while the process runs. It touches no storage.                                                                                                                                                                  |
| `GET /ready`  | `200` `{ "status": "ready" }`, or `503` when the database or the snapshot store doesn't answer, `admins` is empty, `translator` throws, or the [shared capacity](#sharing-the-ais-capacity) doesn't answer or has a mistake in its limits. |

`/ready` reads from the database and the snapshot store and makes no model call, so an installation that only serves glossaries is ready. The answer never says what is wrong; the log record's `error` does. It doesn't look for release files: a store that answers but has lost them, such as a Node `snapshots` folder left out of a restore, is still ready while bundle downloads answer `404`. A database that is [almost or completely full](#when-the-database-fills-up) is ready too. So can an app be right after a deploy, while its shared capacity still runs the version before and gives no slots: translations then answer `503` for some minutes, and nothing is sent.

The app asks for no sign-in on either, but **a sign-in proxy in front may still block them**. If a load balancer or monitor can't sign in, let `/health` and `/ready` past the proxy (in Cloudflare Access, as public path overrides). Anyone who reaches them can then make `/ready` read storage, so rate-limit it on the open internet.

On Workers, both paths must reach the Worker rather than the web app: list them in `run_worker_first`, as in [On Cloudflare Workers](#on-cloudflare-workers). **An app generated from an earlier template needs this added to its `wrangler.jsonc`**, or both paths answer `200` with the start page whatever state the app is in:

```jsonc
"run_worker_first": ["/api/*", "/glossaries/*", "/health", "/ready"],
```

On Node, `nodeHandler` already passes both to the app, so upgrading the package is enough.

### Workspace endpoints

The workspace endpoints need a signed-in user, whoever the configured `identity` returns; without one they answer 401. Every `POST` body, here and under `/api/auth/*`, must be JSON with `content-type: application/json`, which also stops other sites from posting with a user's sign-in cookie. Add `?answer=overview` to a workspace write, as the app does: it then answers the body of `GET /api/overview` (the `ConstellationOverview` type from `/server`), and without it answers 400 and changes nothing. These answer something else, and need no `?answer=overview`: creating a service account answers `{ "id" }`, plus `"key": { "id", "secret" }` when the body has a `key`, and adding a key answers `{ "id", "secret" }`, the only times a key is shown; saving to the draft answers only the entries it was sent (see `POST /api/drafts`); and a preview, headlines and a price refresh answer what their row below says. Import adds `imported`, the number of entries it saved, `conflicts`, what the file says for the entries it left out, and `theirs`, the drafts of those. `GET /api/export` answers the exported file.

| Endpoint                                                          | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| :---------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/overview`                                               | `me`, releases, people, service accounts and their credentials (never a key or its hash), pins and fetches per source, deleted source ids, review flags, requests, activity, formats and, for admins, the [size of the database](#when-the-database-fills-up). Of the entries and drafts only the projects and inflection rules, with three fields to [load the rest](#one-glossary-at-a-time): `publish`, `layers` and `sourcesWithEntries`.                                                                    |
| `GET /api/glossary?layer=…`                                       | The published `entries` and the `drafts` of [the layers you name](#one-glossary-at-a-time), each `layer=project:source:locale`, at most 100, with their marks. 404 for an unknown project.                                                                                                                                                                                                                                                                                                                       |
| `GET /api/glossary/same?list=…&text=…&view=…`                     | Every published or drafted entry and marker with this `text`, in any capitalisation, that decides what the content sources of `view`, a layer of a project or the shared lists, get for that entry of `list` (`rules`, by rule id, `dnt` or `terms`). 404 for an unknown project.                                                                                                                                                                                                                                |
| `GET /api/rules/{ruleId}/overrides`                               | The `layers` that have their own version of a rule, with the drafts applied; 404 when there is no such rule.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GET /api/drafts`                                                 | Every draft by layer: who changed something, and each draft's `ref` and `version`, without what it says.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/drafts/headlines`                                      | What a list calls the drafts in `refs` (at most 100): kind, title, who and when.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GET /api/drafts/{ref}`                                           | One `draft` in full, and the layer of the entry it `overrides`; 404 when it's gone.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/drafts`                                                | Save or delete `items: [{ after, base }]` in the shared draft; `after` is the entry, or null with its `ref` to delete it. `base` is the entry as the person saw it, or null for a new one. Answers `{ drafts, gone: [{ ref, published }] }`: the drafts of those entries, and what is published for those without one, with the [marks](#one-glossary-at-a-time) of their glossaries. 409 with the same body for the entries someone else changed since, saving none; send their text as `base` to save over it. |
| `POST /api/drafts/discard`                                        | Drop `drafts: [{ ref, version }]`, each with the `version` you showed; one that is already gone is fine. 409, dropping none, when one was stored again since.                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/preview`                                               | What a publish, an approval or a change to a project [would do](#previewing-a-publish), writing nothing.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/publish`                                               | Publish `drafts: [{ ref, version }]` in layers you have grants for. Needs the `fingerprint` of their [preview](#previewing-a-publish), and answers 400 without one. 409, publishing nothing, when a draft was stored again since or is gone, or when what the preview showed changed since. `movePins: [{ project, source }]` moves those pinned sources to the release this publish cuts for them, with the same grant as pinning.                                                                              |
| `GET /api/requests/{id}`                                          | One pending request with all its changes, and in `words` what a list calls each of them (`{ kind, title }`, in the same order); 404 when there is none, 409 once it's settled.                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/requests`, `/api/requests/{id}/{action}`               | Ask for approval of `drafts: [{ ref, version }]`, with the same 409 as publishing; approve (with `confirm` once the preview changed), ask for changes, or withdraw.                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/projects/{project}/pin`                                | Pin one of its sources (`{ source, release }`) to a release, or follow latest (`release: null`); needs a grant covering that source with locale `*` (every locale; a grant for the All-locales layer is not enough).                                                                                                                                                                                                                                                                                             |
| `POST /api/service-accounts`                                      | Create a service account from `{ name, grants, key? }`, each grant `{ project, source, locale, permissions }`, and `key` `{ name, expiresAt? }` (admins).                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/service-accounts/{id}`                                 | Set its name, grants and `disabled` flag (admins).                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/service-accounts/{id}/keys`, `/identities`             | Add a key from `{ name, expiresAt? }`, or link a machine identity from `{ name, subject, expiresAt? }`, where `subject` is the Client ID (admins).                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/service-accounts/{id}/credentials/{credential}/revoke` | Revoke a key or a linked identity (admins).                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /api/people`                                                | Set a person's name and publish grants, each `{ project, source, locale }` (admins).                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/reviews/keep`                                          | Keep flagged entries as they are (`{ flags: [{ ref, at }] }`); needs a grant on each entry's layer.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/model-settings`                                        | Set (`settings`) or reset (`settings: null`) one layer's model settings, with the `revision` you loaded (0 when unset). People only, with a publish grant on that layer.                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/model-prices`                                          | Set one model's price (`{ model, price }`, in US dollars per million tokens), or remove it with `price: null`. People only, with a publish grant on Shared · all locales.                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/model-prices/refresh`                                  | Read the price sources now; answers `{ failed }`, the sources that couldn't be read. Same grant; 429 with `retry-after` within a minute of the last read.                                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/export`, `POST /api/import`                             | Run a format. An import leaves out entries that someone else has a different draft of.                                                                                                                                                                                                                                                                                                                                                                                                                           |

In the overview, a request has no `changes`. It has `changeCount` and `scopes`, the layers it writes to, and the web app loads the changes when someone opens the request. A request made before this version was installed has both worked out by the database on every load, until it's settled. Once settled, it says `changeCount: 0` and no `scopes`. After an update, a browser tab from before it is told to reload when it next publishes or changes anything; saving to the draft goes on working.

Saving, deleting, importing, withdrawing and asking for changes answer `413` when all drafts together would take more than 10 MB (see [How much it can hold](#how-much-it-can-hold)). Asking for changes on a service account's request never does, because its changes don't go into the drafts.

For admins, the overview also has `database`, the [size of the database](#when-the-database-fills-up); for everyone else, and when the size isn't known, it is `null`. Any `POST` here answers `507` when [there is no room left](#when-the-database-fills-up).

With `passkeys()`, `/api/auth/*` signs people in. Creating a passkey and signing in each take two calls: `options` returns a challenge for the browser's passkey prompt, and `verify` checks the passkey's answer and sets the session cookie. These endpoints answer small JSON bodies of their own, except `revoke`, which is a workspace write and takes `?answer=overview`. They work without a session, except where noted:

| Endpoint                                              | Does                                                                                                                                             |
| :---------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/auth/status`                                | `{ "setup": true }` until someone has a passkey.                                                                                                 |
| `POST /api/auth/register/options`, `/register/verify` | Create a passkey: the first admin's (`{ email, name }`), with a sign-in link (`{ token }`) or with an operator's recovery link (`{ recovery }`). |
| `POST /api/auth/sign-in/options`, `/sign-in/verify`   | Sign in with a passkey.                                                                                                                          |
| `POST /api/auth/sign-out`                             | End the session.                                                                                                                                 |
| `POST /api/auth/links`                                | Make a sign-in link (signed in; admins for anyone, others for themselves).                                                                       |
| `POST /api/auth/revoke`                               | Remove someone's access (admins).                                                                                                                |

#### One glossary at a time

The app loads `GET /api/overview`, and then only the layers of the glossary someone opens, with `GET /api/glossary`. It keeps what it loaded and compares marks to know what to load again. A layer is written `project:source:locale`: `shared` for the shared lists, `all` for every content source and `global` for every language. One screen is up to six layers.

The overview has projects and inflection rules, which the glossaries of their layers send again, so merge by ref. A glossary answers `{ publish, layers, entries: [{ position, entity }], drafts }`. Put entries in order of `position`, and drafts in order of `at` and then `stored`, also across answers: rule order depends on it. A draft is `{ id, ref, scope, before, after, by, at, version }`, plus `stored`. An entry whose waiting draft is in another layer comes with both, so it can show up in two answers. Entries that a deleted project left behind are in their own layers, and nowhere in the overview.

To know whether a layer you have is still current, compare two values, which the overview, a glossary and a save all answer:

- `publish`, the number of the last publish. Published entries only change in a publish, so with another number, load your layers again.
- `layers["blog:all:de-DE"].mark`, which is another text after any change to the layer's drafts. `drafts` beside it is how many there are; a layer that isn't in the overview has none. `moved` is a mark of its own for drafts in other layers whose published entry is in this one. A save leaves `moved` out.

A glossary's marks are made from the drafts in the same answer, so they never promise more than you got. A save answers the marks of every layer its entries' glossaries are made of, read after it wrote: put the drafts it answers in place of yours, and when a layer's mark isn't the one of your drafts (`markOf` in [`marks.ts`](./src/marks.ts)), someone else changed something there. When someone stored another text over yours just after the write, your draft comes back with the version `replaced`, which never gives the layer's mark. While people publish without a pause, `GET /api/glossary` and `GET /api/glossary/same` answer 503 after three tries; the overview then has the number from before it was read, so the next comparison loads it again.

`sourcesWithEntries` lists the content sources with entries of their own, as `project:source`, with the drafts applied. A save answers the same as `{ "blog:mobile": true }`, for its own content sources.

#### Previewing a publish

`POST /api/preview` takes one of three:

- `drafts: [{ ref, version }]` answers `publish`, the ones you can publish now with their `fingerprint`; `request`, the ones that need approval; and `discarded`, the drafts a removal among them would discard. It answers 409 like publishing does.
- `request`, the id of a pending request, answers what approving it does now, with the `confirm` for it. `moved` is true when that's no longer what it did when it was made.
- `project: { id, after }` answers what publishing the project like that would remove, or null when that's nothing. `after: null` deletes it.

The first two also have `sources`, with each content source's release and changed lines. Their `diffs` hold places in `lines`, so a line that changes many sources is sent once. For drafts, they are about `publish`, or about `request` when you can't publish any.

`POST /api/publish` needs `publish.drafts` and `publish.fingerprint`, so it publishes only what you saw. A script that publishes has to ask for a preview first too. It answers 409 when that changed, with the code `PUBLISHED_SINCE` when someone else published in between. If they published one of the drafts you sent, the 409 says that drafts changed or are gone instead, without a code.

### How much it can hold

Nothing reads everything at once: opening the app reads an overview and one glossary, saving an edit only the entries it changes, what they are checked against and the size of each draft, an export the shared lists and one project, and an import also each other project it writes into. What's left to plan for is **how big one project gets** and **the drafts**. On Workers, **memory is the first limit you meet**: a Worker has 128 MB for everything it does at one moment, for everyone using it.

**One project.** Published entries have no limit, but about **5 MB in one project is comfortable, and 10 MB works**. 10 MB is also the most we tried on a deployed Worker. With short texts, 10 MB is about 44,000 preferred translations. This is how much one project with one language needed:

| Published in one project | Open it, once and twice at once | Publish one word | Import, once and twice at once |
| :----------------------- | :------------------------------ | :--------------- | :----------------------------- |
| 5 MB                     | 64 and 96 MB                    | 48 MB            | 48 and 80 MB                   |
| 10 MB                    | 96 and 128 MB                   | 80 MB            | 80 and 112 MB                  |
| 20 MB                    | 192 and 224 MB                  | 96 MB            | 112 and 208 MB                 |

With 10 MB in the project, previewing that word took 80 MB too, also for two people at once. One previewing while another publishes took 96 MB. A preview and a publish each read a project 10,000 entries at a time, so 44,000 entries take five queries instead of one. Each is one more trip to D1: with the database on another continent, this added 2 to 4 seconds to a preview or a publish of one word.

The same entries spread over more projects and languages take much less: 10 MB over 10 projects in 5 languages each needed 48 MB at most for any of these.

**All drafts together can take 10 MB.** A save, a deletion or an import that would take them over it is refused with `413` and changes nothing, unless it makes the drafts smaller. So is withdrawing a request or asking for changes, which put its changes back into the drafts: the request then stays pending. Publish or discard drafts to make room; that, asking for approval and approving always work. A `507` is something else: [the whole database is full](#when-the-database-fills-up), so publishing doesn't work either. With short texts, 10 MB is about 18,000 edited preferred translations: a draft of an edit keeps the entry as it was and as it becomes.

Publishing many drafts at once takes the most memory. With 10 MB published over 10 projects:

| Drafts | Publish them all | Two people previewing them all at once |
| :----- | :--------------- | :------------------------------------- |
| 5 MB   | 48 MB            | 96 MB                                  |
| 10 MB  | 80 MB            | 128 MB                                 |

So full drafts publish in one go, but two people previewing all of them at the same moment can be too much: it worked on a deployed Worker, but only one pair of previews ran in the same Worker at once when we tested this version, so that says little about the room left. With everything in one project, publishing 10 MB of drafts needed 112 MB.

**When a publish is too large** for the Worker, it fails. It publishes all or nothing, so reload to see whether it went through. If it didn't, publish in parts: tick fewer drafts, say one project or language at a time. A publish reads each project it changes as a whole, so parts don't help a project that is too big on its own.

- **How this was measured:** in Node, as the smallest heap that worked, in steps of 16 MB, with short preferred translations into Japanese and the way D1 hands over its rows imitated. For publishing and previewing, 8 of 8 runs had to work; opening and importing were measured with single runs. Long texts need less memory per MB than many short ones.
- **On a deployed Worker** we tried 10 MB published, in one project and over 10 projects, and 10 MB of drafts over 10 projects. Everything worked, with at most 4.3 s of CPU time per request. A Worker doesn't report its memory, so this shows what worked, not how much room was left. Not tried there: 20 MB, 10 MB of drafts in one project, one person previewing while another publishes, two imports at once, and long texts.
- **Releases** count too, at about 400 bytes each, or 2.4 kB with the longest note.
- **D1** also stops a query whose result is over about 50 MB. Memory runs out long before that.
- **On Node** the process has the memory you give it, so there the limit is yours.

## Local development

```sh
pnpm playground:constellation:dev
```

This runs the app with the real API on a SQLite file in `packages/constellation/.data/`, seeded with sample data. Delete the folder to start over. You're signed in as `inger@example.com` (admin); set `CONSTELLATION_USER=roberta@example.com` to try the approval flow as someone else, or `CONSTELLATION_PASSKEYS=1` to try passkey sign-in (set up as `inger@example.com`).
