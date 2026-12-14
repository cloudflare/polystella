# {{name}}

A [Constellation](https://github.com/cloudflare/polystella/tree/main/packages/constellation) glossary manager for any server with Node 24: a SQLite file holds the glossary, release bundles are files on disk, and people sign in with passkeys.

## Try it on your computer

```sh
npm install
ADMINS=you@example.com npm start
```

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

In **Sites & releases** → **People**, create an invite link and send it to the person however you like. It works once and expires after 7 days. They open it, create a passkey and are in. Give them publish rights in the same list.

**Remove access** signs a person out everywhere, deletes their passkeys and sign-in links, and clears their publish rights.

## Lost passkeys

A passkey lives on a device or in a password manager. Someone who loses it, or wants to use a new device, needs a new sign-in link:

- **Anyone still signed in** can make a link for themselves from the menu under their name, then open it on the new device. Sessions last 30 days.
- **An admin** can make a link for anyone, next to their name in **People**.

If no admin can sign in any more (every admin lost their passkey and their sessions ended), the app has no way back in. There's no recovery command yet. Keep at least two admins, each with a passkey that's synced or backed up, such as in a password manager. Don't delete the passkeys from the database to start over: that reopens setup to anyone who knows an admin email.

## Back up

Everything lives in `data/` (or `DATA_DIR`): the database `constellation.sqlite`, and the `snapshots` folder with one bundle file per release. A backup needs both. The database records which snapshot file each release uses, and snapshot files are only ever added, never changed.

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

To restore, stop the app, replace `data/` with the backup (both the database and `snapshots/`), keep the same `ORIGIN`, and start it again. The restored database brings back the people, passkeys, sessions and sign-in links it had when it was backed up, so remove access again for anyone you removed after that backup. Releases published after the backup are gone, and the next publish reuses their numbers. Site builds keep working unless a site's token was rotated after the backup; rotate it again in that case.

## Connect a site

In the app, add the site and its locales, then use **Rotate token** to get its access token. The site's build fetches its glossary with that token:

```sh
curl -H "Authorization: Bearer $TOKEN" https://glossary.example.com/glossaries/<site>.json
```

## Sign in with Cloudflare Access instead

If the server sits behind Cloudflare Access (for example through Cloudflare Tunnel), set `SIGN_IN=access`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `.env`. In the Access application, add `/glossaries/*` as a public path so site builds can fetch bundles with their token.

## Add your own formats

Formats import files into the draft and export a site's glossary for one locale. `src/example-format.ts` reads and writes a Do not translate list as plain text. Copy it for your own files and add yours to `formats` in `src/server.ts`.
