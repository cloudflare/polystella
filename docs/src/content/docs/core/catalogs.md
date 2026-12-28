---
title: Translate a catalog
description: Fill missing UI messages, preserve reviewed translations and format the result for readers.
aiGenerated: true
---

The bookshop already has a reviewed translation for its basket button.
Use `translateUiStringsForLocale` to fill missing and empty messages
while keeping that button unchanged.

Save this as `catalog.mjs` beside [the quickstart's `translation.mjs`](/core/#use-a-live-model)
and run `node catalog.mjs`:

```js
import { translateUiStringsForLocale } from "@cloudflare/polystella-core/catalog/translate";
import { buildTranslateFn } from "@cloudflare/polystella-core/catalog";
import { options } from "./translation.mjs";

const sourceDict = { basket: "View basket", welcome: "Welcome, {{name}}!" };
const localeDict = { basket: "Ver cesto" };
const { dict, filled, tokenFailures } = await translateUiStringsForLocale({
  ...options,
  sourceDict,
  localeDict,
  messageContext: { welcome: "Greeting for a returning bookshop customer" },
});

if (tokenFailures.length) console.warn(tokenFailures);
console.log(filled);
const t = buildTranslateFn(dict, sourceDict, { locale: "pt-PT", fallbackLocale: "en-GB" });
console.log(t("basket"));
console.log(t("welcome", { name: "Ana" }));
```

On success, `filled` contains only `welcome`. You should see `Ver cesto`
and a greeting such as `Olá, Ana!`. Core checks that the translation still
has `{{name}}`. If the message fails validation after retries, inspect
`tokenFailures`. In this example the missing greeting falls back to English.
An existing empty string can render as blank, so check failures before saving `dict`.

For a website, save the reviewed dictionary once and run only
`buildTranslateFn` at display time. It works without a provider or API key.
See [catalog messages](/concepts/catalog-messages/) for plural forms and
ICU syntax, and the [locale picker cookbook](/cookbook/locale-picker/) for Astro.

## Retranslate one message

When the English wording changes, an existing nonempty translation is
still skipped by the fill operation. Choose the entry explicitly instead:

```js
import { translateCatalogEntries } from "@cloudflare/polystella-core/catalog/translate";
import { options } from "./translation.mjs";

const { translations, tokenFailures } = await translateCatalogEntries({
  ...options,
  entries: [{ key: "basket", source: "Review your basket" }],
});
console.log(translations.get("basket"), tokenFailures);
```

This returns a map of successful translations. Review the proposed
wording before replacing the existing `basket` value.
