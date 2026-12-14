# @cloudflare/polystella-constellation

Constellation is a central place where teams manage the glossaries of many PolyStella sites: style rules, Do not translate lists, terminology, and notes for people. They edit shared drafts, publishes them as numbered releases, and each site's build fetches **one bundle with every locale** in a single request.

> **Status:** private and in development. Not published to npm yet.

## How it works

Every entry lives in a **layer**. A view of a site and locale merges four layers, highest priority first:

| Layer              | Example        | Applies to                 |
| :----------------- | :------------- | :------------------------- |
| Site · locale      | Blog · de-DE   | One site, one language     |
| Site · all locales | Blog           | One site, every language   |
| Shared · locale    | Shared · de-DE | Every site, one language   |
| Global             | Global         | Every site, every language |

- **Rules** are matched by `ruleId`; a higher layer replaces a lower one. A rule can be sent always, only when the text contains some terms, or only when it matches a pattern. Patterns are JavaScript regular expressions that run with no flags, exactly as PolyStella runs them, so they are case-sensitive. Add `[Aa]`-style classes to match both cases.
- **Do not translate** lists add up from Global upwards. A higher layer can remove an inherited term. Adding the same term again with other settings keeps both entries, so to turn off Match case or Plurals, remove the term and add it back.
- **Terminology** (preferred translations) belongs to a locale; a higher layer replaces a lower one, and terminology beats Do not translate.
- **READMEs** ("For Humans") are notes for the team. They are never sent to the model.
- A site can switch off any shared list and start from nothing.

Edits go into a draft shared by the whole team. People publish the layers they have grants for and ask a publisher to approve the rest. Each publish cuts a release for every site whose glossary actually changed. Release numbers count per site; each language also has its own version per site that only moves when that language changes, so unrelated edits don't re-translate a site.

## Packages and subpaths

