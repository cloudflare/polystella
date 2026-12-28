---
title: PolyStella Core
description: Translate text, documents and UI messages in your own application with the portable JavaScript package.
aiGenerated: true
---

Use `@cloudflare/polystella-core` when your application decides what to
translate, when to call a model and where to save the result. Core builds
prompts, batches text, checks replies and matches translations to their
original IDs. It runs in Node.js and Workers without `nodejs_compat`.
Only the `/cli` modules require Node.js.

For a site build, start with [Astro](/getting-started/quick-start/).
For editors translating content in the CMS, start with the [EmDash admin UI](/emdash/admin-ui/).

## Quickstart: translate a bookshop button

Install Core in your project:

```sh
npm install @cloudflare/polystella-core
```

Save this as `bookshop.mjs`. The translator returns a fixed example
reply, so you can try the complete call offline without a key or charges.

```js
import { translateSegments } from "@cloudflare/polystella-core";

const translator = {
  modelId: "offline-example",
  async translate() {
    return "@@reserve@@\nReservar um livro";
  },
};

const { translations } = await translateSegments({
  translator,
  sourceLocale: "en-GB",
  targetLocale: "pt-PT",
  glossary: { version: "1", doNotTranslate: [], preferredTranslations: {}, styleRules: [], notes: "" },
  segments: [{ id: "reserve", text: "Reserve a book", context: "Button on a bookshop page" }],
});

console.log(translations.get("reserve"));
```

Run `node bookshop.mjs`. You should see `Reservar um livro`. The
`@@reserve@@` line tells Core which segment the reply belongs to. Give
each segment a unique ID and read the result by that ID.

## Use a live model

Follow [Workers AI setup](/providers/workers-ai/#cloudflare-setup) to set
`CF_ACCOUNT_ID` and `CF_API_TOKEN` in your server environment. Save this
as `translation.mjs` alongside the first file:

```js
import { createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers/workers-ai";

const { CF_ACCOUNT_ID, CF_API_TOKEN } = process.env;
if (!CF_ACCOUNT_ID || !CF_API_TOKEN) throw new Error("Set CF_ACCOUNT_ID and CF_API_TOKEN");

export const options = {
  translator: createWorkersAIHttpTranslator({
    accountId: CF_ACCOUNT_ID,
    apiToken: CF_API_TOKEN,
    modelId: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    maxTokens: 8192,
  }),
  sourceLocale: "en-GB",
  targetLocale: "pt-PT",
  glossary: { version: "1", doNotTranslate: ["Oak Books"], preferredTranslations: { basket: "cesto" }, styleRules: [], notes: "" },
  maxRetries: 2,
};
```

Replace `bookshop.mjs` with the following and run it again. This sends
the text to Workers AI and can incur charges. Keep `translation.mjs` on
the server.

```js
import { translateSegments } from "@cloudflare/polystella-core";
import { options } from "./translation.mjs";

const { translations } = await translateSegments({
  ...options,
  segments: [{ id: "basket", text: "View your basket at Oak Books" }],
});
console.log(translations.get("basket"));
```

The wording can vary. The [glossary](/concepts/glossaries/) keeps the shop
name `Oak Books` intact and gives `basket` the preferred translation `cesto`.

## Choose your next step

- Learn [how translation works](/concepts/translation/) and [when to add context](/concepts/guidance/).
- [Translate a document](/core/documents/) and keep its structure.
- [Translate a catalog](/core/catalogs/) and render messages with placeholders.
- [Extend Core](/core/extending/) with your own checks, formats or providers.
- Browse the [public imports](/reference/exports/) and [provider options](/providers/).
