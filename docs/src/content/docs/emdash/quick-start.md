---
title: EmDash quick start
description: Add PolyStella to an existing EmDash site and test an English-to-Portuguese translation without changing an entry.
aiGenerated: true
---

If **PolyStella** already appears in your EmDash sidebar, skip to
[test the setup](#test-the-setup) or [translate a book](/emdash/translate-content/).
Otherwise, start with an existing EmDash site and access to its deployment.

## 1. Check the host and install

```sh
pnpm add @cloudflare/polystella-emdash
pnpm list @cloudflare/polystella-emdash emdash @emdash-cms/admin astro @cloudflare/kumo react react-dom
```

The plugin declares `emdash` and `@emdash-cms/admin` `^1.6.0`, Astro
`^7.0.10`, `@cloudflare/kumo` `^2.6.0`, and React and React DOM 18 or 19
as peers. These ranges belong to the EmDash package, which releases
independently of `@cloudflare/polystella-astro`. Compare your installed
plugin with the [source version](/reference/compatibility/) if a control is missing.

## 2. Prepare two catalogs

This bookshop uses English as its source and European Portuguese as its
target. Create these files or use the equivalent dictionaries on your site:

| File                  | Contents                                      |
| --------------------- | --------------------------------------------- |
| `src/i18n/en-US.json` | `{ "books.reserve": "Reserve a copy" }`       |
| `src/i18n/pt-PT.json` | `{ "books.reserve": "Reservar um exemplar" }` |

## 3. Register both integrations

This example assumes a Cloudflare deployment with a Workers AI binding
named `AI`. For a server using HTTP, see the
[provider options](/emdash/configuration/). Keep credentials on the server.

Add the imports and options to `astro.config.mjs`:

```js
import { polystellaEmdash } from "@cloudflare/polystella-emdash";
import { polystellaEmdashAstro } from "@cloudflare/polystella-emdash/astro";
import english from "./src/i18n/en-US.json" with { type: "json" };
import portuguese from "./src/i18n/pt-PT.json" with { type: "json" };

const options = {
  provider: { kind: "workers-ai-binding", binding: "AI" },
  catalogs: {
    defaultLocale: "en-US",
    locales: {
      "en-US": { dictionary: english, filePath: "src/i18n/en-US.json" },
      "pt-PT": { dictionary: portuguese, filePath: "src/i18n/pt-PT.json" },
    },
  },
  models: { allowed: ["@cf/zai-org/glm-4.7-flash"] },
};
```

Merge these settings into the existing `defineConfig` call. Keep the
site's adapter, database, storage, React integration and other plugins.
Astro's default locale and locale set must match `catalogs` exactly.

```js
// Inside defineConfig({ ... })
i18n: { defaultLocale: "en-US", locales: ["en-US", "pt-PT"] },
integrations: [
  // Keep the site's other integrations here.
  emdash({
    // Keep the existing database and storage settings here.
    plugins: [polystellaEmdash(options)],
  }),
  polystellaEmdashAstro(options),
],
```

`polystellaEmdash()` adds the admin tools. `polystellaEmdashAstro()`
must come after `emdash()` so it can read overrides when rendering pages.

## Test the setup

Restart the site with the configured provider available. As an
Administrator, open **PolyStella → Settings → Sandbox**. Choose `pt-PT`
and an allowed model, enter “Reserve a copy” and translate it.

You should see a Portuguese suggestion beside the English text.
The sandbox calls the provider and can incur charges. It leaves entries,
catalogs and saved model choices unchanged. If the call fails, use the
diagnostic ID to find the matching server log entry.

Next, [enable a collection and create a draft](/emdash/translate-content/)
or [change a label](/emdash/translate-interface/).
