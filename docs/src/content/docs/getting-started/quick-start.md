---
title: Astro quick start
description: Render a bookshop page in English and European Portuguese using local JSON catalogs.
aiGenerated: true
---

After [installing the integration](/getting-started/install/), create a
bookshop page at `/books/` and `/pt-PT/books/`. This example uses a static
Astro site and two hand-written labels. It makes no AI requests.

## 1. Register the page and locales

Create `polystella.config.mjs` at the project root. `routes` lists the
pages that should also have a locale-prefixed URL.

```js
export default {
  routes: ["src/pages/books.astro"],
};
```

In `astro.config.mjs`, merge these settings into your existing config.
Use plain strings for locales and include the default in the list.

```js
import { defineConfig } from "astro/config";
import polystella from "@cloudflare/polystella-astro";
import options from "./polystella.config.mjs";

export default defineConfig({
  i18n: { defaultLocale: "en-US", locales: ["en-US", "pt-PT"] },
  integrations: [polystella(options)],
});
```

## 2. Add a catalog for each locale

Create `src/content/i18n/en-US.json`:

```json
{ "books.heading": "New books" }
```

Create `src/content/i18n/pt-PT.json` with the same key:

```json
{ "books.heading": "Novidades" }
```

Register the `i18n` collection in `src/content.config.ts`. Keep any
collections you already have.

```ts
import { defineCollection } from "astro:content";
import { i18nLoader, i18nSchema } from "@cloudflare/polystella-astro/i18n";

export const collections = {
  i18n: defineCollection({ loader: i18nLoader(), schema: i18nSchema() }),
};
```

For TypeScript, add these declarations to `src/env.d.ts` for the
integration's virtual modules and `Astro.locals`:

```ts
/// <reference types="@cloudflare/polystella-astro/client" />
import "@cloudflare/polystella-astro/runtime";
```

## 3. Display the heading

Create `src/pages/books.astro`. The middleware gives `t` the page's locale.

```astro
---
const { t } = Astro.locals;
---

<html lang={Astro.currentLocale}>
  <head>
    <title>{t("books.heading")}</title>
  </head>
  <body>
    <h1>{t("books.heading")}</h1>
  </body>
</html>
```

## 4. Check both URLs

```sh
pnpm exec polystella check-ui
pnpm exec astro dev
```

Open `/books/` on the local server and look for **New books**. Open
`/pt-PT/books/` and look for **Novidades**. The same template renders both.

Next, [add a book description](/astro/translate-content/) or
[translate more interface text](/astro/translate-interface/).
