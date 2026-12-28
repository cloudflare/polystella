---
title: Set up Constellation
description: Run a local Node installation with SQLite, file snapshots and passkey sign-in.
aiGenerated: true
---

If your team already runs Constellation, ask an admin for access and go to [Projects and content sources](/constellation/projects/).

## Run locally with Node 24

Constellation is private. Build it and Core from the **same checkout**. From the checkout root, use pnpm to build both packages and create a new app in `~/bookshop-glossary`:

```sh
pnpm install
pnpm build:internal
pnpm --filter @cloudflare/polystella-constellation build
node packages/constellation/dist/node/cli.js init ~/bookshop-glossary --target node
mkdir ~/bookshop-glossary/vendor
pnpm --filter @cloudflare/polystella-core pack --pack-destination ~/bookshop-glossary/vendor
pnpm --filter @cloudflare/polystella-constellation pack --pack-destination ~/bookshop-glossary/vendor
cd ~/bookshop-glossary
npm install ./vendor/cloudflare-polystella-core-*.tgz ./vendor/cloudflare-polystella-constellation-*.tgz
ADMINS=you@example.com npm start
```

Replace `you@example.com` with your email. Open [localhost:8787](http://localhost:8787), enter that address and create a passkey. The app creates its database on first use. Keep the `data` directory: it holds both the SQLite database and release snapshots.

**Protect first sign-in.** Setup accepts any configured admin address without verifying the email. Restrict access until you register the first passkey. For a hosted installation, set `ORIGIN` to its exact HTTPS address before registering there. Passkeys depend on the site address.

## Check the installation

```sh
curl -i http://localhost:8787/ready
```

Look for HTTP `200`. Readiness checks configured translator factories without calling a model. A glossary-only installation can also pass. [Enable translation](/constellation/models/) before calling the translation API.

For Cloudflare Workers, omit `--target node` when generating the app. Install the same two tarballs and follow the generated README for D1, R2 and Cloudflare Access.
