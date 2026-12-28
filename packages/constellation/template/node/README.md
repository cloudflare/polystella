# {{name}}

A [Constellation](https://github.com/cloudflare/polystella/tree/main/packages/constellation) glossary manager for any server with Node 24: a SQLite file holds the glossary, release bundles are files on disk, and people sign in with passkeys.

## Try it on your computer

```sh
npm install
ADMINS=you@example.com npm start
```

While `@cloudflare/polystella-constellation` isn't on npm, `npm install` can't fetch it. Install it from tarballs inside this folder first, such as `npm install ./vendor/cloudflare-polystella-core-*.tgz ./vendor/cloudflare-polystella-constellation-{{version}}.tgz`, with Core's tarball too, because the published Core doesn't have everything Constellation uses yet. [Before it's on npm](https://github.com/cloudflare/polystella/tree/main/packages/constellation#before-its-on-npm) shows how to build them.

Open http://localhost:8787, enter `you@example.com` and create a passkey. You're the first admin.

## Set up on a server

1. Point a domain at the server, such as `glossary.example.com`. Passkeys need HTTPS on a real address; an IP address over plain HTTP won't work.

2. Copy the app to the server, install dependencies and create `.env`:

   ```sh
   npm install --omit=dev
   cp env.example .env
   ```

   In `.env`, set `ORIGIN=https://glossary.example.com` and put your email in `ADMINS` (comma-separated). Admins publish everywhere and invite everyone else.

3. Put a web server that handles HTTPS in front. [Caddy](https://caddyserver.com) gets a certificate on its own:

   ```sh
   caddy reverse-proxy --from glossary.example.com --to 127.0.0.1:8787
   ```

   The app listens on `127.0.0.1` only, so nothing reaches it around Caddy. On the open internet, also rate-limit `/api/auth/*` in Caddy or your firewall, so one script can't keep sign-ins busy.

4. Start it with `npm start`. To keep it running after you log out and start it after a reboot, use a systemd service such as:

   ```ini
   # /etc/systemd/system/{{name}}.service
   [Unit]
   Description={{name}}
   After=network.target

   [Service]
   WorkingDirectory=/srv/{{name}}
   ExecStart=/usr/bin/npm start
   Restart=on-failure
   User=constellation

   [Install]
   WantedBy=multi-user.target
   ```

   Then `sudo systemctl enable --now {{name}}`.

5. Open your `ORIGIN` right away and set up the first admin (see below).

The schema creates itself on the first request, and updates itself after you upgrade the package.

## The first admin

Until someone has a passkey, the app shows **Set up Constellation** instead of a sign-in page. Enter an email from `ADMINS`, create a passkey, and you're the first admin. Everyone else then joins through invite links.

Setup is open to anyone who can reach the app and types an email from `ADMINS`; the email isn't verified. So:

- Finish setup as soon as the app is reachable, before you share its address.
- Keep `ADMINS` to people you trust, and don't publish the list.
- Setup closes for good once anyone has a passkey. Removing access can't reopen it: you can't remove yourself, and two admins removing each other at the same moment can't leave nobody with a passkey.

## Invite people

In **Projects & releases** → **People**, create an invite link and send it to the person however you like. It works once and expires after 7 days. They open it, create a passkey and are in. Give them publish rights in the same list.

**Remove access** signs a person out everywhere, deletes their passkeys and sign-in links, and clears their publish rights.

## Lost passkeys

A passkey lives on a device or in a password manager. Someone who loses it, or wants to use a new device, needs a new sign-in link:

- **Anyone still signed in** can make a link for themselves from the menu under their name, then open it on the new device. Sessions last 30 days.
- **An admin** can make a link for anyone, next to their name in **People**.

### When no admin can sign in

If an admin can't sign in and nobody can make them a link (for example, every admin lost their passkey), whoever runs the server can let them back in. On the server, in the app's folder, run:

```sh
npm run recover -- admin@example.com
```

It prints a recovery link. Send it to that admin privately. They open it and create a new passkey.

- It only works for an email in `ADMINS`. To recover someone else, add them to `ADMINS` and restart the app first.
- The link works once, for 1 hour. Making a new one cancels any earlier unused recovery link for the same admin. Making a link changes nothing else.
- Once the admin creates the new passkey, their old passkeys stop working, they're signed out everywhere, and their other sign-in links are cancelled. Nobody else's access changes. If they never use the link, nothing changes.
- It only runs in an interactive terminal, such as an SSH session, so the link can't end up in a log. It refuses from cron, CI or a service.
- The **Activity** feed records who made the link on the server, and when it was used, but never the link itself.
- It reads `ORIGIN`, `ADMINS` and `DATA_DIR` from `.env` like the app does, and works while the app is running.

Recovery is separate from the first-admin setup and never reopens it. Don't delete passkeys from the database to start over: that reopens setup to anyone who knows an admin email. Keeping at least two admins with synced or backed-up passkeys still saves you the trip to the server.

## Translate text

`POST /api/v1/translate` is off until you name a provider in `.env` (copy `env.example` if you have none yet) and restart. Calls are billed to your key.

| `AI_PROVIDER` | Also needs                                                                         | Models                    |
| :------------ | :--------------------------------------------------------------------------------- | :------------------------ |
| `anthropic`   | `ANTHROPIC_API_KEY`                                                                | `src/anthropic-models.ts` |
| `workers-ai`  | `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_TOKEN` with the Workers AI permission | `src/models.ts`           |

The app stops at startup, naming the setting, when one is missing. Give a service account the `translate` permission to call it: see [Translating text](https://github.com/cloudflare/polystella/tree/main/packages/constellation#translating-text).

Cost estimates use list prices. With `workers-ai` the app reads them from Cloudflare once a day, so the first translation has no estimate. With `anthropic` there are none until you set `MODEL_PRICES=models.dev`, which reads your provider's prices from [models.dev](https://models.dev) once a day, or set prices on the **Models** screen, or add a `price` to the models in the file above. A price on the screen wins over one in the file, and both win over one that was read.

While translation is off, the app offers no model settings. If you switch providers later, reset the chains you saved on the **Models** screen: the other provider can't run their models.

## API reference

The app serves a reference of its HTTP API at `/reference/`, with **Try it** to send requests from the browser. It's static pages, like the web app: with passkey sign-in, anyone who can open the app can read it without signing in. To turn it off, pass `reference: false` to `nodeHandler` in `src/server.ts`; it then answers `404`.

## Back up

Everything lives in `data/` (or `DATA_DIR`): the database `constellation.sqlite`, and the `snapshots` folder with one bundle file per release. A backup needs both. The database records which snapshot file each release uses, and snapshot files are only ever added, never changed.

**A backup can hold translated text.** The database keeps the answer of a translation request sent with an `Idempotency-Key` for an hour, or longer if you raised `replayMs`, to [repeat it](https://github.com/cloudflare/polystella/tree/main/packages/constellation#repeating-a-request). A backup made in that time keeps it for as long as you keep the backup, and deleted text can stay in the database file, and so in a copy of it, for longer. A request without that header stores nothing.

The simplest complete backup stops the app for a moment:

```sh
sudo systemctl stop {{name}}
tar -czf constellation-$(date +%F).tar.gz data
sudo systemctl start {{name}}
```

To back up without stopping it (with the `sqlite3` command-line tool installed), copy the database first and the snapshots second. That order guarantees every release in the copied database has its snapshot file; a snapshot written in between is just an extra file.

```sh
backup=backup-$(date +%F-%H%M)
mkdir "$backup"
sqlite3 data/constellation.sqlite ".backup $backup/constellation.sqlite"
if [ -d data/snapshots ]; then cp -R data/snapshots "$backup/"; fi
```

The `snapshots` folder appears with the first release, so a fresh install has none yet.

Also keep `.env` somewhere safe: restoring under a different `ORIGIN` makes every passkey stop working.

To restore, stop the app, replace `data/` with the backup (both the database and `snapshots/`), keep the same `ORIGIN`, and start it again. The restored database brings back the people, passkeys, sessions and sign-in links it had when it was backed up, so remove access again for anyone you removed after that backup. Releases published after the backup are gone, and the next publish reuses their numbers. Service accounts go back to the backup too. Keys and links added after the backup are gone, so add them again and update their callers. A key or link revoked after the backup works again, so revoke it again right away (above all if it leaked). Any grant removed or account disabled after the backup is live again, so remove or disable it again.

## Monitor it

`GET /health` says the app runs, and `GET /ready` answers `503` while the database or the snapshot store doesn't answer. It doesn't notice missing snapshot files, such as after [restoring](#back-up) only the database. The app asks for no sign-in on either, but a sign-in proxy in front, such as Cloudflare Access, may block them: let both paths past it for your load balancer or monitor. Every answer from the API has an `X-Request-Id` header that matches one line in the app's output, except when the request has a full URL as its target, which never reaches the API.

**A full disk takes no more drafts or releases.** Admins see the size of the database at the bottom of **Projects & releases**. To warn them in time, add how large it may get to `createConstellation` in `src/server.ts`, such as `maxDatabaseBytes: 5_000_000_000` for 5 GB, and leave room on the disk for the `snapshots` folder and backups. The warning comes at 80%. The app doesn't look at the disk itself, so watch that too. See [When the database fills up](https://github.com/cloudflare/polystella/tree/main/packages/constellation#when-the-database-fills-up) for how to make room.

## Connect a project

In the app, add the project, its source locale and its locales, and publish it. Every content source of the project has its own bundle URL (a project with one source uses `default`). On a source in **How it connects**, an admin uses **Create read token**, which makes a service account that can download only that source's glossary, and copies its key. The source's build fetches its glossary with that key:

```sh
curl -H "Authorization: Bearer $CONSTELLATION_KEY" https://glossary.example.com/glossaries/<project>/<source>.json
```

## Sign in with Cloudflare Access instead

If the server sits behind Cloudflare Access (for example through Cloudflare Tunnel), set `SIGN_IN=access`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `.env`. In the Access application, add `/glossaries/*` and `/api/v1/*` as public paths so service accounts, such as project builds, can use them with their key; every other path stays behind Access. Bundle URLs have two segments (`/glossaries/<project>/<source>.json`); a reverse proxy or Access rule that matches only one segment after `/glossaries/` must be changed to cover both. To let machines use Access service tokens as well, see [Access service tokens](https://github.com/cloudflare/polystella/tree/main/packages/constellation#access-service-tokens).

## Add your own formats

Formats import files into the draft and export a project's glossary for one locale. `src/example-format.ts` reads and writes a Do not translate list as plain text. Copy it for your own files and add yours to `formats` in `src/server.ts`.