| Subpath       | Contents                                                                                                                   |
| :------------ | :------------------------------------------------------------------------------------------------------------------------- |
| root          | Types and pure logic: layers, merging, drafts, releases, bundles, export and import formats. Web APIs only.                |
| `/server`     | `createConstellation()`: the HTTP API and bundle endpoint as a `fetch(request)` handler, plus portable ports and adapters. |
| `/cloudflare` | D1 database, R2 snapshot store and Cloudflare Access sign-in adapters.                                                     |
| `/node`       | SQLite (Node's built-in `node:sqlite`) and file snapshot adapters.                                                         |
| `dist/ui`     | The prebuilt web app. Serve it as static files next to the handler.                                                        |
| `template/`   | The app `polystella-constellation init` writes.                                                                            |

The root, `/server` and `/cloudflare` run on Workers without `nodejs_compat`.

## Running it

The quickest start is a generated app for Cloudflare Workers (D1, R2 and Access), with a README that walks through setup and an example format to adapt:

```sh
npx @cloudflare/polystella-constellation init my-glossary
```

The package isn't on npm yet. Until it is, run `node packages/constellation/dist/node/cli.js init my-glossary` from a built PolyStella checkout, then point the app's `@cloudflare/polystella-constellation` dependency at `packages/constellation` (for example with `link:`).

To wire it up yourself, `createConstellation` needs four things:

- `db`: a SQL database (SQLite dialect). The schema migrates itself on the first request.
- `snapshots`: where release bundles are stored. Keys never change once a release points at them.
- `identity`: who sent a request. Constellation stores people and their publish grants itself.
- `admins`: emails that can publish everywhere and manage people.

### On Cloudflare Workers

```ts
import { access, d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { type Constellation, createConstellation } from "@cloudflare/polystella-constellation/server";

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
    });
    return app.fetch(request);
  },
};
```

```jsonc
// wrangler.jsonc
{
  "main": "./worker.ts",
  "compatibility_date": "2026-08-28",
  "assets": {
    "directory": "./node_modules/@cloudflare/polystella-constellation/dist/ui",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/glossaries/*"],
  },
  "d1_databases": [{ "binding": "DB", "database_name": "constellation", "database_id": "<id>" }],
  "r2_buckets": [{ "binding": "SNAPSHOTS", "bucket_name": "constellation-snapshots" }],
}
```

### Elsewhere

Any host that speaks `Request`/`Response` works. On Node, use `sqlite(path)` and `fileSnapshots(directory)` from `/node`. For identity, `trustedHeader("x-forwarded-email")` reads a header set by a sign-in proxy; only use it when nothing can reach the app around the proxy.

## Bundles

Each site has an access token, rotated from the app and stored only as a hash. Builds fetch:

- `GET /glossaries/{site}.json`: the release the site is pinned to, or the latest.
- `GET /glossaries/{site}@{release}.json`: an exact release.

Send the token as `Authorization: Bearer <token>`. The response:

```json
{
  "site": "blog",
  "release": 12,
  "locales": {
    "de-DE": {
      "version": "3",
      "doNotTranslate": ["Workers", { "term": "API", "matchCase": true }, { "term": "Worker", "plurals": true }],
      "preferredTranslations": { "data center": "Rechenzentrum", "zone": { "translation": "Zone", "plurals": false } },
      "styleRules": [{ "category": "Numbers", "instruction": "Use a comma as the decimal separator.", "when": { "pattern": "\\d" } }]
    }
  }
}
```

An entry switches to its object form only when it sets **Match case** or a **Plurals** value that differs from PolyStella's default: plurals are matched for terminology and not for Do not translate.

## Formats

Formats export one site and locale, or import entries into the draft. The built-in is `polystellaYaml` (export only). Add your own, for example to import from another tool, with the `formats` option:

```ts
import { type GlossaryFormat, builtInFormats } from "@cloudflare/polystella-constellation";

const myFormat: GlossaryFormat = {
  id: "my-format",
  label: "My format",
  export: ({ workspace, releases, site, locale }) => ({ name: `${site}-${locale}.txt`, contentType: "text/plain", content: "…" }),
  import: ({ content, target, workspace }) => [/* entities */],
};

createConstellation({ /* … */ formats: [...builtInFormats, myFormat] });
```

Imported entries go through the same validation as edits from the app.

## API

All endpoints except bundles need a signed-in user. `POST` bodies must be JSON with `content-type: application/json`, which also stops other sites from posting with a user's sign-in cookie. Write endpoints answer the same body as `GET /api/state` (the `ConstellationState` type from `/server`), so the app never shows stale published entries. Token rotation is the exception: it answers `{ "token": "…" }`, the only time the token is shown.

| Endpoint                                                | Does                                                                                                          |
| :------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------ |
| `GET /api/state`                                        | Everything the app shows: published entries, drafts, releases, people, delivery, requests, activity, formats. |
| `POST /api/drafts`                                      | Save or delete entries in the shared draft.                                                                   |
| `POST /api/drafts/discard`                              | Drop drafts.                                                                                                  |
| `POST /api/publish`                                     | Publish drafts in layers you have grants for.                                                                 |
| `POST /api/requests`, `/api/requests/{id}/{action}`     | Ask for approval; approve, ask for changes, or withdraw.                                                      |
| `POST /api/sites/{site}/token`, `/api/sites/{site}/pin` | Rotate a site's token; pin it to a release or follow latest.                                                  |
| `POST /api/people`                                      | Set a person's name and publish grants (admins).                                                              |
| `GET /api/export`, `POST /api/import`                   | Run a format.                                                                                                 |

## Local development

```sh
pnpm --filter @cloudflare/polystella-constellation dev
```

This runs the app with the real API on a SQLite file in `packages/constellation/.data/`, seeded with sample data. Delete the folder to start over. You're signed in as `inger@example.com` (admin); set `CONSTELLATION_USER=roberta@example.com` to try the approval flow as someone else.
