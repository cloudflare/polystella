---
title: Install PolyStella for Astro
description: Check Astro compatibility and install the integration and its CLI.
aiGenerated: true
---

From the root of an existing Astro site, run:

```sh
pnpm add @cloudflare/polystella-astro
pnpm exec polystella --version
```

The package includes the `polystella` CLI. If you use the retired
`@cloudflare/polystella` package, replace it and update your imports,
including subpaths such as `@cloudflare/polystella-astro/content`.

## Compatibility

The Astro integration declares `astro` **`^7.0.10`** as a peer. Use a
Node.js version supported by your installed Astro release. React is optional;
the [React hooks](/runtime-api/react-hooks/) support React 17, 18 and 19.
Check the versions in this project with `pnpm list astro @cloudflare/polystella-astro`.
Compare them with the [source versions](/reference/compatibility/).
The [EmDash plugin](/emdash/quick-start/) has its own version and peers.

You can render local catalogs and preview translation work without credentials.
For AI translation, configure [Workers AI](/providers/workers-ai/) or
[Anthropic](/providers/anthropic/). [Cloudflare R2](/concepts/r2-cache/)
is optional and lets builds share cached content translations.

Continue with the [Astro quick start](/getting-started/quick-start/).
