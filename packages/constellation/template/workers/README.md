# {{name}}

A [Constellation](https://github.com/cloudflare/polystella/tree/main/packages/constellation) glossary manager on Cloudflare Workers: D1 holds the glossary, R2 holds one bundle per release, and Cloudflare Access signs people in.

## Set up

1. Install dependencies:

   ```sh
   npm install
   ```

   While `@cloudflare/polystella-constellation` isn't on npm, `npm install` can't fetch it. Install it from tarballs inside this folder instead, such as `npm install ./vendor/cloudflare-polystella-core-*.tgz ./vendor/cloudflare-polystella-constellation-{{version}}.tgz`, with Core's tarball too, because the published Core doesn't have everything Constellation uses yet. [Before it's on npm](https://github.com/cloudflare/polystella/tree/main/packages/constellation#before-its-on-npm) shows how to build them.

2. Create the database and the bucket, then paste the database ID into `database_id` in `wrangler.jsonc`:

   ```sh
   npx wrangler d1 create {{name}}
   npx wrangler r2 bucket create {{name}}-snapshots
   ```

3. Deploy:

   ```sh
   npm run deploy
   ```

   Until steps 4 and 5 are done, the app refuses every sign-in and shows an error.

4. Put the Worker behind Cloudflare Access:
   1. In the dashboard, open the Worker, go to **Settings** → **Domains & Routes**, and turn on **Cloudflare Access** for `workers.dev`. This creates an Access application.
   2. In **Zero Trust** → **Access controls** → **Applications**, edit that application. Under **Destinations** → **Public path overrides**, add `/glossaries/*` and `/api/v1/*` and save. Service accounts, such as project builds, use those paths with their own key instead of signing in; every other path stays behind Access. Bundle URLs have two segments (`/glossaries/<project>/<source>.json`), and `/glossaries/*` covers them. If you use a narrower rule that matches one segment, change it to cover two. To let machines use Access service tokens as well, see [Access service tokens](https://github.com/cloudflare/polystella/tree/main/packages/constellation#access-service-tokens).
   3. Copy your team domain and the application's **Application Audience (AUD) tag** into `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`.

5. Put your email in `ADMINS` (comma-separated). Admins can publish everywhere, give other people publish rights and manage service accounts in the app. Then deploy again.

The schema creates itself on the first request, and updates itself after you upgrade the package.

## Translate text

`POST /api/v1/translate` is off until you turn it on. It translates through [Workers AI](https://developers.cloudflare.com/workers-ai/) on your account, which is billed. In `wrangler.jsonc`, uncomment the `"ai"` binding, set `"AI_PROVIDER": "workers-ai"` and deploy. `/ready` answers `503` while only one of the two is there, and the Worker's log says which is missing, by name.

With the binding, `npm run dev` needs `npx wrangler login` too, and translating locally runs on your account.

`src/models.ts` lists the models. Their list prices, which cost estimates use, come from Workers AI once a day, so the first translation has no estimate. To set one yourself, use the **Models** screen, or add a `price` to the model in that file; the screen wins. Give a service account the `translate` permission to call it: see [Translating text](https://github.com/cloudflare/polystella/tree/main/packages/constellation#translating-text).

## API reference

The Worker serves a reference of its HTTP API at `/reference/`, with **Try it** to send requests from the browser. It's static pages, like the web app: behind Cloudflare Access only people who can sign in see it, and with passkey sign-in anyone who can open the app can read it. To turn it off, add `"/reference"` and `"/reference/*"` to `run_worker_first` in `wrangler.jsonc` and deploy; it then answers `404`.

## Monitor it

`GET /health` says the Worker runs, and `GET /ready` answers `503` while the database or the snapshot store doesn't answer, `ADMINS` is empty, or translation is half set up. The app asks for no sign-in on either, but Cloudflare Access still blocks them: to let a monitor in, add `/health` and `/ready` to the public path overrides. Every answer from the Worker has an `X-Request-Id` header that matches one line in its logs; the web app's own files are served without it.

**A full database takes no more drafts or releases.** One D1 database holds 500 MB on the Workers Free plan and 10 GB on Workers Paid. The app starts with the first, as `maxDatabaseBytes` in `src/worker.ts`: **on Workers Paid, change it to `10_000_000_000`**, or the warning comes too early. Admins see the size at the bottom of **Projects & releases**, and a warning from 80% on. See [When the database fills up](https://github.com/cloudflare/polystella/tree/main/packages/constellation#when-the-database-fills-up) for how to make room.

## Run it near the database

Switch this on if most people and builds that use the app are far from its database. A Worker runs near whoever calls it, and many requests here ask the database several things one after another, each a long trip. A [Placement Hint](https://developers.cloudflare.com/workers/configuration/placement/) runs the Worker near the database instead, so only the request and its answer travel far. What needs little from the database can get slower for someone far from it. The web app's own files are still served near each person.

1. Run `npx wrangler d1 info {{name}}` and find `running_in_region`.
2. In `wrangler.jsonc`, uncomment `"placement"` and set the nearest cloud region: `aws:us-west-1` for `WNAM` (Western North America), `aws:us-east-1` for `ENAM` (Eastern North America), `aws:eu-west-2` for `WEUR` (Western Europe), `aws:eu-central-1` for `EEUR` (Eastern Europe), `aws:ap-southeast-1` for `APAC` (Asia-Pacific) or `aws:ap-southeast-2` for `OC` (Oceania). `gcp:` and `azure:` regions work too. D1 names only a wide area, `APAC` most of all, so this is near the database, not the same place.
3. Run `npm run deploy`, open the app, and in your browser's developer tools look at the `cf-placement` header of an `/api/` request. `remote-LHR` means the Worker ran near London instead of where the request came in. `local-EWR` means it ran where the request came in, which is right only if that is already near the database. Cloudflare says it may remove this header later. Compare how long `/api/` requests take before and after, and try another region if they don't get faster.

To undo it, comment the line out again and deploy.

## Connect a project

In the app, add the project, its source locale and its locales, and publish it. Every content source of the project has its own bundle URL (a project with one source uses `default`). On a source in **How it connects**, an admin uses **Create read token**, which makes a service account that can download only that source's glossary, and copies its key. The source's build fetches its glossary with that key:

```sh
curl -H "Authorization: Bearer $CONSTELLATION_KEY" https://{{name}}.<your-subdomain>.workers.dev/glossaries/<project>/<source>.json
```

## Develop locally

Create `.dev.vars` to be signed in as yourself; it only applies on `localhost`:

```sh
echo "DEV_EMAIL=you@example.com" > .dev.vars
npm run dev
```

Use an email from `ADMINS` to publish. Anyone who can reach the dev server is signed in as that email, so don't use `DEV_EMAIL` with `wrangler dev --ip`, a tunnel or a service binding.

## Add your own formats

Formats import files into the draft and export a project's glossary for one locale. `src/example-format.ts` reads and writes a Do not translate list as plain text. Copy it for your own files and add yours to `formats` in `src/worker.ts`.
