# @cloudflare/polystella-constellation

Constellation is a central place where teams manage the glossaries of many PolyStella projects: style rules, Do not translate lists, preferred translations, and notes for people. They edit shared drafts, publish them as numbered releases, and each project's build fetches **one bundle with every locale** in a single request.

> **Status:** private and in development. Not published to npm yet.

> **Test installations start fresh.** Constellation's "site" is now a "project", and every layer now names a content source, in the API and stored data. The migrations add or rename tables and columns but do not convert stored entries, so an installation made before these changes must be recreated (for the dev playground, delete `packages/constellation/.data/`). The same goes for one that stored Do not translate removals: they are now off markers, and an old removal would load as an added term. Project access tokens and service accounts' single tokens are gone too: builds need a service account key.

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

- **Rules** are matched by `ruleId`; a higher layer replaces a lower one. A rule can be sent always, only when the text contains some terms, or only when it matches a pattern. Patterns are JavaScript regular expressions that run with no flags, exactly as PolyStella runs them, so they are case-sensitive. Add `[Aa]`-style classes to match both cases.
- **Do not translate** lists add up from Global upwards. A higher layer's entry replaces the inherited entries it overlaps, so adding a term again with other Match case or Plurals settings changes them for that layer. Two entries in one layer both stay.
- **Terminology** (preferred translations) belongs to a locale; a higher layer replaces a lower one, and terminology beats Do not translate.
- **READMEs** ("For Humans") are notes for the team. They are never sent to the model.
- A project can switch off any shared list and start from nothing. Its project and source layers can still turn single shared entries back on.

