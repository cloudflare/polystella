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

5. Open your `ORIGIN` right away, enter an email from `ADMINS` and create a passkey. Until someone does, anyone who opens the app and knows an admin email can become the first admin.

The schema creates itself on the first request, and updates itself after you upgrade the package.

## Invite people

In **Sites & releases** → **People**, create an invite link and send it to the person however you like. It works once and expires after 7 days. They open it, create a passkey and are in. Give them publish rights in the same list.

Someone who loses their passkey or gets a new device needs a new link: an admin can make one next to their name, or they can make one themselves from the menu under their name. **Remove access** signs a person out everywhere and deletes their passkeys.

## Connect a site

In the app, add the site and its locales, then use **Rotate token** to get its access token. The site's build fetches its glossary with that token:

```sh
curl -H "Authorization: Bearer $TOKEN" https://glossary.example.com/glossaries/<site>.json
```

## Back up

Everything lives in `data/` (or `DATA_DIR`): `constellation.sqlite` and the `snapshots` folder. Stop the app before copying them, or use `sqlite3 data/constellation.sqlite ".backup backup.sqlite"` while it runs.

## Sign in with Cloudflare Access instead

If the server sits behind Cloudflare Access (for example through Cloudflare Tunnel), set `SIGN_IN=access`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `.env`. In the Access application, add `/glossaries/*` as a public path so site builds can fetch bundles with their token.

## Add your own formats

Formats import files into the draft and export a site's glossary for one locale. `src/example-format.ts` reads and writes a Do not translate list as plain text. Copy it for your own files and add yours to `formats` in `src/server.ts`.
