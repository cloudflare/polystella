---
title: Translate content in Astro
description: Translate a Markdown book description, include its title and render the result on a localized page.
aiGenerated: true
---

Start with the [bookshop page](/getting-started/quick-start/). You'll add
one Markdown entry, check which file PolyStella finds and build a Portuguese
version. You can stop after the dry run without setting up credentials.

## 1. Write the English entry

Create `content/books/atlantic.md` under the project root:

```md
---
title: Across the Atlantic
isbn: "9780000000001"
---

Two sisters sail from Lisbon to the Azores.
```

Update `polystella.config.mjs`:

```js
export default {
  routes: ["src/pages/books.astro"],
  include: ["books/**/*.md"],
  markdown: { keys: { "books/**/*.md": ["title"] } },
};
```

Both patterns start at `sourceDir` (`./content` by default). PolyStella
translates the body automatically. `markdown.keys` adds the title and
leaves the ISBN alone.

```sh
pnpm exec polystella translate --dry-run --locale pt-PT
```

For this example, expect one source and one target locale. A dry run
skips provider calls and R2 cache operations. Configured remote glossaries
still load.

## 2. Register the books collection

In `src/content.config.ts`, keep the `i18n` collection separate from the
collections you pass to `polystellaCollections`:

```ts
import { glob } from "astro/loaders";
import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { polystellaCollections } from "@cloudflare/polystella-astro/content";
import { i18nLoader, i18nSchema } from "@cloudflare/polystella-astro/i18n";

const books = defineCollection({
  loader: glob({ base: "./content/books", pattern: "**/*.md" }),
  schema: z.object({ title: z.string(), isbn: z.string() }),
});

export const collections = {
  ...polystellaCollections({ source: { books } }),
  i18n: defineCollection({ loader: i18nLoader(), schema: i18nSchema() }),
};
```

## 3. Render the localized entry

Update `src/pages/books.astro`. Use the same entry ID for both locales.

```astro
---
import { render } from "astro:content";

const book = await Astro.locals.getLocalizedEntry("books", "atlantic");
if (!book) throw new Error("Missing book: atlantic");
const { Content } = await render(book);
---

<h1>{Astro.locals.t("books.heading")}</h1>
<article lang={book.locale}>
  <h2>{book.data.title}</h2>
  <Content />
  <p>ISBN: {book.data.isbn}</p>
</article>
```

## 4. Translate and review

Set `CF_ACCOUNT_ID` and `CF_API_TOKEN` in the build environment for
[Workers AI](/providers/workers-ai/). Add this property inside the object
in `polystella.config.mjs`:

```js
provider: {
  kind: "workers-ai",
  accountId: process.env.CF_ACCOUNT_ID,
  apiToken: process.env.CF_API_TOKEN,
  model: "@cf/zai-org/glm-4.7-flash",
},
```

The build can now send text to the provider and incur charges.

```sh
pnpm exec astro build
pnpm exec astro preview
```

Compare `/books/` and `/pt-PT/books/`. The title and description should
change, and the ISBN should match. Inspect the generated Markdown in
`.astro/i18n-staging/pt-PT/books/atlantic.md`. To keep a correction, put a
complete reviewed file in `i18n/overrides/pt-PT/books/atlantic.md` and
[rebuild with the override](/concepts/overrides/). Changes made directly
to staged files can disappear on the next build.