**Entry states.** Any layer below Global can turn an inherited rule, Do not translate entry or preferred translation off, or back on, without copying it. The marker stores only the link (the rule's `ruleId`, or the text and Match case) and the state, so an entry turned on keeps following edits below it. The nearest real version applies unless an off sits above it with no on above that off; a layer's own version beats a marker in its own layer. An off never reaches the bundle.

**Review flags.** When a publish changes what an edited version or an off builds on, the server flags it for review in that same publish; an on just follows along and is never flagged. A flag says the parent changed, or that nothing below matches any more, for example after the parent's text changed. **Keep mine** clears the flag at once and needs a grant on the entry's layer, since it changes no bundle. **Use parent** deletes your version or off through the draft, like any other edit; publishing it, or a new edit of the entry, clears the flag.

**Content sources.** Every project has a `default` source, which can't be deleted, so a project with one source never has to think about sources. A source has a permanent id (letters, digits, `-` and `_`, up to 100) and a name you can change. Its locales are a subset of the project's; a source that doesn't choose any uses all of them, including ones added later. Sources are part of the project's settings, so adding, renaming or deleting one goes through the draft and publish like any other edit. Deleting a source deletes its published entries in the same publish, and its id can never be used again in that project, though another project may have a source with the same id and name. Unpublished changes in a deleted source stay in the draft but can't be published; discard them. Deleting a whole project retires all its sources, and its id can't be used for a project again; a draft or request that would bring it back is refused. A source that picks its own locales picks at least one. The project's bundle serves its `default` source, so for now an edit that changes only another source's view cuts no release; `changedSources` already reports every source whose output changes, ready for per-source bundles.

Edits go into a draft shared by the whole team. People publish the layers they have grants for and ask a publisher to approve the rest; approving needs the same grants as publishing. A grant names a project, a source and a locale, each of which can be `*`. Source `*` covers the project's own layers and every source in it; a grant for one source covers only that source's layers, never a sibling source's, the project's or the shared ones. A specific source needs a specific project, and the shared layers take only source `*`. Every change in a publish must be covered, including the entries a source deletion removes. A grant for a deleted source or project stays on the person's list but covers nothing; entries a deleted project left behind can only be deleted with an all-projects grant. The publish and approval screens lead with what happens to each source; entry changes and pin warnings sit behind expanders. Approving recomputes that preview against what's published now: if inherited entries changed what the request does, the approver sees the new result and confirms again (`confirm` on the approve route), and the requested edits stay as they were. Each publish cuts a release for every project whose glossary actually changed. Release numbers count per project; each language also has its own version per project that only moves when that language changes, so unrelated edits don't re-translate a project.

## Packages and subpaths

| Subpath       | Contents                                                                                                                                                   |
| :------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| root          | Types and pure logic: layers, merging, drafts, releases, bundles, export and import formats. Web APIs only.                                                |
| `/server`     | `createConstellation()`: the HTTP API and bundle endpoint as a `fetch(request)` handler, plus portable ports and adapters. `passkeys()`: built-in sign-in. |
| `/cloudflare` | D1 database, R2 snapshot store and Cloudflare Access sign-in adapters.                                                                                     |
| `/node`       | SQLite (Node's built-in `node:sqlite`) and file snapshot adapters, and `nodeHandler()`, which serves the API and the app from `node:http`.                 |
| `dist/ui`     | The prebuilt web app. Serve it as static files next to the handler.                                                                                        |
| `template/`   | The apps `polystella-constellation init` writes: `workers/` and `node/`, plus files both share in `common/`.                                               |

The root, `/server` and `/cloudflare` run on Workers without `nodejs_compat`.

## Running it

The quickest start is a generated app with a README that walks through setup and an example format to adapt. Pick where it runs:

```sh
# Cloudflare Workers: D1, R2 and Cloudflare Access
npx @cloudflare/polystella-constellation init my-glossary

# Any server with Node 24: a SQLite file, files on disk, and passkey sign-in
npx @cloudflare/polystella-constellation init my-glossary --target node
```

### Before it's on npm

The package isn't published yet, so `npx` and `npm install` can't fetch it. Until it is, build it from a PolyStella checkout and install it from a tarball:

```sh
# In the PolyStella checkout: build the package and pack it
pnpm install
pnpm --filter @cloudflare/polystella-constellation build
pnpm --filter @cloudflare/polystella-constellation pack --pack-destination /tmp

# Generate the app: Workers by default, or add --target node
node packages/constellation/dist/node/cli.js init ~/my-glossary --target node

# In the app: keep the tarball inside it, so the app can be copied to a server as is
cd ~/my-glossary
mkdir vendor && cp /tmp/cloudflare-polystella-constellation-*.tgz vendor/
npm install ./vendor/cloudflare-polystella-constellation-*.tgz
```

`npm install` replaces the dependency with `file:vendor/…tgz`, so later installs (including `npm install --omit=dev` on the server) use the tarball and don't need the checkout. The same steps work for a Workers app: leave out `--target node`.

To wire it up yourself, `createConstellation` needs four things:

- `db`: a SQL database (SQLite dialect). The schema migrates itself on the first request.
- `snapshots`: where release bundles are stored. Keys never change once a release points at them.
- `identity`: who sent a request: an external sign-in, or `passkeys()` (see [Sign-in](#sign-in)). Constellation stores people and their publish grants itself.
- `admins`: emails that can publish everywhere and manage people and service accounts.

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

`nodeHandler` answers `/api/*` and `/glossaries/*` with the app, serves `dist/ui` for everything else, and builds request URLs from `origin`, not from the `Host` header. Put a server that handles HTTPS, such as Caddy, in front of it.

### Elsewhere

Any host that speaks `Request`/`Response` works. Serve `dist/ui` for paths outside `/api/*` and `/glossaries/*`, with `index.html` for unknown paths.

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

The machine sends `CF-Access-Client-Id` and `CF-Access-Client-Secret` and no `Authorization` header: when one is present, only its key counts. Access doesn't log the requests its Bypass policy lets through, so for key callers the app's activity and each key's last use are the record. To allow service tokens only, skip the second application: remove the public path overrides from the first one and add a **Service Auth** policy to it, so keys never get past Access.

## Service accounts

Builds, CI and other machines call Constellation as **service accounts**, which admins manage in **Projects** → **Service accounts**. An account isn't tied to a project: each grant names a project, a source and a locale (each can be `*`, with the same rules as people's grants) and lists what the account may do there:

| Permission       | Lets the account                                                                           |
| :--------------- | :----------------------------------------------------------------------------------------- |
| `glossary:read`  | Download bundles. Needs locale `*`, because a bundle holds every locale.                   |
| `glossary:draft` | Ask to publish changes: they become an approval request, never drafts in the shared draft. |
| `translate`      | Reserved for the translation API. It never lets an account download or draft glossaries.   |
| `usage:read`     | Reserved for usage reports. Needs locale `*`.                                              |

So one account can download Bookshop's glossary and ask for changes to Museum's German entries, and several accounts can share one project. **Create read token** on a project's **How it connects** card makes an account that can only download that project's bundle, with its first key.

An account proves itself with a **credential**: an API key or a linked machine identity.

**API keys** are sent as `Authorization: Bearer <key>`. An admin adds one with a name and an optional expiry; it starts with `cst_`, is shown once and is stored only as a hash. An account can have several keys, so replacing one needs no downtime: add a new key, move callers to it, wait until the old key's last use stops changing, then revoke it.

**Machine identities** are ones the deployment verified, such as an Access service token (see [Access service tokens](#access-service-tokens)), which an admin links to the account by its Client ID. A Client ID links to one account at a time; revoke the link to move it. A custom `identity` can return `{ machine }` the same way, only for machines it verified.

- Credentials work only on `/glossaries/*` and `/api/v1/*`. The workspace endpoints never accept a key or a machine identity, and the machine endpoints never accept a person. A missing, unknown, expired or revoked credential, an unlinked identity and a disabled account all get the same 401.
- Credentials are revoked, never deleted, and stay listed under the account. Last use updates at most once a minute, and activity shows which key or identity each action came through.
- Publishing and approving stay with people. An account withdraws only its own pending requests, and nothing goes back to the shared draft. When a publisher asks for changes, the request closes with the comment. The account can't read a request's status or comments, so tell whoever runs it, and it submits a new request.
- Accounts can be disabled but are never deleted, so activity keeps showing what they did, as “by Mobile CI (service account)”. A disabled account can be enabled again; revoke a leaked key first.
- Grants naming a deleted project or source stay stored but cover nothing, like people's grants, and the screen marks them. A deleted project's id can't be used again.

Machine endpoints answer small JSON bodies, never the workspace state:

| Endpoint                              | Needs                                                    | Answers                           |
| :------------------------------------ | :------------------------------------------------------- | :-------------------------------- |
| `POST /api/v1/requests`               | `glossary:draft` covering every layer each change writes | `{ "id", "status": "pending" }`   |
| `POST /api/v1/requests/{id}/withdraw` | Its own pending request                                  | `{ "id", "status": "withdrawn" }` |

`POST /api/v1/requests` takes `{ "items": [...], "note": "…" }`, where each item is an entity to save (`{ "after": entity }`) or a ref to delete (`{ "ref": "…", "after": null }`), with the same checks as the draft endpoint: at most 5000 items, 400 when nothing would change, 413 when the request is too big. An item outside the account's grants, including an id already used in another layer, and a ref to delete that doesn't exist get the same 403, so the answer doesn't say what exists outside the grants. An account can have at most 20 requests that are pending or less than an hour old; the next gets 429. Activity and request cards mark what service accounts did with a **Service account** badge, set by who acted rather than by name. Another caller's request and a missing one get the same 404. Withdrawing needs no body.

## Bundles

Builds fetch with a service account key that has `glossary:read` on the project's `default` source:

- `GET /glossaries/{project}.json`: the release the project is pinned to, or the latest.
- `GET /glossaries/{project}@{release}.json`: an exact release.

Send the key as `Authorization: Bearer <key>`, or use a linked machine identity. A project the account can't read and one that doesn't exist get the same 404. Each newly fetched release appears in activity under the account's name. The response:

```json
{
  "project": "blog",
  "release": 12,
  "locales": {
    "de-DE": {
      "version": "3",
      "doNotTranslate": [{ "term": "Workers", "ignoreCase": true }, "API", { "term": "Worker", "ignoreCase": true, "inflections": true }],
      "preferredTranslations": {
        "data center": { "translation": "Rechenzentrum", "ignoreCase": true, "inflections": true },
        "Zone": { "translation": "Zone", "inflections": true }
      },
      "styleRules": [{ "category": "Numbers", "instruction": "Use a comma as the decimal separator.", "when": { "pattern": "\\d" } }]
    }
  }
}
```

Entries carry PolyStella's flags only where they differ from its defaults (exact case, no inflections): an entry without **Match case** gets `ignoreCase: true`, and an entry whose **Plurals** setting is on (preferred translations by default, Do not translate when set) gets `inflections: true`. An entry with Match case and Plurals off stays a plain string.

## Formats

Formats export one project and locale, or import entries into the draft. The built-in is `polystellaYaml` (export only). Add your own, for example to import from another tool, with the `formats` option:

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

Imported entries go through the same validation as edits from the app.

## API

There are three groups of endpoints: the workspace endpoints in the first table, the sign-in endpoints in the second (only with `passkeys()`), and the machine endpoints in [Service accounts](#service-accounts) and [Bundles](#bundles), which take a service account credential instead of a sign-in.

The workspace endpoints need a signed-in user, whoever the configured `identity` returns; without one they answer 401. Every `POST` body, here and under `/api/auth/*`, must be JSON with `content-type: application/json`, which also stops other sites from posting with a user's sign-in cookie. Workspace writes answer the same body as `GET /api/state` (the `ConstellationState` type from `/server`), so the app never shows stale published entries, with these exceptions: creating a service account answers `{ "id" }`, plus `"key": { "id", "secret" }` when the body has a `key`, and adding a key answers `{ "id", "secret" }`, the only times a key is shown; import adds `imported`, the number of entries it read. `GET /api/export` answers the exported file.

| Endpoint                                                          | Does                                                                                                                                                                                                              |
| :---------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/state`                                                  | Everything the app shows: published entries, drafts, releases, people, service accounts and their credentials (never a key or its hash), delivery, deleted source ids, review flags, requests, activity, formats. |
| `POST /api/drafts`                                                | Save or delete entries in the shared draft.                                                                                                                                                                       |
| `POST /api/drafts/discard`                                        | Drop drafts.                                                                                                                                                                                                      |
| `POST /api/publish`                                               | Publish drafts in layers you have grants for.                                                                                                                                                                     |
| `POST /api/requests`, `/api/requests/{id}/{action}`               | Ask for approval; approve (with `confirm` once the preview changed), ask for changes, or withdraw.                                                                                                                |
| `POST /api/projects/{project}/pin`                                | Pin a project to a release or follow latest.                                                                                                                                                                      |
| `POST /api/service-accounts`                                      | Create a service account from `{ name, grants, key? }`, each grant `{ project, source, locale, permissions }`, and `key` `{ name, expiresAt? }` (admins).                                                         |
| `POST /api/service-accounts/{id}`                                 | Set its name, grants and `disabled` flag (admins).                                                                                                                                                                |
| `POST /api/service-accounts/{id}/keys`, `/identities`             | Add a key from `{ name, expiresAt? }`, or link a machine identity from `{ name, subject, expiresAt? }`, where `subject` is the Client ID (admins).                                                                |
| `POST /api/service-accounts/{id}/credentials/{credential}/revoke` | Revoke a key or a linked identity (admins).                                                                                                                                                                       |
| `POST /api/people`                                                | Set a person's name and publish grants, each `{ project, source, locale }` (admins).                                                                                                                              |
| `POST /api/reviews/keep`                                          | Keep flagged entries as they are (`{ flags: [{ ref, at }] }`); needs a grant on each entry's layer.                                                                                                               |
| `GET /api/export`, `POST /api/import`                             | Run a format.                                                                                                                                                                                                     |

With `passkeys()`, `/api/auth/*` signs people in. Creating a passkey and signing in each take two calls: `options` returns a challenge for the browser's passkey prompt, and `verify` checks the passkey's answer and sets the session cookie. These endpoints answer small JSON bodies of their own rather than the state, except `revoke`, which answers like a workspace write. They work without a session, except where noted:

| Endpoint                                              | Does                                                                                                                                             |
| :---------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/auth/status`                                | `{ "setup": true }` until someone has a passkey.                                                                                                 |
| `POST /api/auth/register/options`, `/register/verify` | Create a passkey: the first admin's (`{ email, name }`), with a sign-in link (`{ token }`) or with an operator's recovery link (`{ recovery }`). |
| `POST /api/auth/sign-in/options`, `/sign-in/verify`   | Sign in with a passkey.                                                                                                                          |
| `POST /api/auth/sign-out`                             | End the session.                                                                                                                                 |
| `POST /api/auth/links`                                | Make a sign-in link (signed in; admins for anyone, others for themselves).                                                                       |
| `POST /api/auth/revoke`                               | Remove someone's access (admins).                                                                                                                |

## Local development

```sh
pnpm --filter @cloudflare/polystella-constellation dev
```

This runs the app with the real API on a SQLite file in `packages/constellation/.data/`, seeded with sample data. Delete the folder to start over. You're signed in as `inger@example.com` (admin); set `CONSTELLATION_USER=roberta@example.com` to try the approval flow as someone else, or `CONSTELLATION_PASSKEYS=1` to try passkey sign-in (set up as `inger@example.com`).
